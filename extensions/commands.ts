/**
 * Pi CoreAI — Pi extension commands.
 *
 * Per the plan (§7, §11 Phase 0), the primary extension command is /autopilot
 * for session adoption. The full command surface lives in the cai CLI.
 *
 * Commands:
 *   /autopilot      — Adopt the current Pi session under CoreAI management
 *                     (ownership marking, Kernel Agent notification)
 *
 * Ownership marking strategy (§3):
 *   Default: registry-only for all object types.
 *   Future Phase 0 probe: test each type for tag-safe compatibility.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';

// ─── IPC Response Types ─────────────────────────────────────────────────────

interface TaskSearchActivity {
  type: string;
  message: string;
  timestamp: number;
}

interface TaskSearchTask {
  id: string;
  title: string;
  description: string;
  status: string;
  goal_id: string;
  created_at: number;
  completed_at: number | null;
  assigned_agent_id: string | null;
}

interface TaskSearchSession {
  id: string;
  agent_id: string;
  stage: string;
  started_at: number;
  ended_at: number | null;
  transcript_path: string | null;
}

interface TaskSearchGoal {
  id: string;
  description: string;
  status: string;
}

interface TaskSearchResult {
  task: TaskSearchTask;
  session: TaskSearchSession | null;
  goal: TaskSearchGoal | null;
  activities: TaskSearchActivity[];
  searchPipeline: string;
  matchScore: number;
}

interface TaskSearchResponse {
  query: string;
  total: number;
  results: TaskSearchResult[];
}

interface TaskBySessionResponse {
  session: TaskSearchSession;
  task: TaskSearchTask | null;
  activities: TaskSearchActivity[];
  goal: TaskSearchGoal | null;
}

const SOCKET_FILE = `${os.homedir()}/.pi/extensions/pi-coreai/daemon.sock`;

/** Notify the coreai daemon of an autopilot adoption via IPC. */
function notifyDaemon(piObjectId: string): Promise<void> {
  return new Promise((resolve) => {
    if (!fs.existsSync(SOCKET_FILE)) {
      resolve(); // daemon not running, skip
      return;
    }
    const client = net.createConnection(SOCKET_FILE, () => {
      const request = JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'adopted',
        params: { piObjectId, timestamp: Date.now() },
      });
      client.write(request + '\n');
    });
    const timeout = setTimeout(() => { client.destroy(); resolve(); }, 3000);
    client.on('data', () => { clearTimeout(timeout); client.destroy(); resolve(); });
    client.on('error', () => { clearTimeout(timeout); resolve(); });
  });
}

/** Generic IPC request helper for the extension. */
function sendExtensionIpcRequest(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(SOCKET_FILE)) {
      reject(new Error('Daemon not running'));
      return;
    }
    const client = net.createConnection(SOCKET_FILE, () => {
      const request = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
      client.write(request + '\n');
    });
    let buffer = '';
    const timeout = setTimeout(() => { client.destroy(); reject(new Error('IPC timeout')); }, 5000);
    client.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const response = JSON.parse(line);
          clearTimeout(timeout);
          client.destroy();
          if (response.error) reject(new Error(response.error.message));
          else resolve(response.result);
        } catch {}
      }
    });
    client.on('error', (err: Error) => { clearTimeout(timeout); reject(err); });
  });
}

/** Get the task associated with a session from the daemon. */
async function notifyDaemonForTask(sessionId: string): Promise<TaskBySessionResponse | null> {
  try {
    return await sendExtensionIpcRequest('tasks.by-session', { sessionId });
  } catch { return null; }
}

/** Search tasks for a session from the daemon. */
async function notifyDaemonForTaskSearch(sessionId: string, query: string): Promise<TaskSearchResponse | null> {
  try {
    return await sendExtensionIpcRequest('tasks.search', { sessionId, query });
  } catch { return null; }
}

export function registerCommands(pi: ExtensionAPI): void {
  // ─── /autopilot — Adopt Current Session ────────────────────────────────
  pi.registerCommand('autopilot', {
    description: '[CoreAI] Adopt the current Pi session under CoreAI management. CoreAI will supervise, assign tasks, and apply review+test gates.',
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      // Notify daemon of the adopted session
      await notifyDaemon(ctx.sessionId || 'unknown');

      if (ctx.hasUI) {
        ctx.ui.notify(
          '╔══════════════════════════════════════╗\n' +
          '║   Pi CoreAI — Autopilot Engaged      ║\n' +
          '╚══════════════════════════════════════╝\n' +
          '\n' +
          'This session is now under CoreAI management.\n' +
          '\n' +
          'The coreai daemon will:\n' +
          '  • Supervise this session\n' +
          '  • Assign tasks via its agent hierarchy\n' +
          '  • Apply review and test gates on completion\n' +
          '\n' +
          'Use the cai CLI (outside Pi) to:\n' +
          '  cai status              — Live dashboard\n' +
          '  cai goal add "..."      — Create a new goal\n' +
          '  cai goal list           — List goals\n' +
          '  cai sessions            — Browse sessions\n' +
          '  cai university          — View research & skills\n' +
          '  cai compact             — Archive & prune\n' +
          '  cai agents              — Agent hierarchy\n' +
          '\n' +
          'Make sure the daemon is running: systemctl --user status coreai',
          'info',
        );
      }
    },
  });

  // ─── /goto — Scroll or search tasks ─────────────────────────────────
  pi.registerCommand('goto', {
    description: '[CoreAI] Scroll to current session task, or search current session tasks. Usage: /goto [query]',
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const query = args.trim();

      if (!query) {
        // No query: get the current session's task
        const result = await notifyDaemonForTask(ctx.sessionId || '');
        if (!result || !result.task) {
          ctx.ui.notify(
            '╔══════════════════════════════════════╗\n' +
            '║  CoreAI — No task for this session   ║\n' +
            '╚══════════════════════════════════════╝\n' +
            '\n' +
            'This session is not linked to any CoreAI task.\n' +
            'Use /autopilot to adopt it, or check task assignments:\n' +
            '  cai sessions --id ' + (ctx.sessionId || '') + '\n',
            'info',
          );
          return;
        }

        const task = result.task;
        const session = result.session;
        const goal = result.goal;
        let msg = '';
        msg += `╔══════════════════════════════════════╗\n`;
        msg += `║  CoreAI — Task for this session      ║\n`;
        msg += `╚══════════════════════════════════════╝\n`;
        msg += `\n`;
        msg += `Task: ${task.title}\n`;
        msg += `  Status: ${task.status}\n`;
        msg += `  ID: ${task.id}\n`;
        if (goal) msg += `  Goal: ${goal.description}\n`;
        if (session) {
          const dur = session.started_at
            ? Math.floor(((session.ended_at || Date.now()) - session.started_at) / 1000)
            : 0;
          msg += `  Session: ${session.id.slice(-16)}\n`;
          msg += `  Stage: ${session.stage}\n`;
          msg += `  Duration: ${dur < 60 ? dur + 's' : Math.floor(dur / 60) + 'm ' + (dur % 60) + 's'}\n`;
          if (session.transcript_path) {
            msg += `  Transcript: ${session.transcript_path}\n`;
          }
        }
        if (result.activities?.length > 0) {
          msg += `\nRecent activities:\n`;
          for (const a of result.activities.slice(-3)) {
            msg += `  [${a.type}] ${a.message.slice(0, 80)}\n`;
          }
        }
        ctx.ui.notify(msg, 'info');
        return;
      }

      // Has query: search current session's tasks only
      const searchResult = await notifyDaemonForTaskSearch(ctx.sessionId || '', query);
      if (!searchResult || !searchResult.results || searchResult.results.length === 0) {
        ctx.ui.notify(
          `No tasks match "${query}" in the current session.`,
          'info',
        );
        return;
      }

      let msg = '';
      msg += `╔══════════════════════════════════════╗\n`;
      msg += `║  CoreAI — Task Search for this session║\n`;
      msg += `╚══════════════════════════════════════╝\n`;
      msg += `\n`;
      msg += `${searchResult.total} result(s) for "${query}":\n`;
      for (const r of searchResult.results) {
        const t = r.task;
        msg += `  • ${t.title} [${t.status}]\n`;
        if (r.activities?.length > 0) {
          const lastAct = r.activities[r.activities.length - 1];
          msg += `    ↳ ${lastAct.type}: ${lastAct.message.slice(0, 60)}\n`;
        }
      }
      ctx.ui.notify(msg, 'info');
    },
  });

  // ─── /cai — Shortcut to check daemon status from within Pi ────────────
  pi.registerCommand('cai', {
    description: '[CoreAI] Check CoreAI daemon status from within Pi. Usage: /cai status',
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (ctx.hasUI) {
        ctx.ui.notify(
          'CoreAI daemon status:\n' +
          '  Check via terminal: systemctl --user status coreai\n' +
          '  Or use: cai status\n' +
          '\n' +
          'Inside Pi, use /autopilot to adopt this session.',
          'info',
        );
      }
    },
  });
}
