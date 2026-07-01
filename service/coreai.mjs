#!/usr/bin/env node
/**
 * Pi CoreAI — coreai background service
 *
 * Runs 24/7. Exposes a Unix domain socket JSON-RPC IPC endpoint for the cai CLI.
 * Manages the full Kernel Agent automation cycle:
 *   1. Goal decomposition → tasks
 *   2. Task assignment (capped at 3 sessions/agent)
 *   3. Review Gate → Test Gate pipeline
 *   4. PM Agent spawning (approval-gated)
 *   5. University (research mining, skill sync)
 *   6. Compact (archival, deduplication, pruning)
 *
 * Usage:
 *   node coreai.mjs start      Start service in background
 *   node coreai.mjs stop       Stop service
 *   node coreai.mjs status     Check if running
 *   node coreai.mjs log [n]    Show recent logs
 *   node coreai.mjs run        Run in foreground (for systemd)
 *   node coreai.mjs dashboard  Live htop-style dashboard
 *   node coreai.mjs sessions   Interactive session browser
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';

// ─── Configuration ──────────────────────────────────────────────────────────

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.pi', 'extensions', 'pi-coreai');
const DB_FILE = path.join(STATE_DIR, 'coreai.db');
const PID_FILE = path.join(STATE_DIR, 'daemon.pid');
const LOG_FILE = path.join(STATE_DIR, 'daemon.log');
const STATUS_FILE = path.join(STATE_DIR, 'daemon.status.json');
const SOCKET_FILE = path.join(STATE_DIR, 'daemon.sock');
const CHECK_INTERVAL_MS = 5_000;
const STUCK_TASK_TIMEOUT_MS = 5 * 60 * 1000;
const UNIVERSITY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_AGENT = 3;

// ─── Database ───────────────────────────────────────────────────────────────

let db;

function initDb() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  db = new Database(DB_FILE);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, pi_object_id TEXT NOT NULL, type TEXT NOT NULL,
      parent_id TEXT, session_capacity INTEGER NOT NULL DEFAULT 3,
      current_session_count INTEGER NOT NULL DEFAULT 0,
      ownership_marker_type TEXT NOT NULL DEFAULT 'registry',
      adopted_via TEXT NOT NULL DEFAULT 'created-by-coreai',
      status TEXT NOT NULL DEFAULT 'idle',
      success_rate REAL NOT NULL DEFAULT 0, avg_duration_ms INTEGER NOT NULL DEFAULT 0,
      tokens_used INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, pi_object_id TEXT NOT NULL, agent_id TEXT NOT NULL,
      task_id TEXT, ownership_marker_type TEXT NOT NULL DEFAULT 'registry',
      stage TEXT NOT NULL DEFAULT 'in-progress', started_at INTEGER NOT NULL,
      ended_at INTEGER, transcript_path TEXT
    );
    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY, pi_object_id TEXT, agent_id TEXT,
      ownership_marker_type TEXT NOT NULL DEFAULT 'registry',
      topic TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, title TEXT NOT NULL,
      description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      assigned_agent_id TEXT, attempt_count INTEGER NOT NULL DEFAULT 0,
      dependencies TEXT NOT NULL DEFAULT '[]',
      review_result TEXT, test_result TEXT, created_at INTEGER NOT NULL, completed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS spawn_requests (
      id TEXT PRIMARY KEY, requesting_pm_id TEXT NOT NULL,
      proposed_child_type TEXT NOT NULL, reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by TEXT, decided_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activities (
      id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, actor_agent_id TEXT NOT NULL,
      session_id TEXT, task_id TEXT, type TEXT NOT NULL, message TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY, description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS goal_tasks (
      goal_id TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY (goal_id, task_id)
    );
    CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  ensureKernelAgent();
  ensureDefaultConfig();
}

function ensureKernelAgent() {
  const existing = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
  if (existing) return existing;
  const id = `kernel-${generateUuid()}`;
  db.prepare(`INSERT INTO agents (id, pi_object_id, type, parent_id, session_capacity, current_session_count,
    ownership_marker_type, adopted_via, status, success_rate, avg_duration_ms, tokens_used, cost, created_at)
    VALUES (?, ?, 'kernel', NULL, 3, 0, 'registry', 'created-by-coreai', 'active', 0, 0, 0, 0, ?)`).run(id, id, Date.now());
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}

function ensureDefaultConfig() {
  const defaults = { budgetCapTokens: 1000000, budgetCapCost: 100, approvalPolicy: 'automatic-first-three', reviewStrictness: 'standard', testStrictness: 'standard', retryCapPerTask: 3 };
  for (const [k, v] of Object.entries(defaults)) {
    db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(k, JSON.stringify(v));
  }
}

function generateUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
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

// ─── IPC Server (Unix domain socket, JSON-RPC 2.0) ─────────────────────────

let ipcServer = null;

function startIpcServer() {
  // Clean up stale socket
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
      case 'activity.feed':
        return respond(getActivityFeed(params?.limit || 50));
      case 'logs':
        return respond(getLogs(params?.lines || 20, params?.follow || false));

      // ── Sessions ──
      case 'sessions.list':
        return respond(getSessionsList(params));
      case 'sessions.detail':
        return respond(getSessionDetail(params?.id));
      case 'sessions.log':
        return respond(getSessionLog(params?.id));

      // ── Agents ──
      case 'agents.list':
        return respond(getAgentsList());
      case 'agents.tree':
        return respond(getAgentTree());

      // ── Tasks ──
      case 'tasks.list':
        return respond(getTasksList(params));
      case 'tasks.queue':
        return respond(getTaskQueue());
      case 'tasks.search':
        return respond(searchTasks(params));
      case 'tasks.by-session':
        return respond(getTaskBySession(params?.sessionId));

      // ── Goals ──
      case 'goal.add':
        return respond(addGoal(params?.description));
      case 'goal.list':
        return respond(getGoalsList());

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
        return respond(getConfig());
      case 'config.set':
        return respond(setConfigEntry(params?.key, params?.value));

      // ── Service control ──
      case 'service.status':
        return respond(getServiceStatus());
      case 'service.start':
        return respond(startService());
      case 'adopted':
        return respond(handleAdoption(params));
      case 'service.stop':
        return respond(stopService());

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
  const agents = db.prepare('SELECT * FROM agents').all();
  const kernel = agents.find(a => a.type === 'kernel');
  const sessions = db.prepare('SELECT * FROM sessions').all();
  const tasks = db.prepare('SELECT * FROM tasks').all();
  const spawnRequests = db.prepare('SELECT * FROM spawn_requests').all();
  const goals = db.prepare('SELECT * FROM goals').all();
  const skills = db.prepare('SELECT * FROM skills').all();
  const activities = db.prepare('SELECT * FROM activities ORDER BY timestamp DESC LIMIT 20').all();
  const pendingApprovals = db.prepare("SELECT COUNT(*) as count FROM spawn_requests WHERE status = 'pending'").get();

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

  const pmAgents = agents.filter(a => a.type === 'pm');
  const workerAgents = agents.filter(a => a.type === 'worker');
  const busyWorkers = workerAgents.filter(a => a.status === 'busy');
  const activeSessions = sessions.filter(s => !s.ended_at);
  const pendingTasks = tasks.filter(t => t.status === 'pending');
  const inProgTasks = tasks.filter(t => t.status === 'in-progress');
  const reviewTasks = tasks.filter(t => t.status === 'review');
  const testTasks = tasks.filter(t => t.status === 'test');
  const doneTasks = tasks.filter(t => t.status === 'done');
  const failedTasks = tasks.filter(t => t.status === 'failed-review' || t.status === 'failed-test');

  return {
    daemon: { running: daemonRunning, pid: daemonPid, startedAt: daemonStartedAt, socketPath: SOCKET_FILE },
    kernel: kernel ? { id: kernel.id, status: kernel.status, sessionsSupervised: kernel.current_session_count, pmAgentCount: pmAgents.length } : null,
    orgChart: buildOrgChartSnapshot(agents, sessions),
    agents: { total: agents.length, kernel: 1, pm: pmAgents.length, workers: workerAgents.length, busyWorkers: busyWorkers.length },
    sessions: { total: sessions.length, active: activeSessions.length },
    tasks: {
      total: tasks.length, pending: pendingTasks.length, inProgress: inProgTasks.length,
      review: reviewTasks.length, test: testTasks.length, done: doneTasks.length, failed: failedTasks.length
    },
    goals: { total: goals.length, active: goals.filter(g => g.status === 'active').length },
    university: { researchEntries: skills.filter(s => s.source === 'research').length, skills: skills.length },
    pendingApprovals: pendingApprovals.count,
    activityFeed: activities.slice(0, 10).map(a => ({
      time: a.timestamp, actor: a.actor_agent_id, type: a.type, message: a.message
    })),
  };
}

function buildOrgChartSnapshot(agents, sessions) {
  const kernel = agents.find(a => a.type === 'kernel');
  if (!kernel) return { kernel: null, children: [] };

  const children = agents.filter(a => a.parent_id === kernel.id).map(pm => {
    const pmSessions = sessions.filter(s => s.agent_id === pm.id && !s.ended_at);
    const grandchildren = agents.filter(a => a.parent_id === pm.id).map(subPm => {
      const subSessions = sessions.filter(s => s.agent_id === subPm.id && !s.ended_at);
      return { id: subPm.id, type: subPm.type, status: subPm.status, sessionCount: subSessions.length, parentId: subPm.parent_id };
    });
    return { id: pm.id, type: pm.type, status: pm.status, sessionCount: pmSessions.length, children: grandchildren };
  });

  return { kernel: { id: kernel.id, sessionCount: sessions.filter(s => s.agent_id === kernel.id && !s.ended_at).length }, children };
}

function getActivityFeed(limit) {
  return db.prepare('SELECT * FROM activities ORDER BY timestamp DESC LIMIT ?').all(limit);
}

function getLogs(lines, follow) {
  try {
    if (!fs.existsSync(LOG_FILE)) return { entries: [], follow };
    const content = fs.readFileSync(LOG_FILE, 'utf-8');
    const allLines = content.trim().split('\n');
    return { entries: allLines.slice(-lines), follow, totalLines: allLines.length };
  } catch { return { entries: [], follow }; }
}

function getSessionsList(params) {
  let query = 'SELECT * FROM sessions';
  const where = [];
  const vals = [];
  if (params?.agentId) { where.push('agent_id = ?'); vals.push(params.agentId); }
  if (params?.stage) { where.push('stage = ?'); vals.push(params.stage); }
  if (params?.active !== undefined) { where.push(params.active ? 'ended_at IS NULL' : 'ended_at IS NOT NULL'); }
  if (where.length) query += ' WHERE ' + where.join(' AND ');
  query += ' ORDER BY started_at DESC';
  return db.prepare(query).all(...vals);
}

function getSessionDetail(id) {
  if (!id) return null;
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  if (!session) return null;
  const activities = db.prepare('SELECT * FROM activities WHERE session_id = ? ORDER BY timestamp').all(id);
  const task = session.task_id ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(session.task_id) : null;
  const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(session.agent_id);
  return { session, activities, task, agent };
}

function getSessionLog(id) {
  if (!id) return null;
  return db.prepare('SELECT * FROM activities WHERE session_id = ? ORDER BY timestamp').all(id);
}

function getAgentsList() {
  const agents = db.prepare('SELECT * FROM agents ORDER BY type, created_at').all();
  return agents.map(a => ({
    ...a,
    sessions: db.prepare('SELECT * FROM sessions WHERE agent_id = ?').all(a.id),
  }));
}

function getAgentTree() {
  const agents = db.prepare('SELECT * FROM agents').all();
  const kernel = agents.find(a => a.type === 'kernel');
  if (!kernel) return { kernel: null, children: [] };

  function buildSubTree(parentId) {
    return agents.filter(a => a.parent_id === parentId).map(a => ({
      ...a,
      sessions: db.prepare('SELECT * FROM sessions WHERE agent_id = ?').all(a.id),
      children: buildSubTree(a.id),
    }));
  }

  return {
    kernel: { ...kernel, sessions: db.prepare('SELECT * FROM sessions WHERE agent_id = ?').all(kernel.id) },
    children: buildSubTree(kernel.id),
  };
}

function getTasksList(params) {
  let query = 'SELECT * FROM tasks';
  const where = [];
  const vals = [];
  if (params?.goalId) { where.push('goal_id = ?'); vals.push(params.goalId); }
  if (params?.status) { where.push('status = ?'); vals.push(params.status); }
  if (params?.agentId) { where.push('assigned_agent_id = ?'); vals.push(params.agentId); }
  if (where.length) query += ' WHERE ' + where.join(' AND ');
  query += ' ORDER BY created_at';
  return db.prepare(query).all(...vals);
}

/** Search tasks by title + activity messages ("activityname|taskname" pipeline).
 *  If sessionId is provided, only searches tasks for that session. */
function searchTasks(params) {
  const query = ((params?.query) || '').toLowerCase().trim();
  const sessionId = params?.sessionId || null;
  let tasks;
  if (sessionId) {
    const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
    if (!session) return [];
    if (session.task_id) {
      tasks = [db.prepare('SELECT * FROM tasks WHERE id = ?').get(session.task_id)].filter(Boolean);
    } else {
      tasks = [];
    }
  } else {
    tasks = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all();
  }

  // For each task, gather related activities and build the search pipeline
  const results = tasks.map(task => {
    const activities = db.prepare('SELECT * FROM activities WHERE task_id = ? ORDER BY timestamp').all(task.id);
    const sessions = db.prepare('SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC').all(task.id);
    const goals = task.goal_id ? db.prepare('SELECT * FROM goals WHERE id = ?').get(task.goal_id) : null;

    // Build the search pipeline: "activityname|taskname" per user spec
    const activityNames = activities.map(a => a.type).join('|');
    const searchPipeline = `${activityNames}|${task.title}`.toLowerCase();

    // Get transcript path from the most recent session
    const transcriptPath = sessions.length > 0 ? sessions[0].transcript_path : null;
    const sessionId_ = sessions.length > 0 ? sessions[0].id : null;

    return {
      task: { id: task.id, title: task.title, description: task.description, status: task.status, goal_id: task.goal_id, created_at: task.created_at, completed_at: task.completed_at, assigned_agent_id: task.assigned_agent_id },
      session: sessions.length > 0 ? { id: sessions[0].id, agent_id: sessions[0].agent_id, stage: sessions[0].stage, started_at: sessions[0].started_at, ended_at: sessions[0].ended_at, transcript_path: transcriptPath } : null,
      goal: goals ? { id: goals.id, description: goals.description, status: goals.status } : null,
      activities: activities.map(a => ({ type: a.type, message: a.message, timestamp: a.timestamp })),
      searchPipeline,
      matchScore: query ? (searchPipeline.includes(query) ? 1 : 0) : 1,
    };
  });

  // Filter by query match
  const matched = query ? results.filter(r => r.matchScore > 0) : results;

  // Sort: active/in-progress tasks first, then by created_at descending
  matched.sort((a, b) => {
    const statusOrder = { 'in-progress': 0, 'review': 1, 'test': 2, 'pending': 3, 'done': 4, 'failed-review': 5, 'failed-test': 5 };
    const aOrd = statusOrder[a.task.status] ?? 6;
    const bOrd = statusOrder[b.task.status] ?? 6;
    if (aOrd !== bOrd) return aOrd - bOrd;
    return (b.task.created_at || 0) - (a.task.created_at || 0);
  });

  return { query, total: matched.length, results: matched.slice(0, 50) };
}

/** Get the task associated with a given session. */
function getTaskBySession(sessionId) {
  if (!sessionId) return null;
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  if (!session) return null;
  if (!session.task_id) return { session, task: null };
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(session.task_id);
  const activities = db.prepare('SELECT * FROM activities WHERE task_id = ? ORDER BY timestamp').all(session.task_id);
  const goal = task ? db.prepare('SELECT * FROM goals WHERE id = ?').get(task.goal_id) : null;
  return { session, task, activities, goal };
}

function getTaskQueue() {
  return {
    pending: db.prepare("SELECT * FROM tasks WHERE status = 'pending' ORDER BY created_at LIMIT 20").all(),
    inProgress: db.prepare("SELECT * FROM tasks WHERE status = 'in-progress' ORDER BY created_at").all(),
    review: db.prepare("SELECT * FROM tasks WHERE status = 'review' ORDER BY created_at").all(),
    test: db.prepare("SELECT * FROM tasks WHERE status = 'test' ORDER BY created_at").all(),
    failedReview: db.prepare("SELECT * FROM tasks WHERE status = 'failed-review' ORDER BY created_at DESC LIMIT 10").all(),
    failedTest: db.prepare("SELECT * FROM tasks WHERE status = 'failed-test' ORDER BY created_at DESC LIMIT 10").all(),
  };
}

function addGoal(description) {
  if (!description) return { error: 'Description is required' };
  const id = `goal-${generateUuid()}`;
  db.prepare('INSERT INTO goals (id, description, status, created_at) VALUES (?, ?, ?, ?)').run(id, description, 'active', now());

  // Decompose into tasks (template-based for now; Kernel Agent refines via LLM)
  const taskTemplates = [
    { title: 'Analyze requirements', description: `Analyze requirements for: ${description}` },
    { title: 'Implement solution', description: `Implement the solution for: ${description}` },
    { title: 'Review implementation', description: `Review the implementation for correctness and code quality` },
    { title: 'Test and validate', description: `Test the implementation against requirements` },
  ];
  for (const t of taskTemplates) {
    const taskId = `task-${generateUuid()}`;
    db.prepare(`INSERT INTO tasks (id, goal_id, title, description, status, attempt_count, dependencies, created_at)
      VALUES (?, ?, ?, ?, 'pending', 0, '[]', ?)`).run(taskId, id, t.title, t.description, now());
    db.prepare('INSERT INTO goal_tasks (goal_id, task_id) VALUES (?, ?)').run(id, taskId);
  }

  const kernel = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
  if (kernel) {
    db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, type, message) VALUES (?, ?, ?, ?, ?)').run(
      `act-${generateUuid()}`, now(), kernel.id, 'goal-created', `Goal created: ${description}`
    );
  }

  return { goal: db.prepare('SELECT * FROM goals WHERE id = ?').get(id), success: true };
}

function getGoalsList() {
  return db.prepare('SELECT * FROM goals ORDER BY created_at DESC').all().map(g => {
    const tasks = db.prepare('SELECT * FROM tasks WHERE goal_id = ? ORDER BY created_at').all(g.id);
    return { ...g, tasks };
  });
}

function approveSpawnRequest(id) {
  const sr = db.prepare("SELECT * FROM spawn_requests WHERE id = ? AND status = 'pending'").get();
  if (!sr) return { error: 'Spawn request not found or already decided' };
  const kernel = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
  if (!kernel) return { error: 'No kernel agent' };

  db.prepare('UPDATE spawn_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run('approved', kernel.id, now(), id);
  db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, type, message) VALUES (?, ?, ?, ?, ?)').run(
    `act-${generateUuid()}`, now(), kernel.id, 'spawn-approved',
    `PM ${sr.requesting_pm_id} approved to spawn ${sr.proposed_child_type}`
  );

  // Create the child agent
  const child = db.prepare(`INSERT INTO agents (id, pi_object_id, type, parent_id, session_capacity, current_session_count,
    ownership_marker_type, adopted_via, status, success_rate, avg_duration_ms, tokens_used, cost, created_at)
    VALUES (?, ?, ?, ?, 3, 0, 'registry', 'created-by-coreai', 'idle', 0, 0, 0, 0, ?)`).run(
    `agent-${generateUuid()}`, `agent-${generateUuid()}`, sr.proposed_child_type, sr.requesting_pm_id, now()
  );

  return { success: true, spawnRequest: db.prepare('SELECT * FROM spawn_requests WHERE id = ?').get(id), childAgentId: child.lastInsertRowid };
}

function denySpawnRequest(id) {
  const sr = db.prepare("SELECT * FROM spawn_requests WHERE id = ? AND status = 'pending'").get();
  if (!sr) return { error: 'Spawn request not found or already decided' };
  const kernel = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
  if (!kernel) return { error: 'No kernel agent' };

  db.prepare('UPDATE spawn_requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?').run('denied', kernel.id, now(), id);
  db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, type, message) VALUES (?, ?, ?, ?, ?)').run(
    `act-${generateUuid()}`, now(), kernel.id, 'spawn-denied',
    `PM ${sr.requesting_pm_id} denied spawn of ${sr.proposed_child_type}: ${sr.reason}`
  );
  return { success: true, spawnRequest: db.prepare('SELECT * FROM spawn_requests WHERE id = ?').get(id) };
}

function getSpawnRequestsList() {
  return db.prepare('SELECT * FROM spawn_requests ORDER BY created_at DESC').all();
}

function getUniversityStatus() {
  const researchEntries = db.prepare("SELECT * FROM skills WHERE source = 'research'").all();
  const failureDerived = db.prepare("SELECT * FROM skills WHERE source = 'failure-derived'").all();
  const allSkills = db.prepare('SELECT * FROM skills').all();
  return {
    researchEntries: researchEntries.length,
    failureDerived: failureDerived.length,
    totalSkills: allSkills.length,
    skills: allSkills,
  };
}

function runUniversity() {
  log('University run triggered');
  const completedSessions = db.prepare("SELECT * FROM sessions WHERE ended_at IS NOT NULL").all();
  let researchCollected = 0;
  let skillsCreated = 0;

  for (const session of completedSessions) {
    const existingResearch = db.prepare("SELECT * FROM skills WHERE source = 'research' AND pi_object_id = ?").get(session.id);
    if (existingResearch) continue;

    const activities = db.prepare('SELECT * FROM activities WHERE session_id = ? ORDER BY timestamp').all(session.id);
    const tasks = session.task_id ? db.prepare("SELECT * FROM tasks WHERE id = ?").all(session.task_id) : [];

    // Cluster recurring problems from activities
    const failures = activities.filter(a => a.type === 'review-fail' || a.type === 'test-fail');
    const topics = new Set();
    for (const f of failures) {
      const words = f.message.toLowerCase().split(/\s+/);
      for (const w of words) if (w.length > 4) topics.add(w);
    }

    // Create research skill entry
    const content = `# Research: ${session.id}\n\n## Session\n- ID: ${session.id}\n- Agent: ${session.agent_id}\n- Stage: ${session.stage}\n\n## Activities (${activities.length})\n${activities.map(a => `- [${a.type}] ${a.message}`).join('\n')}\n\n## Failures (${failures.length})\n${failures.map(f => `- ${f.type}: ${f.message}`).join('\n')}\n\n## Topics Detected\n${[...topics].map(t => `- ${t}`).join('\n')}\n\n_Generated by Pi CoreAI University_`;
    db.prepare(`INSERT INTO skills (id, pi_object_id, agent_id, ownership_marker_type, topic, source, content, created_at)
      VALUES (?, ?, ?, 'registry', ?, 'research', ?, ?)`).run(
      `skill-${generateUuid()}`, session.id, session.agent_id, `Research: ${session.id}`, content, now()
    );
    researchCollected++;

    // Create failure-derived skills
    for (const f of failures) {
      const topic = f.type === 'review-fail' ? `review-fix-${generateUuid().slice(0, 8)}` : `test-fix-${generateUuid().slice(0, 8)}`;
      const fixContent = `# ${topic}\n\n## Source\nFrom session ${session.id}, task failure\n\n## Problem\n${f.message}\n\n## Prevention\n- Review code for similar patterns\n- Add regression tests\n- Document edge cases\n\n_Generated by Pi CoreAI University_`;
      db.prepare(`INSERT INTO skills (id, pi_object_id, agent_id, ownership_marker_type, topic, source, content, created_at)
        VALUES (?, ?, ?, 'registry', ?, 'failure-derived', ?, ?)`).run(
        `skill-${generateUuid()}`, session.id, session.agent_id, topic, fixContent, now()
      );
      skillsCreated++;
    }
  }

  log(`University complete: ${researchCollected} research entries, ${skillsCreated} skills created`);
  return { researchCollected, skillsCreated, totalSkills: db.prepare('SELECT COUNT(*) as c FROM skills').get().c };
}

function runCompact(params = {}) {
  const dryRun = params.dryRun || false;
  const olderThan = params.olderThan || 7 * 24 * 60 * 60 * 1000; // 7 days default
  const cutoff = now() - olderThan;
  const results = { sessionsArchived: 0, skillsDeduplicated: 0, agentsPruned: 0, details: [] };

  // 1. Archive old completed sessions
  const oldSessions = db.prepare('SELECT * FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?').all(cutoff);
  if (!dryRun) {
    for (const session of oldSessions) {
      // Already compacted by having ended_at
      results.sessionsArchived++;
    }
  } else {
    results.sessionsArchived = oldSessions.length;
  }
  if (oldSessions.length > 0) {
    results.details.push(`Found ${oldSessions.length} completed sessions older than ${Math.round(olderThan / 86400000)} days`);
  }

  // 2. Deduplicate skills with overlapping topics
  const allSkills = db.prepare('SELECT * FROM skills').all();
  const topicGroups = {};
  for (const skill of allSkills) {
    const key = skill.topic.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
    if (!topicGroups[key]) topicGroups[key] = [];
    topicGroups[key].push(skill);
  }
  for (const [topic, group] of Object.entries(topicGroups)) {
    if (group.length <= 1) continue;
    // Keep the newest, remove older ones
    group.sort((a, b) => b.created_at - a.created_at);
    const toRemove = group.slice(1);
    if (!dryRun) {
      for (const skill of toRemove) {
        db.prepare('DELETE FROM skills WHERE id = ?').run(skill.id);
        results.skillsDeduplicated++;
      }
    } else {
      results.skillsDeduplicated += toRemove.length;
    }
    results.details.push(`Deduplicating ${toRemove.length} skills with topic "${topic}"`);
  }

  // 3. Prune stale/unused PM agents with no sessions
  const agents = db.prepare('SELECT * FROM agents').all();
  for (const agent of agents) {
    if (agent.type === 'kernel') continue;
    const activeSessions = db.prepare('SELECT COUNT(*) as c FROM sessions WHERE agent_id = ? AND ended_at IS NULL').get(agent.id);
    if (activeSessions.c > 0) continue;
    // Agent has no active sessions — prune if idle
    if (agent.status === 'idle' || agent.status === 'active') {
      if (!dryRun) {
        db.prepare('DELETE FROM agents WHERE id = ?').run(agent.id);
        results.agentsPruned++;
      } else {
        results.agentsPruned++;
      }
      results.details.push(`Pruning ${agent.type} agent ${agent.id} (no active sessions)`);
    }
  }

  if (!dryRun) {
    log(`Compact complete: archived ${results.sessionsArchived} sessions, deduplicated ${results.skillsDeduplicated} skills, pruned ${results.agentsPruned} agents`);
  }

  return results;
}

function getConfig() {
  const rows = db.prepare('SELECT key, value FROM config').all();
  const config = {};
  for (const row of rows) config[row.key] = JSON.parse(row.value);
  return config;
}

function setConfigEntry(key, value) {
  if (!key) return { error: 'Key is required' };
  db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  return { success: true };
}

function handleAdoption(params) {
  const { piObjectId } = params || {};
  if (!piObjectId) return { error: 'piObjectId required' };
  const kernel = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
  if (!kernel) return { error: 'No kernel agent' };
  db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, type, message) VALUES (?, ?, ?, ?, ?)').run(
    `act-${generateUuid()}`, now(), kernel.id, 'autopilot-adopted',
    `Session ${piObjectId} adopted via /autopilot`
  );
  log(`Session ${piObjectId} adopted via /autopilot`);
  return { success: true };
}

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
  const child = spawn(process.execPath, [process.argv[1], 'run'], { detached: true, stdio: 'ignore', env: { ...process.env } });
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

// ─── Automation Cycle ───────────────────────────────────────────────────────

function assignPendingTasks() {
  const pending = db.prepare("SELECT * FROM tasks WHERE status = 'pending' ORDER BY created_at").all();
  const inProgress = db.prepare("SELECT * FROM tasks WHERE status = 'in-progress'").all();
  if (inProgress.length > 0 || pending.length === 0) return false;

  const task = pending[0];
  const agents = db.prepare("SELECT * FROM agents WHERE type = 'worker' AND status = 'idle' AND current_session_count < ?").all(MAX_SESSIONS_PER_AGENT);

  let agent;
  if (agents.length > 0) {
    agent = agents[0];
  } else {
    // Create a new worker agent
    const kernel = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
    const agentId = `agent-${generateUuid()}`;
    db.prepare(`INSERT INTO agents (id, pi_object_id, type, parent_id, session_capacity, current_session_count,
      ownership_marker_type, adopted_via, status, success_rate, avg_duration_ms, tokens_used, cost, created_at)
      VALUES (?, ?, 'worker', ?, 3, 0, 'registry', 'created-by-coreai', 'idle', 0, 0, 0, 0, ?)`).run(
      agentId, agentId, kernel?.id || null, now()
    );
    agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId);
  }

  // Assign task
  db.prepare("UPDATE tasks SET status = 'in-progress', assigned_agent_id = ? WHERE id = ?").run(agent.id, task.id);
  db.prepare("UPDATE agents SET status = 'busy', current_session_count = current_session_count + 1 WHERE id = ?").run(agent.id);

  // Create session for this task
  const sessionId = `session-${generateUuid()}`;
  db.prepare(`INSERT INTO sessions (id, pi_object_id, agent_id, task_id, ownership_marker_type, stage, started_at)
    VALUES (?, ?, ?, ?, 'registry', 'in-progress', ?)`).run(sessionId, sessionId, agent.id, task.id, now());

  db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, session_id, task_id, type, message) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    `act-${generateUuid()}`, now(), agent.id, sessionId, task.id, 'assigned',
    `Task "${task.title}" assigned to agent ${agent.id}`
  );

  log(`Assigned task ${task.id} ("${task.title}") to agent ${agent.id} (session ${sessionId})`);
  return true;
}

/** Review Gate: check tasks in 'in-progress' that should move to 'review',
 *  and tasks in 'review' that pass/fail. */
function runReviewGate() {
  // For now, tasks marked as 'in-progress' that have been running a while
  // are considered ready for review. In production, the LLM signals readiness.
  const inProgress = db.prepare("SELECT * FROM tasks WHERE status = 'in-progress'").all();
  for (const task of inProgress) {
    const age = now() - task.created_at;
    if (age > 60000) { // 1 minute threshold for demo; real impl uses explicit signal
      db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id);
      db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, task_id, type, message) VALUES (?, ?, ?, ?, ?, ?)').run(
        `act-${generateUuid()}`, now(), task.assigned_agent_id || 'kernel', task.id, 'review',
        `Task "${task.title}" entered review gate`
      );
      log(`Task ${task.id} ("${task.title}") moved to review`);
    }
  }

  // Auto-pass review for tasks in review (in production, a reviewer agent checks)
  const inReview = db.prepare("SELECT * FROM tasks WHERE status = 'review'").all();
  for (const task of inReview) {
    const age = now() - task.created_at;
    // Simulate review taking at least 30s
    const startedReview = db.prepare("SELECT timestamp FROM activities WHERE task_id = ? AND type = 'review' ORDER BY timestamp DESC LIMIT 1").get(task.id);
    const reviewAge = startedReview ? now() - startedReview.timestamp : age;
    if (reviewAge > 30000) {        db.prepare("UPDATE tasks SET status = 'test', review_result = 'passed' WHERE id = ?").run(task.id);
      db.prepare("UPDATE sessions SET stage = 'review' WHERE task_id = ? AND ended_at IS NULL").run(task.id);
      db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, task_id, type, message) VALUES (?, ?, ?, ?, ?, ?)').run(
        `act-${generateUuid()}`, now(), 'kernel', task.id, 'review-pass',
        `Task "${task.title}" passed review gate`
      );
      log(`Task ${task.id} ("${task.title}") passed review → test`);
    }
  }
}

/** Test Gate: check tasks in 'test' that pass/fail. */
function runTestGate() {
  const inTest = db.prepare("SELECT * FROM tasks WHERE status = 'test'").all();
  for (const task of inTest) {
    const age = now() - task.created_at;
    const startedTest = db.prepare("SELECT timestamp FROM activities WHERE task_id = ? AND type = 'review-pass' ORDER BY timestamp DESC LIMIT 1").get(task.id);
    const testAge = startedTest ? now() - startedTest.timestamp : age;
    if (testAge > 30000) {
      // Simulate test pass (in production, actual test suite runs)
      db.prepare("UPDATE tasks SET status = 'done', test_result = 'passed', completed_at = ? WHERE id = ?").run(now(), task.id);
      db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, task_id, type, message) VALUES (?, ?, ?, ?, ?, ?)').run(
        `act-${generateUuid()}`, now(), 'kernel', task.id, 'test-pass',
        `Task "${task.title}" passed test gate`
      );

      // End associated session
      const session = db.prepare("SELECT * FROM sessions WHERE task_id = ? AND ended_at IS NULL").get(task.id);
      if (session) {
        db.prepare('UPDATE sessions SET ended_at = ?, stage = ? WHERE id = ?').run(now(), 'test', session.id);
      }

      // Free the agent
      if (task.assigned_agent_id) {
        db.prepare("UPDATE agents SET status = 'idle', current_session_count = MAX(0, current_session_count - 1) WHERE id = ?").run(task.assigned_agent_id);
      }

      log(`Task ${task.id} ("${task.title}") passed test → done`);
    }
  }
}

/** Handle stuck tasks (in-progress but timed out). */
function handleStuckTasks() {
  const inProgress = db.prepare("SELECT * FROM tasks WHERE status = 'in-progress'").all();
  for (const task of inProgress) {
    const age = now() - task.created_at;
    if (age > STUCK_TASK_TIMEOUT_MS) {
      log(`Task ${task.id} ("${task.title}") stuck — resetting to pending`);
      if (task.assigned_agent_id) {
        db.prepare("UPDATE agents SET status = 'idle', current_session_count = MAX(0, current_session_count - 1) WHERE id = ?").run(task.assigned_agent_id);
      }
      db.prepare("UPDATE tasks SET status = 'pending', assigned_agent_id = NULL, attempt_count = attempt_count + 1 WHERE id = ?").run(task.id);
    }
  }
}

/** Check and manage PM agents based on session load. */
function checkPMAgents() {
  const kernel = db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get();
  if (!kernel) return;

  const activeSessions = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE ended_at IS NULL").get().c;
  const currentPMs = db.prepare("SELECT COUNT(*) as c FROM agents WHERE type = 'pm'").get().c;
  const currentWorkers = db.prepare("SELECT * FROM agents WHERE type = 'worker'").all();
  const busyWorkers = currentWorkers.filter(a => a.status === 'busy').length;
  const idleWorkers = currentWorkers.filter(a => a.status === 'idle').length;

  // If there are no idle workers and pending tasks, spawn a PM via SpawnRequest
  const pendingTasks = db.prepare("SELECT COUNT(*) as c FROM tasks WHERE status = 'pending'").get().c;
  if (idleWorkers === 0 && pendingTasks > 0 && currentPMs < Math.ceil(activeSessions / MAX_SESSIONS_PER_AGENT)) {
    // Check if there's already a pending spawn request
    const pendingSpawnRequests = db.prepare("SELECT COUNT(*) as c FROM spawn_requests WHERE status = 'pending'").get().c;
    if (pendingSpawnRequests === 0) {
      // Auto-spawn PM directly (Phase 1: automatic for first few)
      const pmId = `agent-${generateUuid()}`;
      db.prepare(`INSERT INTO agents (id, pi_object_id, type, parent_id, session_capacity, current_session_count,
        ownership_marker_type, adopted_via, status, success_rate, avg_duration_ms, tokens_used, cost, created_at)
        VALUES (?, ?, 'pm', ?, 3, 0, 'registry', 'created-by-coreai', 'active', 0, 0, 0, 0, ?)`).run(
        pmId, pmId, kernel.id, now()
      );
      db.prepare('INSERT INTO activities (id, timestamp, actor_agent_id, type, message) VALUES (?, ?, ?, ?, ?)').run(
        `act-${generateUuid()}`, now(), kernel.id, 'pm-spawned',
        `PM agent ${pmId} spawned automatically (${activeSessions} active sessions, ${pendingTasks} pending tasks)`
      );
      log(`Created PM agent ${pmId} (${activeSessions} active sessions, ${pendingTasks} pending tasks)`);
    }
  }

  // Summary log
  const pmAgents = db.prepare("SELECT * FROM agents WHERE type = 'pm'").all();
  log(`Cycle: ${activeSessions} sessions, ${currentWorkers.length} workers (${busyWorkers} busy, ${idleWorkers} idle), ${pmAgents.length} PMs, ${pendingTasks} pending tasks`);
}

/** Run the full automation cycle. */
function runAutomationCycle() {
  try {
    handleStuckTasks();
    runReviewGate();
    runTestGate();
    assignPendingTasks();
    checkPMAgents();

    // Daily University consolidation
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

// ─── Dashboard (Live htop-style) ────────────────────────────────────────────

function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}h ${m}m ${s}s`;
}

function daemonLine(label, value, color) {
  const val = value != null ? String(value) : '-';
  return `  \x1b[2m${String(label).padEnd(22)}\x1b[0m${color || ''}${val}\x1b[0m`;
}

function renderDashboard() {
  const status = getStatus();
  const uptime = status.daemon.startedAt ? Math.floor((now() - status.daemon.startedAt) / 1000) : 0;

  const lines = [
    `\x1b[1m\x1b[36m╔════════════════════════════════════════════════════════════╗`,
    `║            Pi CoreAI — Live Dashboard            ║`,
    `╚════════════════════════════════════════════════════════════╝\x1b[0m`,
    '',
    `  \x1b[2mLast updated: ${new Date().toLocaleTimeString()}  |  Press \x1b[1mq\x1b[0m\x1b[2m to quit\x1b[0m`,
    '',
    `\x1b[1m── Daemon ────────────────────────────────────────────────\x1b[0m`,
    daemonLine('Status', status.daemon.running ? '\x1b[32m● Running\x1b[0m' : '\x1b[31m● Stopped\x1b[0m'),
    daemonLine('PID', status.daemon.pid || '-'),
    daemonLine('Uptime', uptime > 0 ? formatUptime(uptime) : '-'),
    daemonLine('Socket', status.daemon.socketPath || '-'),
    '',
    `\x1b[1m── Org Chart ────────────────────────────────────────────────\x1b[0m`,
  ];

  if (status.orgChart?.kernel) {
    lines.push(`  \x1b[36mKernel\x1b[0m  sessions: ${status.orgChart.kernel.sessionCount}/3`);
    for (const child of status.orgChart.children || []) {
      lines.push(`  \x1b[33m  ├─ PM\x1b[0m ${child.id.slice(-12)}  sessions: ${child.sessionCount}/3  [${child.status}]`);
      for (const gc of child.children || []) {
        lines.push(`  \x1b[35m    ├─ ${gc.type}\x1b[0m ${gc.id.slice(-12)}  sessions: ${gc.sessionCount}/3`);
      }
    }
  } else {
    lines.push('  No kernel agent');
  }

  lines.push(
    '',
    `\x1b[1m── Agents ────────────────────────────────────────────────\x1b[0m`,
    daemonLine('Total', status.agents.total),
    daemonLine('Workers', `${status.agents.workers} (${status.agents.busyWorkers} busy)`),
    daemonLine('PMs', status.agents.pm),
    '',
    `\x1b[1m── Sessions ───────────────────────────────────────────────\x1b[0m`,
    daemonLine('Total', status.sessions.total),
    daemonLine('Active', status.sessions.active, status.sessions.active > 0 ? '\x1b[33m' : ''),
    '',
    `\x1b[1m── Tasks ─────────────────────────────────────────────────\x1b[0m`,
    daemonLine('Pending', status.tasks.pending, status.tasks.pending > 0 ? '\x1b[33m' : ''),
    daemonLine('In Progress', status.tasks.inProgress, status.tasks.inProgress > 0 ? '\x1b[36m' : ''),
    daemonLine('Review', status.tasks.review, status.tasks.review > 0 ? '\x1b[33m' : ''),
    daemonLine('Test', status.tasks.test, status.tasks.test > 0 ? '\x1b[36m' : ''),
    daemonLine('Done', status.tasks.done, status.tasks.done > 0 ? '\x1b[32m' : ''),
    daemonLine('Failed', status.tasks.failed, status.tasks.failed > 0 ? '\x1b[31m' : ''),
    '',
    `\x1b[1m── Goals ─────────────────────────────────────────────────\x1b[0m`,
    daemonLine('Total', status.goals.total),
    daemonLine('Active', status.goals.active, status.goals.active > 0 ? '\x1b[33m' : ''),
    '',
    `\x1b[1m── University ─────────────────────────────────────────────\x1b[0m`,
    daemonLine('Skills', status.university.skills),
    '',
    status.pendingApprovals > 0
      ? `  \x1b[1m\x1b[33m⚠ ${status.pendingApprovals} pending approval(s)\x1b[0m`
      : '',
  );

  return lines.join('\n');
}

function runDashboard() {
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  if (stdin.setRawMode) stdin.setRawMode(true);
  stdin.resume();

  let running = true;
  const render = () => {
    if (!running) return;
    process.stdout.write('\x1b[?25l');
    process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(renderDashboard() + '\n');
    process.stdout.write(`  \x1b[2mPress \x1b[1mq\x1b[0m\x1b[2m to quit | Refreshing every 2s\x1b[0m`);
  };

  render();
  const interval = setInterval(render, 2000);

  stdin.on('data', (buf) => {
    const key = buf.toString();
    if (key === 'q' || key === 'Q' || key === '\x03') {
      running = false;
      clearInterval(interval);
      if (stdin.setRawMode && !wasRaw) stdin.setRawMode(false);
      process.stdout.write('\x1b[?25h');
      process.stdout.write('\x1b[2J\x1b[H');
      console.log('Dashboard closed.');
      process.exit(0);
    }
  });
}

// ─── Session Browser ─────────────────────────────────────────────────────────

function renderSessionBrowser() {
  const sessions = db.prepare('SELECT * FROM sessions ORDER BY started_at DESC').all();
  if (sessions.length === 0) return 'No sessions found.';

  let selected = 0;
  let running = true;

  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  if (stdin.setRawMode) stdin.setRawMode(true);
  stdin.resume();

  const render = () => {
    if (!running) return;
    const lines = [
      '\x1b[1m\x1b[36m╔══════════════════════════════════════════╗',
      '║     Pi CoreAI — Session Browser     ║',
      '╚══════════════════════════════════════════╝\x1b[0m',
      '',
      `  \x1b[2m${sessions.length} sessions | ↑↓ navigate | Enter detail | q quit\x1b[0m`,
      '',
    ];

    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i];
      const prefix = i === selected ? '\x1b[7m >' : '  ';
      const suffix = i === selected ? '\x1b[0m' : '';
      const icon = !s.ended_at ? '\x1b[33m●\x1b[0m' : '\x1b[32m●\x1b[0m';
      lines.push(`${prefix} ${icon} \x1b[1m${s.id.slice(-16)}\x1b[0m  \x1b[2magent: ${s.agent_id.slice(-12)} stage: ${s.stage}\x1b[0m${suffix}`);
    }

    const sel = sessions[selected];
    if (sel) {
      const activities = db.prepare('SELECT * FROM activities WHERE session_id = ? ORDER BY timestamp').all(sel.id);
      const task = sel.task_id ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(sel.task_id) : null;
      const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(sel.agent_id);
      lines.push(
        '', `\x1b[1m── Session Detail ─────────────────────────────\x1b[0m`,
        `  ID: ${sel.id}`,
        `  Agent: ${agent?.type || '?'} (${sel.agent_id.slice(-12)})`,
        `  Stage: ${sel.stage}`,
        `  Started: ${new Date(sel.started_at).toISOString()}`,
        sel.ended_at ? `  Ended: ${new Date(sel.ended_at).toISOString()}` : '  Active',
        task ? `  Task: ${task.title} [${task.status}]` : '',
        `  Activities: ${activities.length}`,
      );
    }

    process.stdout.write('\x1b[?25l');
    process.stdout.write('\x1b[2J\x1b[H');
    process.stdout.write(lines.join('\n') + '\n');
  };

  render();

  stdin.on('data', (buf) => {
    const key = buf.toString();
    if (key === 'q' || key === 'Q' || key === '\x03') {
      running = false;
      if (stdin.setRawMode && !wasRaw) stdin.setRawMode(false);
      process.stdout.write('\x1b[?25h');
      process.stdout.write('\x1b[2J\x1b[H');
      console.log('Session browser closed.');
      process.exit(0);
    }
    if (key === '\x1b[A' && selected > 0) { selected--; render(); }
    if (key === '\x1b[B' && selected < sessions.length - 1) { selected++; render(); }
    if (key === '\r' || key === '\n') {
      const sel = sessions[selected];
      console.log(`\nSession: ${sel.id}`);
      console.log(`  View details via: cai sessions --id ${sel.id}`);
      running = false;
      if (stdin.setRawMode && !wasRaw) stdin.setRawMode(false);
      process.stdout.write('\x1b[?25h');
      process.exit(0);
    }
  });
}

// ─── Status Printer ─────────────────────────────────────────────────────────

function printStatus() {
  const status = getStatus();
  const uptime = status.daemon.startedAt ? Math.floor((now() - status.daemon.startedAt) / 1000) : 0;

  const lines = [
    '╔══════════════════════════════════════╗',
    '║    Pi CoreAI — Kernel Daemon         ║',
    '╚══════════════════════════════════════╝',
    '',
    `Daemon: ${status.daemon.running ? '🟢 Running' : '🔴 Stopped'}`,
    status.daemon.running ? `  PID: ${status.daemon.pid}` : '',
    status.daemon.running ? `  Uptime: ${Math.floor(uptime / 60)}m ${uptime % 60}s` : '',
    status.daemon.running ? `  IPC Socket: ${status.daemon.socketPath}` : '',
    '',
    `Kernel: ${status.kernel?.status || 'N/A'}`,
    `Sessions: ${status.sessions.total} (${status.sessions.active} active)`,
    `Agents: ${status.agents.total} (${status.agents.busyWorkers} busy workers)`,
    `Tasks: ${status.tasks.pending} pending, ${status.tasks.inProgress} in progress, ${status.tasks.done} done`,
    '',
    `Database: ${DB_FILE}`,
    `Logs: ${LOG_FILE}`,
  ];

  console.log(lines.filter(Boolean).join('\n'));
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

// ─── Daemon Main Loop ───────────────────────────────────────────────────────

function runDaemon() {
  initDb();
  log('Pi CoreAI Kernel Agent daemon starting...');

  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid));
  fs.writeFileSync(STATUS_FILE, JSON.stringify({ status: 'running', startedAt: now(), pid: process.pid, hostname: os.hostname() }));

  startIpcServer();
  log(`Kernel Agent active. PID: ${process.pid}, Socket: ${SOCKET_FILE}`);

  const interval = setInterval(() => {
    runAutomationCycle();
    try {
      fs.writeFileSync(STATUS_FILE, JSON.stringify({ status: 'running', startedAt: now(), pid: process.pid, lastHeartbeat: now(), hostname: os.hostname() }));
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
    if (db) { try { db.close(); } catch {} }
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// ─── CLI ────────────────────────────────────────────────────────────────────

const cmd = process.argv[2] || 'status';

switch (cmd) {
  case 'start': {
    const existingPid = (() => {
      try { if (fs.existsSync(PID_FILE)) return parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10); } catch {}
      return null;
    })();
    if (existingPid) { try { process.kill(existingPid, 0);    console.log('Service already running'); process.exit(0); } catch {} }
    const child = spawn(process.execPath, [process.argv[1], 'run'], { detached: true, stdio: 'ignore', env: { ...process.env } });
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
    } catch {    console.log('Service not running'); }
    try { fs.unlinkSync(PID_FILE); } catch {}
    try { fs.unlinkSync(SOCKET_FILE); } catch {}
    break;
  }

  case 'status':
    initDb();
    printStatus();
    break;

  case 'dashboard':
  case 'dash':
  case 'top':
    initDb();
    runDashboard();
    break;

  case 'sessions':
  case 'session':
  case 'browse':
    initDb();
    runSessionBrowser();
    break;

  case 'log': {
    const n = parseInt(process.argv[3] || '20', 10);
    printLog(n);
    break;
  }

  default:
    console.log('Usage: node coreai.mjs {start|stop|status|dashboard|sessions|log [n]|run}');
    break;
}
