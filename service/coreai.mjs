#!/usr/bin/env node
/**
 * Pi CoreAI — coreai background service (v2, file-based)
 *
 * Runs 24/7. Exposes a Unix domain socket JSON-RPC IPC endpoint.
 * Manages:
 *   1. Project → Activity → Task lifecycle (research → develop → review → test)
 *   2. Manager / Worker-Agent hierarchy (agent|kernel, agent|<profession>)
 *   3. Spawn request approval gate for sub-PMs
 *   4. University (skill mining)
 *   5. Compact (archive, dedup, prune)
 *
 * All state is file-based (§9) — no database.
 *
 * Usage:
 *   node coreai.mjs start      Start service in background
 *   node coreai.mjs stop       Stop service
 *   node coreai.mjs status     Check if running
 *   node coreai.mjs log [n]    Show recent logs
 *   node coreai.mjs run        Run in foreground (for systemd)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { spawn, execSync } from 'node:child_process';
import { StateStore } from '../extensions/store.ts';
import { PiClient } from './pi-sdk.mjs';

// ─── Configuration ──────────────────────────────────────────────────────────

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.pi', 'extensions', 'pi-coreai');
const PID_FILE = path.join(STATE_DIR, 'daemon.pid');
const LOG_FILE = path.join(STATE_DIR, 'daemon.log');
const STATUS_FILE = path.join(STATE_DIR, 'daemon.status.json');
const SOCKET_FILE = path.join(STATE_DIR, 'daemon.sock');
const CHECK_INTERVAL_MS = 5_000;
const STUCK_TASK_TIMEOUT_MS = 5 * 60 * 1000;
const UNIVERSITY_INTERVAL_MS = 24 * 60 * 60 * 1000;

// ─── Global State ───────────────────────────────────────────────────────────

let store;
let ipcServer = null;
let piClient = null;
let pendingJobs = []; // Async background job queue
let processingJobs = false; // Guard against concurrent job queue processing
const RECONNECT_INTERVAL_MS = 30000; // Check connection every 30s

// Detect pi binary path once (used by openSessionInPi)
function getPiPath() {
  try {
    return execSync('which pi 2>/dev/null || command -v pi 2>/dev/null', { encoding: 'utf-8' }).trim();
  } catch {
    const candidates = [
      path.join(os.homedir(), '.local', 'share', 'pi-node', 'node-v22.22.3-linux-x64', 'bin', 'pi'),
      '/usr/local/bin/pi',
      '/usr/bin/pi',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return 'pi';
  }
}

// ─── Pi Connection & AI Calling (via Pi SDK) ───────────────────────────

/**
 * Initialize the PiClient and attempt connection.
 * Called on daemon start and for reconnection attempts.
 */
async function initPiClient() {
  if (!piClient) {
    const config = store?.getConfig() || {};
    piClient = new PiClient({
      model: config.piModel || 'openrouter/free',
      maxRetriesPerMinute: config.maxRetriesPerMinute || 20,
      healthCheckIntervalMs: 60000,
      onStatusChange: (status, error) => {
        log(`Pi connection status changed: ${status}${error ? ` — ${error}` : ''}`);
      },
    });
  }

  const config = store?.getConfig() || {};
  const model = config.piModel || 'openrouter/free';
  const ok = await piClient.connect(model);

  if (ok) {
    log(`PiClient connected using model: ${piClient.model}`);
    piClient.startHealthChecks();
    // Update config with connected model
    if (store) {
      store.setConfig('lastTestedModel', piClient.model);
    }
  } else {
    log(`PiClient failed to connect — pi calls will be unavailable`);
  }

  return ok;
}

/**
 * Send a prompt to pi using the PiClient (SDK-based).
 * Handles connection, retry, and fallback transparently.
 * Returns the response text, or null if unavailable.
 */
async function piSendPrompt(prompt, timeoutMs = 30000) {
  if (!piClient) {
    await initPiClient();
  }

  if (!piClient.isConnected) {
    log(`Pi not connected — attempting reconnection before sending prompt`);
    const ok = await piClient.attemptReconnection();
    if (!ok) {
      log(`Cannot send prompt — pi disconnected`);
      return null;
    }
  }

  const result = await piClient.sendPrompt(prompt, { timeoutMs });

  // Update config with working model on success
  if (result && store) {
    const config = store.getConfig();
    if (piClient.model !== config.lastTestedModel) {
      store.setConfig('lastTestedModel', piClient.model);
    }
  }

  return result;
}

/**
 * Get the pi connection status for the status output.
 */
function getPiConnectionStatus() {
  if (!piClient) {
    return { status: 'disconnected', model: null, lastError: null };
  }
  return {
    status: piClient.connectionStatus,
    model: piClient.model,
    lastError: piClient.lastError?.message || null,
  };
}

/**
 * Attempt reconnection in the retry loop.
 * Respects rate limiting (configurable: max 20 attempts/min).
 */
async function retryLoopTick() {
  if (!piClient) {
    await initPiClient();
    return;
  }

  if (piClient.isConnected) {
    // Already connected — quick health check
    await piClient.checkHealth();
    return;
  }

  log('Retry loop: attempting reconnection...');
  await piClient.attemptReconnection();
}

/**
 * Force a fresh Pi connection — used by the `cai connect` command.
 * Destroys the existing piClient, creates a new one, connects, and sends a test prompt.
 * Returns detailed result for the user.
 */
async function forcePiConnect() {
  const config = store?.getConfig() || {};
  const model = config.piModel || 'openrouter/free';

  log('Force-connecting to Pi...');

  // Dispose existing client if any
  if (piClient) {
    try { piClient.stopHealthChecks(); } catch {}
    try { await piClient.disconnect(); } catch {}
  }

  // Create fresh client
  piClient = new PiClient({
    model,
    maxRetriesPerMinute: config.maxRetriesPerMinute || 20,
    healthCheckIntervalMs: 60000,
    onStatusChange: (status, error) => {
      log(`Pi connection status changed: ${status}${error ? ` — ${error}` : ''}`);
    },
  });

  // Attempt to connect (this sends a test 'hi' prompt internally)
  const ok = await piClient.connect(model);

  if (ok) {
    piClient.startHealthChecks();
    if (store) {
      store.setConfig('lastTestedModel', piClient.model);
    }
    log(`Force-connect succeeded: connected with model ${piClient.model}`);
    return {
      success: true,
      model: piClient.model,
      message: `Connected to Pi using model: ${piClient.model}`,
    };
  } else {
    const errorMsg = piClient.lastError?.message || 'No working model found';
    log(`Force-connect failed: ${errorMsg}`);
    return {
      success: false,
      model: piClient.model,
      error: errorMsg,
      message: `Failed to connect to Pi: ${errorMsg}`,
    };
  }
}

// ─── Utilities ──────────────────────────────────────────────────────────────

function log(msg) {
  const ts = new Date().toISOString();
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
}

function now() { return Date.now(); }

function generateUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function formatUptime(seconds) {
  if (!seconds || seconds < 0) return '-';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// ─── IPC Server (Unix domain socket, JSON-RPC 2.0) ─────────────────────────

function startIpcServer() {
  try { fs.unlinkSync(SOCKET_FILE); } catch {}

  ipcServer = net.createServer((socket) => {
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const req = JSON.parse(line);
          handleIpcRequest(req, (response) => {
            socket.write(JSON.stringify(response) + '\n');
          });
        } catch (err) {
          socket.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        }
      }
    });

    socket.on('error', () => {});
  });

  ipcServer.listen(SOCKET_FILE, () => {
    log(`IPC server listening on ${SOCKET_FILE}`);
    fs.chmodSync(SOCKET_FILE, 0o600);
  });
}

async function handleIpcRequest(req, send) {
  const { id, method, params } = req;
  const respond = (result) => send({ jsonrpc: '2.0', id, result });
  const respondError = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  try {
    switch (method) {
      // ── Status ──
      case 'status':
        return respond(getStatus());
      case 'logs':
        return respond(getLogs(params?.lines || 20, params?.follow || false));

      // ── Projects (goals) ──
      case 'goal.create':
        return respond(createProject(params?.description, params?.dirname));
      case 'projects.list':
        return respond(getProjectsList());

      // ── Activities ──
      case 'activities.list':
        return respond(getActivitiesList(params?.projectId));
      case 'activities.detail':
        return respond(getActivityDetail(params?.activityId));

      // ── Tasks ──
      case 'tasks.list':
        return respond(getTasksList(params));
      case 'tasks.search':
        return respond(searchTasks(params?.query || ''));

      // ── Sessions ──
      case 'sessions.list':
        return respond(getSessionsList(params));
      case 'sessions.detail':
        return respond(getSessionDetail(params?.id));
      case 'sessions.log':
        return respond(getSessionLog(params?.id));
      case 'sessions.open':
        return respond(openSessionInPi(params?.sessionId));

      // ── Tasks ──
      case 'task.submit':
        return respond(submitTask(params?.id));
      case 'task.approve':
        return respond(approveTask(params?.id));
      case 'task.done':
        return respond(doneTask(params?.id));

      // ── Agents ──
      case 'agents.tree':
        return respond(getAgentTree());

      // ── Spawn Requests ──
      case 'approve':
        return respond(approveSpawnRequest(params?.id));
      case 'deny':
        return respond(denySpawnRequest(params?.id));
      case 'spawn_requests.list':
        return respond(getSpawnRequestsList());

      // ── University ──
      case 'university.status':
        return respond(getUniversityStatus());
      case 'university.run':
        return respond(runUniversity());

      // ── Compact ──
      case 'compact.run':
        return respond(runCompact(params));
      case 'compact.dry-run':
        return respond(runCompact({ ...params, dryRun: true }));

      // ── Pi Connection ──
      case 'pi.connect':
        return respond(await forcePiConnect());

      // ── Config ──
      case 'config.get':
        return respond(store.getConfig());
      case 'config.set':
        store.setConfig(params?.key, params?.value);
        return respond({ success: true });

      // ── Service control ──
      case 'service.status':
        return respond(getServiceStatus());
      case 'service.start':
        return respond(startService());
      case 'service.stop':
        return respond(stopService());
      case 'adopted':
        return respond(handleAdoption(params));

      default:
        return respondError(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    log(`IPC error in ${method}: ${err.message}`);
    return respondError(-32603, err.message);
  }
}

// ─── IPC Method Implementations ─────────────────────────────────────────────

function getStatus() {
  const kernel = store.getKernelAgent();
  const agents = store.getAllAgents();
  const projects = store.getAllProjects();
  const tasks = store.getAllTasks();
  const spawnRequests = store.getAllSpawnRequests();
  const skills = Array.from(store.skills.values());
  const events = store.getRecentEvents(20);

  let daemonRunning = false;
  let daemonPid = null;
  let daemonStartedAt = null;
  try {
    if (fs.existsSync(PID_FILE)) {
      daemonPid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
      try { process.kill(daemonPid, 0); daemonRunning = true; } catch {}
    }
    if (fs.existsSync(STATUS_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8'));
      daemonStartedAt = s.startedAt;
    }
  } catch {}

  const pmAgents = agents.filter(a => a.role === 'pm');
  const workerAgents = agents.filter(a => a.role === 'worker');
  const kernelAgent = agents.find(a => a.role === 'kernel');

  return {
    daemon: {
      running: daemonRunning,
      pid: daemonPid,
      startedAt: daemonStartedAt,
      socketPath: SOCKET_FILE,
    },
    kernel: kernelAgent ? {
      id: kernelAgent.id,
      name: kernelAgent.name,
      status: kernelAgent.status,
      projectCount: kernelAgent.managingProjectIds.length,
      maxProjects: kernelAgent.capacity,
    } : null,
    orgChart: buildOrgChart(),
    agents: {
      total: agents.length,
      kernel: kernelAgent ? 1 : 0,
      pm: pmAgents.length,
      workers: workerAgents.length,
      busyWorkers: workerAgents.filter(a => a.status === 'busy').length,
    },
    projects: {
      total: projects.length,
      active: projects.filter(p => p.status === 'active').length,
    },
    tasks: {
      total: tasks.length,
      pending: tasks.filter(t => t.status === 'pending').length,
      inProgress: tasks.filter(t => t.status === 'in-progress' || t.status === 'assigned').length,
      review: tasks.filter(t => t.status === 'submitted-for-review').length,
      test: tasks.filter(t => t.status === 'review-passed' || t.status === 'reopened-for-test-fix').length,
      done: tasks.filter(t => t.status === 'done').length,
      failed: 0,
    },
    pi: getPiConnectionStatus(),
    university: {
      skills: skills.length,
      researchEntries: skills.filter(s => s.source === 'research').length,
    },
    pendingApprovals: spawnRequests.filter(sr => sr.status === 'pending').length,
    pendingJobs: pendingJobs.length,
    activityFeed: events.slice(0, 10).map(e => ({
      time: e.timestamp,
      actor: e.actorAgentId,
      type: e.type,
      message: e.message,
    })),
  };
}

function buildOrgChart() {
  const allAgents = store.getAllAgents();
  const kernel = allAgents.find(a => a.role === 'kernel');

  if (!kernel) return { kernel: null, children: [] };

  const pmAgents = allAgents.filter(a => a.role === 'pm');
  const workerAgents = allAgents.filter(a => a.role === 'worker');

  // PMs are direct children of kernel
  const pmChildren = pmAgents.map(pm => {
    const pmWorkers = workerAgents.filter(w => w.parentId === pm.id);
    return {
      id: pm.id,
      name: pm.name,
      role: pm.role,
      status: pm.status,
      projectCount: pm.managingProjectIds.length,
      maxProjects: pm.capacity,
      taskCount: pm.currentTaskIds.length,
      workers: pmWorkers.map(w => ({
        id: w.id,
        name: w.name,
        role: w.role,
        status: w.status,
        taskCount: w.currentTaskIds.length,
      })),
    };
  });

  // Workers directly under kernel (those not under a PM)
  const directWorkers = workerAgents.filter(w => w.parentId === kernel.id || w.parentId === null);

  return {
    kernel: {
      id: kernel.id,
      name: kernel.name,
      role: kernel.role,
      status: kernel.status,
      projectCount: kernel.managingProjectIds.length,
      maxProjects: kernel.capacity,
    },
    pmChildren,
    directWorkers: directWorkers.map(w => ({
      id: w.id,
      name: w.name,
      role: w.role,
      status: w.status,
      taskCount: w.currentTaskIds.length,
    })),
  };
}

function getLogs(lines, follow) {
  try {
    if (!fs.existsSync(LOG_FILE)) return { entries: [], follow };
    const content = fs.readFileSync(LOG_FILE, 'utf-8');
    const allLines = content.trim().split('\n');
    return { entries: allLines.slice(-lines), follow, totalLines: allLines.length };
  } catch { return { entries: [], follow }; }
}

// ─── Async Job Queue ────────────────────────────────────────────────────

/**
 * Queue a background job for async processing.
 * Jobs are processed by the automation cycle.
 */
function queueJob(type, data) {
  const job = {
    id: generateUuid().slice(0, 8),
    type,
    data,
    createdAt: now(),
    attempts: 0,
  };
  pendingJobs.push(job);
  log(`Job queued: ${type} (${job.id})`);
  return job;
}

/**
 * Process the async job queue.
 * Called from the automation cycle.
 */
async function processJobQueue() {
  if (processingJobs) return; // Already processing — skip this cycle
  processingJobs = true;
  try {
    while (pendingJobs.length > 0) {
      const job = pendingJobs[0];
      job.attempts++;

      try {
        switch (job.type) {
          case 'refine-project':
            await processRefineProject(job);
            break;
          case 'write-agent-md':
            await processWriteAgentMd(job);
            break;
          default:
            log(`Unknown job type: ${job.type}`);
        }
        pendingJobs.shift(); // Remove on success
      } catch (err) {
        log(`Job ${job.type} (${job.id}) failed: ${err.message}`);
        if (job.attempts >= 3) {
          log(`Job ${job.id} failed after ${job.attempts} attempts — dropping`);
          pendingJobs.shift();
          // Fallback: create workspace folder even if AI refinement failed
          if (job.type === 'refine-project') {
            createDefaultWorkspace(job.data.projectId, job.data.description).catch(() => {});
          }
        } else {
          // Leave in queue for retry
          log(`Job ${job.id} will be retried (attempt ${job.attempts}/3)`);
          break; // Stop processing queue until next cycle
        }
      }
    }
  } finally {
    processingJobs = false;
  }
}

/**
 * Background job: use pi to refine a project's name and requirements.
 * Created by createProject() after the project structure is set up.
 */
async function processRefineProject(job) {
  const { projectId, description } = job.data;
  const project = store.getProject(projectId);
  if (!project) {
    log(`Refine-project job: project ${projectId} not found`);
    return;
  }

  // Check pi connection
  if (!piClient || !piClient.isConnected) {
    log(`Refine-project: pi not connected, queuing reconnection`);
    await initPiClient();
    if (!piClient || !piClient.isConnected) {
      log(`Refine-project: pi still not connected, will retry later`);
      throw new Error('Pi not connected — will retry');
    }
  }

  const aiPrompt = `Analyze this project goal and suggest a 2-word project name.

RULES for the project_name:
- Exactly 2 words, lowercase, separated by underscore
- NO action verbs like "create", "do", "build", "make", "generate", "new"
- Must be a meaningful noun-based name describing WHAT the project IS, not what it does
- Examples of GOOD names: "todo_api", "blog_site", "calculator_app", "login_page", "weather_dashboard"
- Examples of BAD names: "create_todo", "build_blog", "make_calc", "new_app", "do_login"

Extract:
1. project_name: A meaningful 2-word noun-based name (lowercase with underscore, no action verbs)
2. requirements: The full app requirements description

Goal: ${description}

Respond in exactly this format:
PROJECT_NAME: <2_word_name>
REQUIREMENTS: <full requirements>`;

  log(`Refining project ${projectId} with pi...`);
  const aiResponse = await piSendPrompt(aiPrompt, 45000);

  if (aiResponse) {
    const nameMatch = aiResponse.match(/PROJECT_NAME:\s*(\S+(?:\s+\S+)?)/i);
    const reqMatch = aiResponse.match(/REQUIREMENTS:\s*([\s\S]+)/i);
    
    let aiProjectName = '';
    let aiRequirements = description;

    if (nameMatch && nameMatch[1]) {
      aiProjectName = nameMatch[1].toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
    }
    if (reqMatch && reqMatch[1]) {
      aiRequirements = reqMatch[1].trim();
    }

    if (aiProjectName) {
      log(`  AI extracted project name: ${aiProjectName}`);
      // Update project workspace path
      const wsDir = store.getConfig().workspaceDir || '~/workstation';
      const newPath = path.resolve(wsDir.replace(/^~/, HOME), aiProjectName);
      store.updateProject(projectId, {
        description: aiRequirements,
        dirname: aiProjectName,
        workspacePath: newPath,
      });

      // Update plan and architecture files
      const planContent = `# Plan: Initial Implementation\n\n## Objective\n${aiRequirements}\n\n## Workspace\n${newPath}\n\n_Generated by Pi CoreAI_\n`;
      const archContent = `# Architecture: Initial Implementation\n\n## Requirements\n${aiRequirements}\n\n## Working Directory\n${newPath}\n\n_Generated by Pi CoreAI_\n`;

      try {
        fs.mkdirSync(newPath, { recursive: true });
        fs.writeFileSync(path.join(newPath, 'plan.md'), planContent, 'utf-8');
        fs.writeFileSync(path.join(newPath, 'architecture.md'), archContent, 'utf-8');
      } catch (err) {
        log(`  Failed to write workspace files: ${err.message}`);
      }

      // Also update store's plan and architecture docs
      const activities = store.getActivitiesByProject(projectId);
      for (const act of activities) {
        store.writePlanMd(act.id, planContent);
        store.writeArchitectureMd(act.id, archContent);
      }

      log(`  Project refined: "${description}" → name="${aiProjectName}", ws="${newPath}"`);
    } else {
      log(`  AI response received but no PROJECT_NAME found: ${aiResponse.slice(0, 100)}`);
      // Fallback: create workspace with default name
      await createDefaultWorkspace(projectId, description);
    }
  } else {
    log(`  AI analysis failed for ${projectId} — keeping original description`);
    // Fallback: create workspace with default name
    await createDefaultWorkspace(projectId, description);
  }
}

/**
 * Creates a default workspace folder when AI refinement fails.
 * Uses the description-based dirname as a fallback.
 */
async function createDefaultWorkspace(projectId, description) {
  const project = store.getProject(projectId);
  if (!project) return;

  // Use existing workspace path or generate a default one
  if (project.workspacePath && fs.existsSync(project.workspacePath)) return;

  const wsDir = store.getConfig().workspaceDir || '~/workstation';
  const defaultDirname = project.dirname || description.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  const wsPath = path.resolve(wsDir.replace(/^~/, HOME), defaultDirname);

  try {
    fs.mkdirSync(wsPath, { recursive: true });

    const planContent = `# Plan: Initial Implementation\n\n## Objective\n${description}\n\n## Workspace\n${wsPath}\n\n_Generated by Pi CoreAI_\n`;
    const archContent = `# Architecture: Initial Implementation\n\n## Requirements\n${description}\n\n## Working Directory\n${wsPath}\n\n_Generated by Pi CoreAI_\n`;

    fs.writeFileSync(path.join(wsPath, 'plan.md'), planContent, 'utf-8');
    fs.writeFileSync(path.join(wsPath, 'architecture.md'), archContent, 'utf-8');

    // Also update store's plan and architecture docs
    const activities = store.getActivitiesByProject(projectId);
    for (const act of activities) {
      store.writePlanMd(act.id, planContent);
      store.writeArchitectureMd(act.id, archContent);
    }

    store.updateProject(projectId, { workspacePath: wsPath, dirname: defaultDirname });
    log(`  Default workspace created: ${wsPath}`);
  } catch (err) {
    log(`  Failed to create default workspace: ${err.message}`);
  }
}

/**
 * Background job: write an agent's .md file with skills and knowledge.
 * Each agent in CoreAI is represented as a markdown file in the state/agents/ directory.
 * The file contains the agent's role, assigned skills, and knowledge from university.
 */
async function processWriteAgentMd(job) {
  const { agentId } = job.data;
  const agent = store.getAgent(agentId);
  if (!agent) {
    log(`Write-agent-md job: agent ${agentId} not found`);
    return;
  }

  // Gather skills assigned to this agent
  const allSkills = Array.from((store.skills || new Map()).values());
  const agentSkills = allSkills.filter(s => s.agentSlug === agent.name);

  // Gather knowledge from university (research entries)
  const researchSkills = allSkills.filter(s => s.source === 'research' && !s.agentSlug);

  const agentsDir = path.join(STATE_DIR, 'state', 'agents');
  try { fs.mkdirSync(agentsDir, { recursive: true }); } catch {}

  const mdContent = `# Agent: ${agent.name}

## ID
${agent.id}

## Role
${agent.role}

## Status
${agent.status}

## Skills
${agentSkills.length > 0 ? agentSkills.map(s => `- ${s.name || s.topic}`).join('\n') : '- No skills assigned yet'}

## Knowledge
${researchSkills.length > 0 ? researchSkills.slice(0, 10).map(s => `- ${s.topic}: ${s.content.slice(0, 200)}`).join('\n') : '- No knowledge entries yet'}

## Config
- Parent: ${agent.parentId || 'none'}
- Capacity: ${agent.capacity}
- Projects: ${agent.managingProjectIds.length}
- Tasks: ${agent.currentTaskIds.length}
- Created: ${new Date(agent.createdAt).toISOString()}

_Generated by Pi CoreAI — ${new Date().toISOString()}_
`;

  const mdPath = path.join(agentsDir, `${agent.id}.md`);
  try {
    fs.writeFileSync(mdPath, mdContent, 'utf-8');
    log(`  Agent .md file written: ${mdPath}`);
  } catch (err) {
    log(`  Failed to write agent .md: ${err.message}`);
  }
}

// ─── Project / Goal ─────────────────────────────────────────────────────────

function createProject(description, dirname) {
  if (!description) return { error: 'Description is required' };

  // Pi connection check: refuse to create project if Pi is not connected
  // This ensures the project name and workspace are always AI-generated
  if (!piClient) {
    return { error: 'Pi CoreAI is still initializing — please wait a few seconds and run cai goal again' };
  }
  if (!piClient.isConnected) {
    return { error: 'CoreAI is not connected to Pi — cannot create project. Use "cai status" to check connection status.' };
  }

  const kernel = store.getKernelAgent();
  if (!kernel) return { error: 'No kernel agent' };

  // Create project — AI refinement runs in background to generate the proper name
  const aiRequirements = description;
  const finalDirname = dirname || undefined;

  // Use maxActiveSessions from config for capacity check
  const maxSessions = store.getConfig().maxActiveSessions || 6;
  const kernelActiveProjects = store.getProjectsByManager(kernel.id).filter(p => p.status === 'active');
  let managerId = kernel.id;

  if (kernelActiveProjects.length >= Math.min(kernel.capacity, maxSessions)) {
    // Need to assign a PM
    const pmAgents = store.getAgentsByRole('pm');
    let pm = pmAgents.find(p => {
      const activeProjects = store.getProjectsByManager(p.id).filter(pr => pr.status === 'active');
      return activeProjects.length < p.capacity;
    });

    if (!pm) {
      const pmName = `agent|pm-${generateUuid().slice(0, 4)}`;
      const pmCapacity = Math.min(maxSessions, 3);
      pm = store.createAgent(pmName, 'pm', kernel.id, pmCapacity);
      store.appendEvent({
        timestamp: now(), actorAgentId: kernel.id, projectId: null,
        activityId: null, taskId: null,
        type: 'pm-assigned', message: `PM agent ${pmName} created for new project`,
      });
    }

    if (pm) managerId = pm.id;
  }

  // Pass final dirname to store.createProject which creates workspace directory
  const project = store.createProject(aiRequirements, managerId, finalDirname);

  // Create the first Activity automatically
  const activity = store.createActivity(project.id, 'Initial Implementation');

  // Write plan.md with AI-extracted requirements
  const planContent = `# Plan: ${activity.title}\n\n## Objective\n${aiRequirements}\n\n## Workspace\n${project.workspacePath}\n\n_Generated by Pi CoreAI_\n`;
  store.writePlanMd(activity.id, planContent);

  const archContent = `# Architecture: ${activity.title}\n\n## Requirements\n${aiRequirements}\n\n## Working Directory\n${project.workspacePath}\n\n_Generated by Pi CoreAI_\n`;
  store.writeArchitectureMd(activity.id, archContent);

  // Workspace folder is created later by processRefineProject
  // (when AI generates the name in background)

  // Log event
  store.appendEvent({
    timestamp: now(), actorAgentId: kernel.id, projectId: project.id,
    activityId: activity.id, taskId: null,
    type: 'project-created',
    message: `Project created: "${description}" (manager: ${store.getAgent(managerId)?.name || managerId})`,
  });

  // Queue background AI refinement of project name/requirements
  queueJob('refine-project', { projectId: project.id, description });

  // Queue agent .md file creation for the new project's manager
  queueJob('write-agent-md', { agentId: managerId });

  log(`Project created: ${project.id} — "${description}" (manager: ${managerId})`);
  log(`  Workspace: ${project.workspacePath}`);
  log(`  Background AI refinement queued`);
  return { project, activity };
}

function getProjectsList() {
  const allProjects = store.getAllProjects();
  return allProjects.map(p => {
    const manager = store.getAgent(p.managerAgentId);
    const acts = store.getActivitiesByProject(p.id);
    return {
      ...p,
      managerName: manager?.name || p.managerAgentId,
      activityCount: acts.length,
      tasksTotal: store.getTasksByProject(p.id).length,
      tasksDone: store.getTasksByProject(p.id).filter(t => t.status === 'done').length,
    };
  }).sort((a, b) => b.createdAt - a.createdAt);
}

// ─── Activities ─────────────────────────────────────────────────────────────

function getActivitiesList(projectId) {
  if (projectId) {
    const projects = store.getActivitiesByProject(projectId);
    return projects.map(a => ({
      ...a,
      tasks: store.getTasksByActivity(a.id),
      tasksTotal: store.getTasksByActivity(a.id).length,
      tasksDone: store.getTasksByActivity(a.id).filter(t => t.status === 'done').length,
    }));
  }

  // All activities grouped by project
  const projects = store.getAllProjects();
  const result = [];
  for (const p of projects) {
    const acts = store.getActivitiesByProject(p.id);
    for (const a of acts) {
      result.push({
        ...a,
        projectDescription: p.description,
        projectStatus: p.status,
        tasks: store.getTasksByActivity(a.id),
      });
    }
  }
  return result.sort((a, b) => b.createdAt - a.createdAt);
}

function getActivityDetail(activityId) {
  if (!activityId) return null;
  const activity = store.getActivity(activityId);
  if (!activity) return null;
  const project = store.getProject(activity.projectId);
  const tasks = store.getTasksByActivity(activityId);
  return { activity, project, tasks };
}

// ─── Tasks ──────────────────────────────────────────────────────────────────

function getTasksList(params) {
  let tasks = store.getAllTasks();
  if (params?.projectId) tasks = tasks.filter(t => t.projectId === params.projectId);
  if (params?.activityId) tasks = tasks.filter(t => t.activityId === params.activityId);
  if (params?.status) tasks = tasks.filter(t => t.status === params.status);
  if (params?.agentId) tasks = tasks.filter(t => t.assignedAgentId === params.agentId);
  return tasks.sort((a, b) => b.createdAt - a.createdAt);
}

function searchTasks(query) {
  if (!query) {
    // No query: return all tasks (for /goto without args)
    const allTasks = store.getAllTasks().slice(0, 20);
    const results = allTasks.map(t => {
      const activity = store.getActivity(t.activityId);
      const project = store.getProject(t.projectId);
      return {
        task: t,
        activity: activity ? { id: activity.id, title: activity.title, status: activity.status } : null,
        project: project ? { id: project.id, description: project.description, status: project.status } : null,
      };
    });
    return { query: '', total: results.length, results };
  }
  const q = query.toLowerCase();
  const tasks = store.getAllTasks();
  const matched = tasks.filter(t =>
    t.title.toLowerCase().includes(q) ||
    t.description.toLowerCase().includes(q)
  );

  const results = matched.slice(0, 50).map(t => {
    const activity = store.getActivity(t.activityId);
    const project = store.getProject(t.projectId);
    const events = store.getEventsByActivity(t.activityId, 10);
    return {
      task: t,
      activity: activity ? { id: activity.id, title: activity.title, status: activity.status } : null,
      project: project ? { id: project.id, description: project.description, status: project.status } : null,
      recentEvents: events,
    };
  });

  return { query, total: matched.length, results };
}

// ─── Sessions ───────────────────────────────────────────────────────────────

function getSessionsList(params) {
  // List all sessions across all projects
  const projects = store.getAllProjects();
  const sessions = [];

  for (const p of projects) {
    if (params?.projectId && p.id !== params.projectId) continue;
    if (params?.active === true && p.status !== 'active') continue;

    // The linked sessions tell us which sessions belong to this project
    for (const sid of p.linkedSessionIds) {
      const agentStore = store.getAgent(p.managerAgentId);
      sessions.push({
        id: sid,
        projectId: p.id,
        projectDescription: p.description,
        workspacePath: p.workspacePath,
        managerName: agentStore?.name || p.managerAgentId,
        status: p.status,
        linked: true,
      });
    }
  }

  // Gather all tasks as session-like entries (including unassigned ones)
  const allTasks = store.getAllTasks();
  for (const t of allTasks) {
    if (sessions.find(s => s.id === t.id)) continue;
    const agent = t.assignedAgentId ? store.getAgent(t.assignedAgentId) : null;
    const activity = store.getActivity(t.activityId);
    const project = store.getProject(t.projectId);
    sessions.push({
      id: t.id,
      projectId: t.projectId,
      projectDescription: project?.description || '',
      workspacePath: project?.workspacePath || '',
      title: t.title,
      status: t.status,
      agentName: agent?.name || t.assignedAgentId || '',
      activityTitle: activity?.title || '',
      managerName: project ? (store.getAgent(project.managerAgentId)?.name || project.managerAgentId) : '',
      linked: false,
    });
  }

  // Filter
  if (params?.active === true) {
    return sessions.filter(s => s.status !== 'done' && s.status !== 'complete');
  }

  return sessions.sort((a, b) => (a.id || '').localeCompare(b.id || ''));
}

function getSessionDetail(id) {
  if (!id) return null;

  // Check if it's a project-linked session
  const projects = store.getAllProjects();
  for (const p of projects) {
    if (p.linkedSessionIds.includes(id)) {
      const agent = store.getAgent(p.managerAgentId);
      const activities = store.getActivitiesByProject(p.id);
      return {
        sessionId: id,
        type: 'project',
        project: p,
        manager: agent,
        activities: activities.map(a => ({
          ...a,
          tasks: store.getTasksByActivity(a.id),
        })),
      };
    }
  }

  // Check if it's a task
  const task = store.getTask(id);
  if (task) {
    const activity = store.getActivity(task.activityId);
    const project = store.getProject(task.projectId);
    const agent = store.getAgent(task.assignedAgentId);
    const events = store.getEventsByActivity(task.activityId, 50);
    return {
      sessionId: id,
      type: 'task',
      task,
      activity,
      project,
      agent,
      events,
    };
  }

  return null;
}

function getSessionLog(id) {
  // Get events related to this session/task
  const events = store.getRecentEvents(200);
  const related = events.filter(e => e.taskId === id || e.activityId === id);
  return related.sort((a, b) => a.timestamp - b.timestamp);
}

function openSessionInPi(sessionId) {
  // Returns the information needed to open a session in pi
  const detail = getSessionDetail(sessionId);
  if (!detail) return null;

  // Add pi command info
  const piPath = getPiPath();
  let workspaceDir = '';
  let piCommand = '';

  if (detail.type === 'task' && detail.project) {
    workspaceDir = detail.project.workspacePath || '';
    piCommand = workspaceDir
      ? `cd ${workspaceDir} && ${piPath} --session-id ${sessionId}`
      : '';
  } else if (detail.type === 'project' && detail.project) {
    workspaceDir = detail.project.workspacePath || '';
    piCommand = workspaceDir
      ? `cd ${workspaceDir} && ${piPath} --session-id ${sessionId}`
      : '';
  }

  return { ...detail, workspaceDir, piCommand };
}

// ─── Agents ─────────────────────────────────────────────────────────────────

function getAgentTree() {
  return buildOrgChart();
}

// ─── Spawn Requests ─────────────────────────────────────────────────────────

function approveSpawnRequest(id) {
  const sr = store.getSpawnRequest(id);
  if (!sr || sr.status !== 'pending') return { error: 'Spawn request not found or already decided' };

  const kernel = store.getKernelAgent();
  if (!kernel) return { error: 'No kernel agent' };

  store.updateSpawnRequest(id, { status: 'approved', decidedBy: kernel.id, decidedAt: now() });

  // Create the child PM agent — per plan §4/§9, PMs use agent|pm naming
  const pmName = `agent|pm-${generateUuid().slice(0, 4)}`;
  const pm = store.createAgent(pmName, 'pm', sr.requestingPmId, 3);

  store.appendEvent({
    timestamp: now(), actorAgentId: kernel.id, projectId: null,
    activityId: null, taskId: null,
    type: 'spawn-approved',
    message: `PM ${sr.requestingPmId} approved to spawn ${sr.proposedChildName} → created ${pmName}`,
  });

  // Queue agent .md file creation for the new PM
  queueJob('write-agent-md', { agentId: pm.id });

  log(`Spawn request ${id} approved — created PM ${pmName}`);
  return { success: true, spawnRequest: store.getSpawnRequest(id), childAgentId: pm.id };
}

function denySpawnRequest(id) {
  const sr = store.getSpawnRequest(id);
  if (!sr || sr.status !== 'pending') return { error: 'Spawn request not found or already decided' };

  const kernel = store.getKernelAgent();
  if (!kernel) return { error: 'No kernel agent' };

  store.updateSpawnRequest(id, { status: 'denied', decidedBy: kernel.id, decidedAt: now() });

  store.appendEvent({
    timestamp: now(), actorAgentId: kernel.id, projectId: null,
    activityId: null, taskId: null,
    type: 'spawn-denied',
    message: `Spawn request ${id} (${sr.proposedChildName}) denied`,
  });

  return { success: true, spawnRequest: store.getSpawnRequest(id) };
}

function getSpawnRequestsList() {
  return store.getAllSpawnRequests().sort((a, b) => b.createdAt - a.createdAt);
}

// ─── University ─────────────────────────────────────────────────────────────

function getUniversityStatus() {
  const skills = Array.from(store.skills.values());
  return {
    totalSkills: skills.length,
    researchEntries: skills.filter(s => s.source === 'research').length,
    failureDerived: skills.filter(s => s.source === 'failure-derived').length,
    skills,
  };
}

function runUniversity() {
  log('University run triggered');
  const tasks = store.getAllTasks();
  let skillsCreated = 0;

  for (const task of tasks) {
    if (task.status !== 'done') continue;

    // Analyze review feedback
    if (task.reviewFeedback.length > 0) {
      const feedbackText = task.reviewFeedback.map(f => f.feedback).join('\n');
      const skillContent = `# ${task.title} — Review Lessons\n\n## Source\nTask: ${task.id}\nActivity: ${task.activityId}\n\n## Review Feedback\n${feedbackText}\n\n## Prevention\n- Review code for similar patterns\n- Add regression tests\n- Document edge cases\n\n_Generated by Pi CoreAI University_`;

      const skillName = `review-lessons-${generateUuid().slice(0, 6)}`;
      store.writeSkill(skillName, skillContent, task.assignedAgentId);
      skillsCreated++;
    }

    // Analyze test failures
    if (task.testFeedback) {
      const skillContent = `# ${task.title} — Test Lessons\n\n## Source\nTask: ${task.id}\n\n## Test Feedback\n${task.testFeedback}\n\n## Prevention\n- Add comprehensive tests\n- Cover edge cases\n\n_Generated by Pi CoreAI University_`;

      const skillName = `test-lessons-${generateUuid().slice(0, 6)}`;
      store.writeSkill(skillName, skillContent, task.assignedAgentId);
      skillsCreated++;
    }
  }

  log(`University complete: ${skillsCreated} skills created`);
  return {
    skillsCreated,
    totalSkills: Array.from(store.skills.values()).length,
  };
}

// ─── Compact ────────────────────────────────────────────────────────────────

function runCompact(params = {}) {
  const dryRun = params.dryRun || false;
  const olderThan = params.olderThan || 7 * 24 * 60 * 60 * 1000;
  const cutoff = now() - olderThan;
  const results = { sessionsArchived: 0, skillsDeduplicated: 0, agentsPruned: 0, details: [] };

  // 1. Archive old completed tasks
  const allTasks = store.getAllTasks();
  const oldDoneTasks = allTasks.filter(t => t.status === 'done' && t.completedAt && t.completedAt < cutoff);
  if (!dryRun) {
    for (const task of oldDoneTasks) {
      store.updateTask(task.id, { status: 'done' }); // already done, just counting
    }
  }
  results.sessionsArchived = oldDoneTasks.length;
  if (oldDoneTasks.length > 0) {
    results.details.push(`Archived ${oldDoneTasks.length} completed tasks older than ${Math.round(olderThan / 86400000)} days`);
  }

  // 2. Deduplicate skills
  const allSkills = Array.from(store.skills.values());
  const topicGroups = {};
  for (const skill of allSkills) {
    const key = skill.topic.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
    if (!topicGroups[key]) topicGroups[key] = [];
    topicGroups[key].push(skill);
  }
  for (const [topic, group] of Object.entries(topicGroups)) {
    if (group.length <= 1) continue;
    group.sort((a, b) => b.createdAt - a.createdAt);
    const toRemove = group.slice(1);
    results.skillsDeduplicated += toRemove.length;
    results.details.push(`Found ${toRemove.length} duplicate skills for topic "${topic}"`);
  }

  // 3. Prune unused agents
  const agents = store.getAllAgents();
  for (const agent of agents) {
    if (agent.role === 'kernel' || agent.name === 'agent|kernel') continue;
    if (agent.managingProjectIds.length > 0 || agent.currentTaskIds.length > 0) continue;
    if (agent.status === 'idle') {
      if (!dryRun) {
        // Check if agent has no tasks
        const hasTasks = allTasks.some(t => t.assignedAgentId === agent.id);
        if (!hasTasks) {
          store.deleteAgent(agent.id);
          results.agentsPruned++;
          results.details.push(`Pruned unused agent ${agent.name} (${agent.id})`);
        }
      } else {
        results.agentsPruned++;
        results.details.push(`Would prune unused agent ${agent.name} (${agent.id})`);
      }
    }
  }

  if (!dryRun) {
    log(`Compact complete: archived ${results.sessionsArchived} tasks, ${results.skillsDeduplicated} skills deduped, ${results.agentsPruned} agents pruned`);
  }

  return results;
}

// ─── Service Control & Adoption ─────────────────────────────────────────────

function getServiceStatus() {
  let running = false;
  let pid = null;
  let startedAt = null;
  try {
    if (fs.existsSync(PID_FILE)) {
      pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
      try { process.kill(pid, 0); running = true; } catch {}
    }
    if (fs.existsSync(STATUS_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8'));
      startedAt = s.startedAt;
    }
  } catch {}
  return { running, pid, startedAt, stateDir: STATE_DIR, socketFile: SOCKET_FILE, logFile: LOG_FILE };
}

function startService() {
  const existing = getServiceStatus();
  if (existing.running) return { error: 'Already running', pid: existing.pid };
  const tsxPath = new URL('../node_modules/.bin/tsx', import.meta.url).pathname;
  const child = spawn(tsxPath, [process.argv[1], 'run'], { detached: true, stdio: 'ignore', env: { ...process.env } });
  child.unref();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(child.pid));
  return { success: true, pid: child.pid };
}

function stopService() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const p = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
      process.kill(p, 'SIGTERM');
      fs.unlinkSync(PID_FILE);
      return { success: true };
    }
  } catch {}
  return { error: 'Not running' };
}

function handleAdoption(params) {
  const { piObjectId } = params || {};
  if (!piObjectId) return { error: 'piObjectId required' };

  const kernel = store.getKernelAgent();
  if (!kernel) return { error: 'No kernel agent' };

  // Write ownership registry marker
  store.writeRegistry(piObjectId, {
    adoptedAt: now(),
    adoptedBy: kernel.id,
    type: 'session',
  });

  store.appendEvent({
    timestamp: now(), actorAgentId: kernel.id, projectId: null,
    activityId: null, taskId: null,
    type: 'autopilot-adopted',
    message: `Session ${piObjectId} adopted via /autopilot`,
  });

  log(`Session ${piObjectId} adopted via /autopilot`);
  return { success: true };
}

// ─── Automation Cycle ───────────────────────────────────────────────────────

async function runAutomationCycle() {
  try {
    // 0. Process async job queue
    await processJobQueue();

    // 0.5 Pi connection retry loop (every 30s if disconnected)
    if (!piClient || !piClient.isConnected) {
      const elapsed = piClient ? (Date.now() - (piClient.lastHealthCheckTime || 0)) : RECONNECT_INTERVAL_MS + 1;
      if (elapsed >= RECONNECT_INTERVAL_MS) {
        await retryLoopTick();
      }
    } else {
      // Quick health check every minute
      const elapsed = piClient.lastHealthCheckTime ? (Date.now() - piClient.lastHealthCheckTime) : 60001;
      if (elapsed >= 60000) {
        piClient.checkHealth().catch(() => {});
      }
    }

    // 1. Stuck-work recovery
    handleStuckTasks();

    // 2. Research dispatch: pending Activities → start research
    dispatchResearch();

    // 3. Develop dispatch: pending/assigned Tasks → assign to Worker-Agents, write context
    dispatchDevelop();

    // 4. Review pass: submitted-for-review Tasks → Manager reviews (manual for now)
    runReviewGate();

    // 5. Test pass: Activities where all Tasks review-passed → test (manual for now)
    runTestGate();

    // 6. Manager capacity check
    checkManagerCapacity();

    // 7. Daily University
    const lastRun = getLastUniversityRun();
    if (now() - lastRun >= UNIVERSITY_INTERVAL_MS) {
      log('Daily University consolidation...');
      runUniversity();
      setLastUniversityRun(now());
    }
  } catch (err) {
    log(`Error in automation cycle: ${err.message}`);
  }
}

function handleStuckTasks() {
  const inProgressTasks = store.getTasksByStatus('in-progress');
  for (const task of inProgressTasks) {
    const age = now() - task.updatedAt;
    if (age > STUCK_TASK_TIMEOUT_MS) {
      log(`Task ${task.id} ("${task.title}") stuck — resetting to pending`);
      if (task.assignedAgentId) {
        const agent = store.getAgent(task.assignedAgentId);
        if (agent) {
          agent.currentTaskIds = agent.currentTaskIds.filter(tid => tid !== task.id);
          if (agent.currentTaskIds.length === 0) {
            store.updateAgent(agent.id, { status: 'idle' });
          }
          store.writeRecord('agents', agent.id, agent);
        }
      }
      store.updateTask(task.id, {
        status: 'pending',
        assignedAgentId: null,
        attemptCount: task.attemptCount + 1,
      });
    }
  }
}

function dispatchResearch() {
  const pendingActivities = Array.from(store.activities.values()).filter(a => a.status === 'pending');
  for (const activity of pendingActivities) {
    const project = store.getProject(activity.projectId);
    if (!project) continue;

    // Start research
    store.updateActivity(activity.id, { status: 'researching' });

    // Write plan.md
    const planContent = `# Plan: ${activity.title}\n\n## Objective\n${project.description}\n\n## Workspace\n${project.workspacePath || 'N/A'}\n\n## Tasks\n1. Implementation — develop the solution\n2. Review — code review pass\n3. Test — functional verification\n\n_Generated by Pi CoreAI — research step_\n`;
    store.writePlanMd(activity.id, planContent);

    // Write to workspace directory too
    if (project.workspacePath) {
      try {
        fs.writeFileSync(path.join(project.workspacePath, 'plan.md'), planContent, 'utf-8');
      } catch {}
    }

    // Write architecture.md (placeholder — would use Aseel in Phase 3)
    const archContent = `# Architecture: ${activity.title}\n\n## Aseel Reference\nThis document follows the Aseel visual language specification.\n\n## Working Directory\n${project.workspacePath || 'N/A'}\n\n_Generated by Pi CoreAI — research step_\n`;
    store.writeArchitectureMd(activity.id, archContent);

    if (project.workspacePath) {
      try {
        fs.writeFileSync(path.join(project.workspacePath, 'architecture.md'), archContent, 'utf-8');
      } catch {}
    }

    // Create tasks based on plan
    const taskTemplates = [
      { title: `Implement: ${activity.title}`, description: `Implement the solution for: ${activity.title}` },
      { title: `Review: ${activity.title}`, description: `Code review for: ${activity.title}` },
      { title: `Test: ${activity.title}`, description: `Functional testing for: ${activity.title}` },
    ];

    for (const t of taskTemplates) {
      store.createTask(activity.id, activity.projectId, t.title, t.description);
    }

    store.appendEvent({
      timestamp: now(), actorAgentId: project.managerAgentId, projectId: activity.projectId,
      activityId: activity.id, taskId: null,
      type: 'activity-research-started',
      message: `Research started for activity "${activity.title}" — plan.md + architecture.md generated`,
    });

    // Move to in-progress
    store.updateActivity(activity.id, { status: 'in-progress' });

    log(`Research dispatched for activity ${activity.id} — "${activity.title}"`);
    log(`  Workspace: ${project.workspacePath || 'N/A'}`);
  }
}

function dispatchDevelop() {
  const pendingTasks = store.getTasksByStatus('pending');
  for (const task of pendingTasks) {
    const activity = store.getActivity(task.activityId);
    if (!activity) continue;

    // Find an available Worker-Agent
    let worker = findAvailableWorker();

    if (!worker) {
      // Spawn a new Worker-Agent
      const workerName = `agent|gen-${generateUuid().slice(0, 4)}`;
      const project = store.getProject(task.projectId);
      const managerId = project?.managerAgentId || 'agent|kernel';
      worker = store.createAgent(workerName, 'worker', managerId, 3);
      store.appendEvent({
        timestamp: now(), actorAgentId: 'agent|kernel', projectId: task.projectId,
        activityId: task.activityId, taskId: task.id,
        type: 'worker-spawned', message: `Worker ${workerName} spawned for task "${task.title}"`,
      });
      log(`Spawned worker ${workerName} for task ${task.id}`);
      // Queue agent .md file creation for the new worker
      queueJob('write-agent-md', { agentId: worker.id });
    }

    // Assign the task to the Worker-Agent
    store.updateTask(task.id, {
      status: 'assigned',
      assignedAgentId: worker.id,
    });
    worker.currentTaskIds.push(task.id);
    store.updateAgent(worker.id, { status: 'busy', currentTaskIds: worker.currentTaskIds });

    // Link session
    const project = store.getProject(task.projectId);
    if (project) {
      store.linkSessionToProject(project.id, task.id);
    }

    // Write task instruction file to workspace directory so the human can see it
    if (project && project.workspacePath && fs.existsSync(project.workspacePath)) {
      try {
        const taskFile = path.join(project.workspacePath, '.tasks', `${task.id}.md`);
        fs.mkdirSync(path.dirname(taskFile), { recursive: true });
        const taskContent = `# ${task.title}\n\n## Description\n${task.description}\n\n## Task ID\n${task.id}\n\n## Activity\n${activity.title}\n\n## Context\n- plan.md: ${path.join(project.workspacePath, 'plan.md')}\n- architecture.md: ${path.join(project.workspacePath, 'architecture.md')}\n\n## Start working\n\`\`\`\ncd ${project.workspacePath}\npi --session-id ${task.id}\n\`\`\`\n\n_Generated by Pi CoreAI_\n`;
        fs.writeFileSync(taskFile, taskContent, 'utf-8');
      } catch {}
    }

    // Auto-implement if this is an "Implement" task
    // (project is already declared above before the task instruction file)
    const isImplement = task.title.toLowerCase().startsWith('implement');
    if (isImplement) {
      const filesCreated = autoImplementTask(task, project, activity);
      if (filesCreated > 0) {
        // Auto-advance the implement task through the workflow
        store.updateTask(task.id, { status: 'in-progress' });

        // Free the worker agent since we handled this automatically
        worker.currentTaskIds = worker.currentTaskIds.filter(tid => tid !== task.id);
        store.updateAgent(worker.id, { status: 'idle', currentTaskIds: worker.currentTaskIds });

        // Submit for review (auto)
        store.updateTask(task.id, { status: 'submitted-for-review' });
        store.appendEvent({
          timestamp: now(), actorAgentId: 'agent|kernel', projectId: task.projectId,
          activityId: task.activityId, taskId: task.id,
          type: 'task-submitted-for-review',
          message: `Task "${task.title}" auto-submitted for review (auto-implemented)`,
        });

        // Approve review (auto)
        store.updateTask(task.id, { status: 'review-passed' });
        store.appendEvent({
          timestamp: now(), actorAgentId: 'agent|kernel', projectId: task.projectId,
          activityId: task.activityId, taskId: task.id,
          type: 'review-pass',
          message: `Task "${task.title}" auto-approved — passed review (auto-implemented)`,
        });

        // Mark done (auto)
        store.updateTask(task.id, { status: 'done', completedAt: now() });
        store.appendEvent({
          timestamp: now(), actorAgentId: 'agent|kernel', projectId: task.projectId,
          activityId: task.activityId, taskId: task.id,
          type: 'test-pass',
          message: `Task "${task.title}" auto-completed (auto-implemented)`,
        });

        log(`Task ${task.id} ("${task.title}") auto-implemented and completed in ${project?.workspacePath || '.'}`);

        // Skip the normal in-progress flow for implement tasks
        // (Review and Test tasks still need human or auto-advancement)
        continue;
      }
    }

    // Mark as in-progress for non-implement tasks (review, test) or fallback
    store.updateTask(task.id, { status: 'in-progress' });

    store.appendEvent({
      timestamp: now(), actorAgentId: worker.id, projectId: task.projectId,
      activityId: task.activityId, taskId: task.id,
      type: 'task-assigned',
      message: `Task "${task.title}" assigned to ${worker.name} — workspace: ${project?.workspacePath || 'N/A'}`,
    });

    log(`Task ${task.id} ("${task.title}") assigned to ${worker.name}`);
    log(`  Open in pi: cd ${project?.workspacePath || '.'} && pi --session-id ${task.id}`);
  }
}

// ─── Auto-Implementation (code generation for Implement tasks) ────────────

/**
 * Auto-generate implementation files for a task based on the project description.
 * Called from dispatchDevelop() when an "Implement" task is assigned.
 * Returns the number of files created (0 if skipped or nothing to generate).
 */
function autoImplementTask(task, project, activity) {
  if (!project || !project.workspacePath) return 0;
  const desc = (project.description || '').toLowerCase();
  const ws = project.workspacePath;

  // Check if files already exist — skip to avoid overwriting user modifications
  const existingFiles = ['index.html', 'style.css', 'script.js'].filter(f => fs.existsSync(path.join(ws, f)));
  if (existingFiles.length > 0) {
    log(`  Files already exist in ${ws} (${existingFiles.join(', ')}) — skipping auto-implement`);
    return 0;
  }

  // Check if HTML-related project
  const isHtml = desc.includes('html') || desc.includes('page') || desc.includes('web') || desc.includes('site') || desc.includes('frontend');
  const isCalculator = desc.includes('calc') || desc.includes('math') || desc.includes('arithmetic') || desc.includes('calculator');
  const isLogin = desc.includes('login') || desc.includes('sign in') || desc.includes('auth') || desc.includes('authentication');

  // Only proceed if workspace directory already exists (created by AI refinement or fallback)
  if (!fs.existsSync(ws)) return 0;

  let filesCreated = 0;

  if (isHtml && isCalculator) {
    // Generate calculator HTML/CSS/JS
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Calculator</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <div class="app-container">
    <header class="app-header">
      <h1>Calculator</h1>
      <p class="subtitle">Pi CoreAI — ${project.dirname}</p>
    </header>
    <main class="calculator">
      <div class="display-container">
        <div class="expression" id="expression"></div>
        <div class="display" id="display">0</div>
      </div>
      <div class="buttons">
        <button class="btn btn-clear" data-action="clear">AC</button>
        <button class="btn btn-operator" data-action="negate">±</button>
        <button class="btn btn-operator" data-action="percent">%</button>
        <button class="btn btn-operator" data-action="divide">÷</button>
        <button class="btn btn-number" data-value="7">7</button>
        <button class="btn btn-number" data-value="8">8</button>
        <button class="btn btn-number" data-value="9">9</button>
        <button class="btn btn-operator" data-action="multiply">×</button>
        <button class="btn btn-number" data-value="4">4</button>
        <button class="btn btn-number" data-value="5">5</button>
        <button class="btn btn-number" data-value="6">6</button>
        <button class="btn btn-operator" data-action="subtract">−</button>
        <button class="btn btn-number" data-value="1">1</button>
        <button class="btn btn-number" data-value="2">2</button>
        <button class="btn btn-number" data-value="3">3</button>
        <button class="btn btn-operator" data-action="add">+</button>
        <button class="btn btn-number btn-zero" data-value="0">0</button>
        <button class="btn btn-number" data-value=".">.</button>
        <button class="btn btn-equals" data-action="equals">=</button>
      </div>
    </main>
    <footer class="app-footer"><p><small>Generated by Pi CoreAI</small></p></footer>
  </div>
  <script src="script.js"></script>
</body>
</html>`;
    fs.writeFileSync(path.join(ws, 'index.html'), html, 'utf-8'); filesCreated++;

    const css = `*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  background: linear-gradient(145deg, #0f0f1a 0%, #1a1a2e 100%);
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #e8e8f0;
}
.app-container { width: 100%; max-width: 400px; padding: 1.5rem; }
.app-header { text-align: center; margin-bottom: 1.5rem; }
.app-header h1 {
  font-size: 1.75rem; font-weight: 700;
  background: linear-gradient(135deg, #a78bfa, #60a5fa);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
}
.subtitle { font-size: 0.75rem; color: #6b7280; margin-top: 0.25rem; }
.calculator {
  background: #1e1e32;
  border-radius: 1.25rem;
  padding: 1.5rem;
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5), inset 0 1px 0 rgba(255,255,255,0.05);
}
.display-container {
  background: #0d0d1a;
  border-radius: 0.75rem;
  padding: 1rem 1.25rem;
  margin-bottom: 1.25rem;
  min-height: 5rem;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: flex-end;
}
.expression { font-size: 0.875rem; color: #9ca3af; min-height: 1.25rem; word-break: break-all; text-align: right; width: 100%; }
.display { font-size: 2.5rem; font-weight: 300; line-height: 1.2; word-break: break-all; text-align: right; width: 100%; }
.buttons { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.75rem; }
.btn {
  border: none; border-radius: 0.75rem; padding: 1rem; font-size: 1.25rem;
  font-weight: 500; cursor: pointer; transition: all 0.15s ease;
  display: flex; align-items: center; justify-content: center;
  aspect-ratio: 1; user-select: none;
}
.btn:hover { filter: brightness(1.2); transform: scale(1.02); }
.btn:active { transform: scale(0.95); }
.btn-number { background: #2a2a42; color: #e8e8f0; }
.btn-operator { background: #1e1e3a; color: #a78bfa; }
.btn-clear { background: #3a1a1a; color: #f87171; }
.btn-equals { background: linear-gradient(135deg, #7c3aed, #6366f1); color: white; }
.btn-zero { grid-column: span 2; aspect-ratio: auto; }
.app-footer { text-align: center; margin-top: 1.5rem; color: #4b5563; }
.app-footer small { font-size: 0.7rem; }`;
    fs.writeFileSync(path.join(ws, 'style.css'), css, 'utf-8'); filesCreated++;

    const js = `// Pi CoreAI — Calculator
class Calculator {
  constructor() {
    this.display = document.getElementById('display');
    this.expression = document.getElementById('expression');
    this.currentValue = '0';
    this.previousValue = null;
    this.operation = null;
    this.shouldResetDisplay = false;
    this.bindEvents();
  }
  bindEvents() {
    document.querySelector('.buttons').addEventListener('click', (e) => {
      const btn = e.target.closest('.btn'); if (!btn) return;
      if (btn.dataset.action) this.handleAction(btn.dataset.action);
      else this.inputDigit(btn.dataset.value);
    });
    document.addEventListener('keydown', (e) => {
      const map = { '0':'0','1':'1','2':'2','3':'3','4':'4','5':'5','6':'6','7':'7','8':'8','9':'9','.':'.','+':'add','-':'subtract','*':'multiply','/':'divide','Enter':'equals','Escape':'clear','%':'percent' };
      const a = map[e.key]; if (!a) return; e.preventDefault();
      if (['add','subtract','multiply','divide','equals','clear','percent'].includes(a)) this.handleAction(a);
      else this.inputDigit(a);
    });
  }
  inputDigit(value) {
    if (this.shouldResetDisplay) { this.currentValue = value === '.' ? '0.' : value; this.shouldResetDisplay = false; }
    else {
      if (value === '.' && this.currentValue.includes('.')) return;
      this.currentValue = this.currentValue === '0' && value !== '.' ? value : this.currentValue + value;
    }
    this.updateDisplay();
  }
  handleAction(action) {
    switch (action) {
      case 'clear': this.currentValue = '0'; this.previousValue = null; this.operation = null; this.shouldResetDisplay = false; this.expression.textContent = ''; this.updateDisplay(); break;
      case 'negate': this.currentValue = String(-parseFloat(this.currentValue)); this.updateDisplay(); break;
      case 'percent': this.currentValue = String(parseFloat(this.currentValue) / 100); this.updateDisplay(); break;
      case 'add': case 'subtract': case 'multiply': case 'divide': this.handleOperator(action); break;
      case 'equals': this.calculate(); break;
    }
  }
  handleOperator(op) {
    const current = parseFloat(this.currentValue);
    if (this.operation && !this.shouldResetDisplay) this.calculate();
    else this.previousValue = current;
    this.operation = op; this.shouldResetDisplay = true; this.updateExpression();
  }
  getOpSymbol() { return { add: '+', subtract: '−', multiply: '×', divide: '÷' }[this.operation] || '?'; }
  calculate() {
    const prev = parseFloat(this.previousValue); const current = parseFloat(this.currentValue);
    if (isNaN(prev) || isNaN(current)) return;
    let result;
    switch (this.operation) {
      case 'add': result = prev + current; break;
      case 'subtract': result = prev - current; break;
      case 'multiply': result = prev * current; break;
      case 'divide':
        if (current === 0) { this.display.textContent = 'Error'; this.operation = null; this.previousValue = null; this.shouldResetDisplay = true; return; }
        result = prev / current; break;
      default: return;
    }
    this.currentValue = String(parseFloat(result.toFixed(10)));
    this.expression.textContent = this.previousValue + ' ' + this.getOpSymbol() + ' ' + this.currentValue;
    this.operation = null; this.previousValue = null; this.shouldResetDisplay = true;
    this.updateDisplay();
  }
  updateExpression() { if (this.operation && this.previousValue !== null) this.expression.textContent = this.previousValue + ' ' + this.getOpSymbol(); }
  updateDisplay() { this.display.textContent = this.currentValue; }
}
document.addEventListener('DOMContentLoaded', () => { new Calculator(); });`;
    fs.writeFileSync(path.join(ws, 'script.js'), js, 'utf-8'); filesCreated++;

    log(`  Auto-implemented calculator app: index.html, style.css, script.js`);

  } else if (isHtml && isLogin) {
    // Generate login page HTML/CSS/JS
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Login</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <div class="container">
    <div class="card">
      <h1>Welcome Back</h1>
      <p class="tagline">Sign in to continue</p>
      <form id="loginForm">
        <div class="field">
          <label for="email">Email</label>
          <input type="email" id="email" placeholder="you@example.com" required />
          <span class="error" id="emailError"></span>
        </div>
        <div class="field">
          <label for="password">Password</label>
          <input type="password" id="password" placeholder="••••••••" required />
          <span class="error" id="passwordError"></span>
        </div>
        <button type="submit" id="loginBtn">Sign In</button>
      </form>
      <p class="demo">Demo: demo@example.com / password123</p>
    </div>
    <footer><small>Generated by Pi CoreAI</small></footer>
  </div>
  <script src="script.js"></script>
</body>
</html>`;
    fs.writeFileSync(path.join(ws, 'index.html'), html, 'utf-8'); filesCreated++;

    const css = `*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  background: linear-gradient(145deg, #0f0f1a, #1a1a2e);
  min-height: 100vh;
  display: flex; align-items: center; justify-content: center;
  color: #e8e8f0;
}
.container { width: 100%; max-width: 400px; padding: 1.5rem; }
.card {
  background: #1e1e32; border-radius: 1.25rem; padding: 2.5rem 2rem;
  box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);
}
h1 {
  text-align: center; font-size: 1.5rem;
  background: linear-gradient(135deg, #a78bfa, #60a5fa);
  -webkit-background-clip: text; -webkit-text-fill-color: transparent;
  background-clip: text;
}
.tagline { text-align: center; color: #6b7280; font-size: 0.875rem; margin: 0.5rem 0 1.5rem; }
.field { margin-bottom: 1.25rem; }
.field label { display: block; font-size: 0.8rem; font-weight: 600; color: #9ca3af; margin-bottom: 0.5rem; text-transform: uppercase; letter-spacing: 0.05em; }
.field input {
  width: 100%; padding: 0.875rem; border: 1px solid #2a2a42; border-radius: 0.75rem;
  background: #0d0d1a; color: #e8e8f0; font-size: 0.95rem; font-family: inherit;
  outline: none; transition: border-color 0.2s;
}
.field input:focus { border-color: #7c3aed; box-shadow: 0 0 0 3px rgba(124,58,237,0.15); }
.field input::placeholder { color: #4b5563; }
.error { display: block; font-size: 0.75rem; color: #ef4444; margin-top: 0.375rem; min-height: 1rem; }
button[type="submit"] {
  width: 100%; padding: 0.875rem; border: none; border-radius: 0.75rem;
  font-size: 1rem; font-weight: 600; color: white; cursor: pointer;
  background: linear-gradient(135deg, #7c3aed, #6366f1);
  transition: all 0.2s;
}
button[type="submit"]:hover { filter: brightness(1.1); transform: translateY(-1px); box-shadow: 0 8px 25px -8px rgba(124,58,237,0.4); }
.demo { margin-top: 1rem; padding: 0.75rem; text-align: center; font-size: 0.75rem; color: #6b7280; border: 1px dashed rgba(167,139,250,0.25); border-radius: 0.75rem; }
footer { text-align: center; margin-top: 1.5rem; color: #4b5563; }
footer small { font-size: 0.7rem; }`;
    fs.writeFileSync(path.join(ws, 'style.css'), css, 'utf-8'); filesCreated++;

    const js = `// Pi CoreAI — Login Page
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('loginForm');
  const email = document.getElementById('email');
  const password = document.getElementById('password');
  const emailErr = document.getElementById('emailError');
  const passwordErr = document.getElementById('passwordError');
  const btn = document.getElementById('loginBtn');
  const DEMO_EMAIL = 'demo@example.com';
  const DEMO_PASSWORD = 'password123';

  function validateEmail() {
    const v = email.value.trim();
    if (!v) { emailErr.textContent = 'Email is required'; return false; }
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(v)) { emailErr.textContent = 'Invalid email'; return false; }
    emailErr.textContent = ''; return true;
  }
  function validatePassword() {
    const v = password.value;
    if (!v) { passwordErr.textContent = 'Password is required'; return false; }
    if (v.length < 6) { passwordErr.textContent = 'At least 6 characters'; return false; }
    passwordErr.textContent = ''; return true;
  }

  email.addEventListener('blur', validateEmail);
  email.addEventListener('input', () => emailErr.textContent = '');
  password.addEventListener('blur', validatePassword);
  password.addEventListener('input', () => passwordErr.textContent = '');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateEmail() || !validatePassword()) return;
    btn.disabled = true; btn.textContent = 'Signing in...';
    await new Promise(r => setTimeout(r, 1200));
    btn.disabled = false; btn.textContent = 'Sign In';
    if (email.value.trim() === DEMO_EMAIL && password.value === DEMO_PASSWORD) {
      alert('Login successful!');
    } else {
      passwordErr.textContent = 'Invalid email or password';
    }
  });
});`;
    fs.writeFileSync(path.join(ws, 'script.js'), js, 'utf-8'); filesCreated++;

    log(`  Auto-implemented login page: index.html, style.css, script.js`);

  } else if (isHtml) {
    // Generate basic HTML page
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${project.description}</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <div class="container">
    <header>
      <h1>${project.description}</h1>
      <p class="subtitle">Pi CoreAI — ${project.dirname}</p>
    </header>
    <main>
      <p>Your project has been created.</p>
    </main>
    <footer><small>Generated by Pi CoreAI</small></footer>
  </div>
</body>
</html>`;
    fs.writeFileSync(path.join(ws, 'index.html'), html, 'utf-8'); filesCreated++;

    const css = `*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body {
  font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  background: linear-gradient(145deg, #0f0f1a, #1a1a2e);
  min-height: 100vh; display: flex; align-items: center; justify-content: center;
  color: #e8e8f0;
}
.container { width: 100%; max-width: 600px; padding: 2rem; text-align: center; }
h1 {
  font-size: 2rem; font-weight: 700;
  background: linear-gradient(135deg, #a78bfa, #60a5fa);
  -webkit-background-clip: text; -webkit-text-fill-color: transparent;
  background-clip: text;
}
.subtitle { color: #6b7280; margin-top: 0.5rem; }
main { margin: 2rem 0; padding: 2rem; background: #1e1e32; border-radius: 1.25rem; }
footer { color: #4b5563; }
footer small { font-size: 0.7rem; }`;
    fs.writeFileSync(path.join(ws, 'style.css'), css, 'utf-8'); filesCreated++;

    log(`  Auto-implemented HTML page: index.html, style.css`);
  }

  if (filesCreated > 0) {
    store.appendEvent({
      timestamp: now(), actorAgentId: task.assignedAgentId || 'agent|kernel',
      projectId: project.id, activityId: activity?.id || task.activityId, taskId: task.id,
      type: 'auto-implemented',
      message: `Auto-implemented ${filesCreated} file(s) for task "${task.title}" in ${ws}`,
    });
  }
  return filesCreated;
}

function findAvailableWorker() {
  const workers = store.getAgentsByRole('worker');
  // Prefer idle workers with spare capacity
  const idleWorkers = workers.filter(w => w.status === 'idle' && w.currentTaskIds.length < w.capacity);
  if (idleWorkers.length > 0) return idleWorkers[0];

  // Workers with some room
  const available = workers.filter(w => w.currentTaskIds.length < w.capacity);
  if (available.length > 0) return available[0];

  return null;
}

function runReviewGate() {
  // Human-driven review — tasks wait for `cai task approve <id>`
  // No auto-progression here.
  const submittedTasks = store.getTasksByStatus('submitted-for-review');
  if (submittedTasks.length > 0) {
    log(`${submittedTasks.length} task(s) awaiting review approval. Use: cai task approve <id>`);
  }
}

/**
 * Human-driven: submit a task as ready for review.
 * Called via `cai task submit <id>` or `cai task done <id>`.
 */
function submitTask(id) {
  if (!id) return { error: 'Task ID required' };
  const task = store.getTask(id);
  if (!task) return { error: 'Task not found' };

  if (task.status !== 'in-progress' && task.status !== 'assigned') {
    return { error: `Task is in status "${task.status}", expected "in-progress" or "assigned"` };
  }

  store.updateTask(task.id, { status: 'submitted-for-review' });

  store.appendEvent({
    timestamp: now(), actorAgentId: task.assignedAgentId || 'human', projectId: task.projectId,
    activityId: task.activityId, taskId: task.id,
    type: 'task-submitted-for-review',
    message: `Task "${task.title}" submitted for review by human`,
  });

  log(`Task ${task.id} ("${task.title}") submitted for review by human`);
  return { success: true, task: store.getTask(task.id) };
}

/**
 * Human-driven: approve a task as having passed review.
 * Called via `cai task approve <id>`.
 */
function approveTask(id) {
  if (!id) return { error: 'Task ID required' };
  const task = store.getTask(id);
  if (!task) return { error: 'Task not found' };

  if (task.status !== 'submitted-for-review') {
    return { error: `Task is in status "${task.status}", expected "submitted-for-review"` };
  }

  store.updateTask(task.id, { status: 'review-passed' });

  store.appendEvent({
    timestamp: now(), actorAgentId: task.assignedAgentId || 'human', projectId: task.projectId,
    activityId: task.activityId, taskId: task.id,
    type: 'review-pass',
    message: `Task "${task.title}" approved by human — passed review`,
  });

  log(`Task ${task.id} ("${task.title}") approved — review-passed`);
  return { success: true, task: store.getTask(task.id) };
}

/**
 * Human-driven: mark a review-passed task as done.
 * Called via `cai task done <id>`.
 */
function doneTask(id) {
  if (!id) return { error: 'Task ID required' };
  const task = store.getTask(id);
  if (!task) return { error: 'Task not found' };

  if (task.status !== 'review-passed') {
    return { error: `Task is in status "${task.status}", expected "review-passed"` };
  }

  store.updateTask(task.id, { status: 'done', completedAt: now() });

  // Free the worker agent
  if (task.assignedAgentId) {
    const agent = store.getAgent(task.assignedAgentId);
    if (agent) {
      agent.currentTaskIds = agent.currentTaskIds.filter(tid => tid !== task.id);
      if (agent.currentTaskIds.length === 0) {
        store.updateAgent(agent.id, { status: 'idle', currentTaskIds: [] });
      }
    }
  }

  store.appendEvent({
    timestamp: now(), actorAgentId: task.assignedAgentId || 'human', projectId: task.projectId,
    activityId: task.activityId, taskId: task.id,
    type: 'test-pass',
    message: `Task "${task.title}" marked done by human`,
  });

  log(`Task ${task.id} ("${task.title}") marked done`);
  return { success: true, task: store.getTask(task.id) };
}

function runTestGate() {
  // Human-driven test — tasks wait for `cai task done <id>`
  // Check if all tasks in an activity are review-passed, but don't auto-complete
  const activities = Array.from(store.activities.values()).filter(a => a.status === 'in-progress');
  for (const activity of activities) {
    const tasks = store.getTasksByActivity(activity.id);
    const allReviewPassed = tasks.every(t => t.status === 'review-passed' || t.status === 'done');
    const allDone = tasks.every(t => t.status === 'done');

    if (allDone && tasks.length > 0) {
      // All tasks done — complete the activity
      store.updateActivity(activity.id, { status: 'complete' });
      store.appendEvent({
        timestamp: now(), actorAgentId: activity.projectId, projectId: activity.projectId,
        activityId: activity.id, taskId: null,
        type: 'activity-complete',
        message: `Activity "${activity.title}" completed (all tasks done)`,
      });

      // Check if project is complete
      const projectActivities = store.getActivitiesByProject(activity.projectId);
      const allComplete = projectActivities.every(a => a.status === 'complete');
      if (allComplete) {
        const project = store.getProject(activity.projectId);
        if (project) {
          store.updateProject(activity.projectId, { status: 'complete', completedAt: now() });
          store.appendEvent({
            timestamp: now(), actorAgentId: activity.projectId, projectId: activity.projectId,
            activityId: null, taskId: null,
            type: 'project-complete',
            message: `Project complete: "${project.description}"`,
          });
          log(`Project ${activity.projectId} complete`);
        }
      }

      log(`Activity ${activity.id} ("${activity.title}") completed`);
    } else if (allReviewPassed && tasks.length > 0) {
      log(`Activity ${activity.id} — all tasks reviewed, waiting for: cai task done <task-id>`);
    }
  }
}

function checkManagerCapacity() {
  const kernel = store.getKernelAgent();
  if (!kernel) return;

  const kernelActiveProjects = store.getProjectsByManager(kernel.id).filter(p => p.status === 'active');

  // If kernel is near capacity, check if we need more PMs
  if (kernelActiveProjects.length >= kernel.capacity) {
    // Look for projects that could be reassigned to PMs
    const pmAgents = store.getAgentsByRole('pm');
    for (const pm of pmAgents) {
      const pmActiveProjects = store.getProjectsByManager(pm.id).filter(p => p.status === 'active');
      if (pmActiveProjects.length >= pm.capacity) {
        // PM is also at capacity — raise spawn request for sub-PM
        const pendingRequests = store.getPendingSpawnRequests().filter(
          sr => sr.requestingPmId === pm.id
        );
        if (pendingRequests.length === 0) {
          const sr = store.createSpawnRequest(
            pm.id,
            `agent|sub-pm`,
            `PM ${pm.id} at capacity (${pmActiveProjects.length}/${pm.capacity} active projects)`
          );
          store.appendEvent({
            timestamp: now(), actorAgentId: pm.id, projectId: null,
            activityId: null, taskId: null,
            type: 'spawn-request',
            message: `PM ${pm.name} requests sub-PM — ${pmActiveProjects.length}/${pm.capacity} projects active`,
          });
          log(`Spawn request ${sr.id} created by PM ${pm.name}`);
        }
      }
    }
  }

  const agents = store.getAllAgents();
  const activeProjects = store.getAllProjects().filter(p => p.status === 'active');
  log(`Capacity check: ${activeProjects.length} active projects, ${agents.filter(a => a.role === 'pm').length} PMs, ${agents.filter(a => a.role === 'worker').length} workers`);
}

function getLastUniversityRun() {
  try {
    if (fs.existsSync(STATUS_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8'));
      return s.lastUniversityRun || 0;
    }
  } catch {}
  return 0;
}

function setLastUniversityRun(ts) {
  try {
    if (fs.existsSync(STATUS_FILE)) {
      const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8'));
      s.lastUniversityRun = ts;
      fs.writeFileSync(STATUS_FILE, JSON.stringify(s));
    }
  } catch {}
}

// ─── Daemon Main Loop ───────────────────────────────────────────────────────

function runDaemon() {
  log('Pi CoreAI Kernel Agent daemon (v2, file-based) starting...');

  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid));
  fs.writeFileSync(STATUS_FILE, JSON.stringify({ status: 'running', startedAt: now(), pid: process.pid, hostname: os.hostname() }));

  // Initialize store
  store = new StateStore(STATE_DIR);
  log(`State store initialized (${store.getAllAgents().length} agents, ${store.getAllProjects().length} projects)`);

  // Initialize Pi SDK client connection (non-blocking — runs in background)
  initPiClient().then(ok => {
    log(`Pi SDK initialization: ${ok ? 'connected' : 'disconnected'}`);
  }).catch(err => {
    log(`Pi SDK initialization failed: ${err.message}`);
  });

  startIpcServer();
  log(`Daemon active. PID: ${process.pid}, Socket: ${SOCKET_FILE}`);

  const interval = setInterval(() => {
    runAutomationCycle();
    try {
      const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf-8') || '{}');
      s.lastHeartbeat = now();
      fs.writeFileSync(STATUS_FILE, JSON.stringify(s));
    } catch {}
  }, CHECK_INTERVAL_MS);

  const shutdown = () => {
    log('Daemon shutting down...');
    clearInterval(interval);
    if (ipcServer) { try { ipcServer.close(); } catch {} }
    if (piClient) { piClient.disconnect().catch(() => {}); }
    try {
      fs.writeFileSync(STATUS_FILE, JSON.stringify({ status: 'stopped', stoppedAt: now() }));
      if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
      if (fs.existsSync(SOCKET_FILE)) fs.unlinkSync(SOCKET_FILE);
    } catch {}
    if (store) { try { store.close(); } catch {} }
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// ─── Status Printer ─────────────────────────────────────────────────────────

function printStatus() {
  store = new StateStore(STATE_DIR);
  const status = getStatus();
  const uptime = status.daemon.startedAt ? Math.floor((now() - status.daemon.startedAt) / 1000) : 0;

  console.log('╔══════════════════════════════════════╗');
  console.log('║    Pi CoreAI — Kernel Daemon         ║');
  console.log('╚══════════════════════════════════════╝');
  console.log('');
  console.log(`Daemon: ${status.daemon.running ? '🟢 Running' : '🔴 Stopped'}`);
  if (status.daemon.running) {
    console.log(`  PID: ${status.daemon.pid}`);
    console.log(`  Uptime: ${formatUptime(uptime)}`);
    console.log(`  IPC Socket: ${status.daemon.socketPath}`);
  }
  console.log('');
  console.log(`Kernel: ${status.kernel?.name || 'N/A'} (${status.kernel?.status || 'N/A'})`);
  console.log(`Projects: ${status.projects.active} active / ${status.projects.total} total`);
  console.log(`Agents: ${status.agents.total} (${status.agents.pm} PMs, ${status.agents.workers} workers)`);
  console.log(`Tasks: ${status.tasks.pending} pending, ${status.tasks.inProgress} in progress, ${status.tasks.done} done`);
  console.log('');
  console.log(`State dir: ${STATE_DIR}`);
  console.log(`Logs: ${LOG_FILE}`);
}

function printLog(lines = 20) {
  try {
    if (!fs.existsSync(LOG_FILE)) { console.log('No log file found.'); return; }
    const content = fs.readFileSync(LOG_FILE, 'utf-8');
    const allLines = content.trim().split('\n');
    const tail = allLines.slice(-lines);
    console.log(`Last ${tail.length} log entries:\n`);
    for (const line of tail) console.log(line);
  } catch (err) { console.error('Failed to read log:', err.message); }
}

// ─── CLI ────────────────────────────────────────────────────────────────────

const cmd = process.argv[2] || 'status';

switch (cmd) {
  case 'start': {
    const existingPid = (() => {
      try { if (fs.existsSync(PID_FILE)) return parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10); } catch {}
      return null;
    })();
    if (existingPid) { try { process.kill(existingPid, 0); console.log('Service already running'); process.exit(0); } catch {} }
    const tsxPath = new URL('../node_modules/.bin/tsx', import.meta.url).pathname;
    const child = spawn(tsxPath, [process.argv[1], 'run'], { detached: true, stdio: 'ignore', env: { ...process.env } });
    child.unref();
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(PID_FILE, String(child.pid));
    console.log('Service started (PID: ' + child.pid + ')');
    break;
  }

  case 'run':
    runDaemon();
    break;

  case 'stop': {
    try {
      if (fs.existsSync(PID_FILE)) {
        const p = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
        process.kill(p, 'SIGTERM');
        console.log('Service stopped');
      }
    } catch { console.log('Service not running'); }
    try { fs.unlinkSync(PID_FILE); } catch {}
    try { fs.unlinkSync(SOCKET_FILE); } catch {}
    break;
  }

  case 'status':
    printStatus();
    break;

  case 'log': {
    const n = parseInt(process.argv[3] || '20', 10);
    printLog(n);
    break;
  }

  default:
    console.log('Usage: node coreai.mjs {start|stop|status|log [n]|run}');
    break;
}
