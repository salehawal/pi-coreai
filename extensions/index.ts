/**
 * Pi CoreAI — Pi extension entry point.
 *
 * Ships as a standard Pi extension. Provides:
 * - /autopilot command — adopt current Pi session under CoreAI management
 * - Ownership marking hooks (tag or registry)
 * - Minimal event hooks for daemon IPC communication
 *
 * The heavy lifting (task assignment, Review Gate, Test Gate, PM spawning,
 * University, Compact) runs in the coreai service.
 * This extension is a thin shim for in-session interaction.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { StringEnum } from '@earendil-works/pi-ai';
import { registerCommands } from './commands.js';

export default function (pi: ExtensionAPI) {
  // ─── Initialize ─────────────────────────────────────────────────────────
  let initialized = false;
  let registered = false;

  // ─── Commands ───────────────────────────────────────────────────────────
  function registerCommandsInternal(): void {
    if (registered) return;
    registerCommands(pi);
    registered = true;
  }

  // ─── Session Events ────────────────────────────────────────────────────
  pi.on('session_start', async (_event, ctx) => {
    if (!initialized) {
      initialized = true;
      registerCommandsInternal();
    }
  });

  // ─── Agent Events ──────────────────────────────────────────────────────
  pi.on('agent_end', async (_event, _ctx) => {
    // The daemon handles task pickup and assignment.
    // This hook exists for future real-time status updates.
  });

  // ─── Resources ─────────────────────────────────────────────────────────
  pi.on('resources_discover', async (_event, ctx) => {
    if (!initialized) {
      initialized = true;
      registerCommandsInternal();
    }
  });

  // Ownership marker capability probe (Phase 0 per §3 — for future use)
  // Currently defaults to 'registry' strategy for all object types.
  // Future: probe each type once and build internal capability table.
}
