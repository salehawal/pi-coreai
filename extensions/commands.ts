/**
 * Pi CoreAI — Pi extension commands (v2).
 *
 * Per the plan (§7), the extension provides:
 *   /autopilot      — Adopt the current Pi session under CoreAI management
 *   /goto [query]   — Show or search the current session's task info
 *   /cai            — Quick daemon status check from within pi
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';

const SOCKET_FILE = `${os.homedir()}/.pi/extensions/pi-coreai/daemon.sock`;

const dim = (s: string) => s;

/** Notify the coreai daemon of an autopilot adoption via IPC. */
function notifyDaemon(piObjectId: string): Promise<void> {
  return new Promise((resolve) => {
    if (!fs.existsSync(SOCKET_FILE)) {
      resolve();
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

/** Search tasks from the daemon. */
async function searchTasks(query: string): Promise<{ query: string; total: number; results: unknown[] } | null> {
  try {
    return await sendExtensionIpcRequest('tasks.search', { query }) as { query: string; total: number; results: unknown[] };
  } catch { return null; }
}

export function registerCommands(pi: ExtensionAPI): void {
  // ─── /autopilot — Adopt Current Session ────────────────────────────────
  pi.registerCommand('autopilot', {
    description: '[CoreAI] Adopt the current Pi session under CoreAI management. CoreAI will supervise, assign tasks, and apply review+test gates.',
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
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
          '  cai goal "<text>"        — Create a new Project\n' +
          '  cai projects             — Browse Projects\n' +
          '  cai activities           — View activities & tasks\n' +
          '  cai agents               — Agent hierarchy\n' +
          '  cai university --run     — Run analysis\n' +
          '\n' +
          'Make sure the daemon is running: cai start',
          'info',
        );
      }
    },
  });

  // ─── /goto — Show or search tasks ────────────────────────────────────
  pi.registerCommand('goto', {
    description: '[CoreAI] Show current session task info or search tasks. Usage: /goto [query]',
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const query = args.trim();

      if (!query) {
        // No query: show available tasks
        const result = await searchTasks('');
        if (!result || result.total === 0) {
          ctx.ui.notify(
            '╔══════════════════════════════════════╗\n' +
            '║  CoreAI — No tasks available         ║\n' +
            '╚══════════════════════════════════════╝\n' +
            '\n' +
            'No CoreAI tasks found. Try:\n' +
            '  /autopilot  — Adopt this session\n' +
            '  cai goal "<text>"  — Create a new Project\n' +
            '  cai projects — Browse existing Projects\n',
            'info',
          );
          return;
        }

        let msg = '';
        msg += `╔══════════════════════════════════════╗\n`;
        msg += `║  CoreAI — Recent Tasks               ║\n`;
        msg += `╚══════════════════════════════════════╝\n`;
        msg += `\n`;
        msg += `${result.total} task(s):\n`;
        const limit = Math.min(5, result.results.length);
        for (let i = 0; i < limit; i++) {
          const r = result.results[i] as { task?: { title?: string; status?: string } };
          if (r.task) {
            msg += `  • ${r.task.title} [${r.task.status}]\n`;
          }
        }
        if (result.total > limit) msg += `  ${dim('… and ' + (result.total - limit) + ' more')}\n`;
        msg += `\nUse /goto <query> to search specific tasks.`;
        msg += `\nOutside Pi: cai activities`;
        ctx.ui.notify(msg, 'info');
        return;
      }

      // Search tasks
      const searchResult = await searchTasks(query);
      if (!searchResult || !searchResult.results || searchResult.results.length === 0) {
        ctx.ui.notify(`No tasks match "${query}".`, 'info');
        return;
      }

      let msg = '';
      msg += `╔══════════════════════════════════════╗\n`;
      msg += `║  CoreAI — Task Search                ║\n`;
      msg += `╚══════════════════════════════════════╝\n`;
      msg += `\n`;
      msg += `${searchResult.total} result(s) for "${query}":\n`;
      const limit = Math.min(5, searchResult.results.length);
      for (let i = 0; i < limit; i++) {
        const r = searchResult.results[i] as { task?: { title?: string; status?: string }; activity?: { title?: string } };
        if (r.task) {
          msg += `  • ${r.task.title} [${r.task.status}]\n`;
          if (r.activity) msg += `    ↳ Activity: ${r.activity.title}\n`;
        }
      }
      if (searchResult.total > limit) msg += `\n${dim('… and ' + (searchResult.total - limit) + ' more')}`;
      ctx.ui.notify(msg, 'info');
    },
  });

  // ─── /cai — Quick daemon status check ────────────────────────────────
  pi.registerCommand('cai', {
    description: '[CoreAI] Check CoreAI daemon status from within Pi.',
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      if (ctx.hasUI) {
        ctx.ui.notify(
          'CoreAI daemon status:\n' +
          '  Check via terminal: cai status\n' +
          '  Start: cai start\n' +
          '  Stop: cai stop\n' +
          '\n' +
          'Inside Pi, use /autopilot to adopt this session.\n' +
          'Use /goto <query> to search tasks.',
          'info',
        );
      }
    },
  });
}


