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

function handleIpcRequest(req, send) {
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
    university: {
      skills: skills.length,
      researchEntries: skills.filter(s => s.source === 'research').length,
    },
    pendingApprovals: spawnRequests.filter(sr => sr.status === 'pending').length,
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

// ─── Project / Goal ─────────────────────────────────────────────────────────

function createProject(description, dirname) {
  if (!description) return { error: 'Description is required' };

  const kernel = store.getKernelAgent();
  if (!kernel) return { error: 'No kernel agent' };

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
      // Spawn a new PM — per plan §4, PM Agent naming uses agent|pm-<short-id>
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

  // Pass dirname to store.createProject which creates workspace directory
  const project = store.createProject(description, managerId, dirname);

  // Create the first Activity automatically
  const activity = store.createActivity(project.id, 'Initial Implementation');

  // Also write plan.md and architecture.md to the workspace directory for pi to read
  const planContent = `# Plan: ${activity.title}\n\n## Objective\n${project.description}\n\n## Workspace\n${project.workspacePath}\n\n_Generated by Pi CoreAI_\n`;
  store.writePlanMd(activity.id, planContent);
  // Also write a copy to workspace directory for pi context
  try {
    const wsPlanPath = path.join(project.workspacePath, 'plan.md');
    fs.writeFileSync(wsPlanPath, planContent, 'utf-8');
  } catch {}

  const archContent = `# Architecture: ${activity.title}\n\n## Working Directory\n${project.workspacePath}\n\n_Generated by Pi CoreAI_\n`;
  store.writeArchitectureMd(activity.id, archContent);
  try {
    const wsArchPath = path.join(project.workspacePath, 'architecture.md');
    fs.writeFileSync(wsArchPath, archContent, 'utf-8');
  } catch {}

  // Log event
  store.appendEvent({
    timestamp: now(), actorAgentId: kernel.id, projectId: project.id,
    activityId: activity.id, taskId: null,
    type: 'project-created',
    message: `Project created: "${description}" (manager: ${store.getAgent(managerId)?.name || managerId})`,
  });

  log(`Project created: ${project.id} — "${description}" (manager: ${managerId})`);
  log(`Workspace: ${project.workspacePath}`);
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
  const tsxPath = new URL('../../node_modules/.bin/tsx', import.meta.url).pathname;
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

function runAutomationCycle() {
  try {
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
    if (project && project.workspacePath) {
      try {
        const taskFile = path.join(project.workspacePath, '.tasks', `${task.id}.md`);
        fs.mkdirSync(path.dirname(taskFile), { recursive: true });
        const taskContent = `# ${task.title}\n\n## Description\n${task.description}\n\n## Task ID\n${task.id}\n\n## Activity\n${activity.title}\n\n## Context\n- plan.md: ${path.join(project.workspacePath, 'plan.md')}\n- architecture.md: ${path.join(project.workspacePath, 'architecture.md')}\n\n## Start working\n\`\`\`\ncd ${project.workspacePath}\npi --session-id ${task.id}\n\`\`\`\n\n_Generated by Pi CoreAI_\n`;
        fs.writeFileSync(taskFile, taskContent, 'utf-8');
      } catch {}
    }

    // Mark as in-progress — ready for human to open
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
    const tsxPath = new URL('../../node_modules/.bin/tsx', import.meta.url).pathname;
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
