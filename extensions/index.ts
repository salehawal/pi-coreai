/**
 * Pi CoreAI — Pi extension entry point (v2, file-based).
 *
 * Ships as a standard Pi extension. Provides:
 * - /autopilot command — adopt current Pi session under CoreAI management
 * - /goto command — search/view current session's task info
 * - /cai command — quick daemon status check
 *
 * The heavy lifting (task lifecycle, hierarchy, Review/Test gates) runs
 * in the coreai daemon. This extension is a thin shim for in-session interaction.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { registerCommands } from './commands.js';

const STATE_DIR = path.join(os.homedir(), '.pi', 'extensions', 'pi-coreai');

/** Run cai init equivalent if the data directory doesn't exist yet. */
function ensureInitialized(): void {
  if (fs.existsSync(STATE_DIR)) return;
  console.log('[coreai] First run — initializing data directory...');
  const dirs = ['state/projects', 'state/activities', 'state/tasks', 'state/agents',
    'state/spawn_requests', 'state/registry', 'events', 'docs', 'skills'];
  for (const d of dirs) {
    fs.mkdirSync(path.join(STATE_DIR, d), { recursive: true });
  }
}

export default function (pi: ExtensionAPI) {
  let initialized = false;
  let registered = false;

  // Fallback init: if the pi post-install hook didn't run, do it now
  ensureInitialized();

  function registerCommandsInternal(): void {
    if (registered) return;
    registerCommands(pi);
    registered = true;
  }

  pi.on('session_start', async (_event, ctx) => {
    if (!initialized) {
      initialized = true;
      registerCommandsInternal();
    }
  });

  pi.on('agent_end', async (_event, _ctx) => {
    // Daemon handles task pickup. Placeholder for future real-time updates.
  });

  pi.on('resources_discover', async (_event, ctx) => {
    if (!initialized) {
      initialized = true;
      registerCommandsInternal();
    }
  });
}
