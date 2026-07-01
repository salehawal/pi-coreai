# CoreAI — Build Plan

**CLI command:** `cai`
**Background service name:** `coreai`
**Host platform:** `pi.dev` extension (Node.js + TypeScript)

---

## Implementation Status

| Phase | Status | Notes |
|-------|--------|-------|
| Phase 0 — Extension scaffolding | ✅ Done | extension shim, CLI, daemon, IPC, SQLite store |
| Phase 1 — Kernel only | ✅ Done | goal→task→session loop, `cai status`, `cai sessions` |
| Phase 2 — Gates | ⚠️ Partial | Review + Test gate lifecycle implemented, but gated with simulated timers (not real code review / test execution) |
| Phase 3 — PM tier | ✅ Done | spawn-on-capacity-exceeded, tree-aware `status`, `SpawnRequest` + Kernel approval, `cai approve/deny` |
| Phase 4 — Recursive PM growth | ⚠️ Partial | Sub-PM creation works, but auto-spawns directly rather than requiring explicit sub-PM SpawnRequest from parent PM |
| Phase 5 — `/autopilot` adoption | ⚠️ Partial | `/autopilot` command exists, notifies daemon, but no actual session ownership marking in pi's native files |
| Phase 6 — University | ✅ Done | history mining, research entries, failure-derived skills, skill creation |
| Phase 7 — Compact | ✅ Done | session archival, skill dedup, agent pruning |
| Phase 8 — Hardening | ❌ Not started | budget guardrails, notifications, clean uninstall path |

**Extra features built beyond original plan:**
- `cai goto <query>` — full-text task search via `activityname|taskname` pipeline
- `/goto` — Pi extension command to view current session's task or search within session
- htop-style live dashboard with system resource meters (CPU, RAM, Disk, Load)
- Full-width terminal layout with SIGWINCH handling
- Right-aligned system load merged onto daemon status line
- Dashboard panels: System Load, Agent Hierarchy, Tasks (colored proportional bars), Sessions, Activity Feed, Pending Approvals, University
- `--once` mode for static snapshot output
- Alternate buffer TUI mode for live dashboard

---

## 1. Vision

CoreAI is a **pi.dev extension** that turns `pi` into an autonomous, supervised agentic coding workforce, operated from the terminal. A human defines goals; a **Kernel Agent** breaks them into tasks, assigns them to `pi` agents/sessions (spawning a management hierarchy when load grows), supervises execution, and only marks work done after it passes a **code review gate** and a **functional test gate**. Everything is observable and steerable via the `cai` CLI, and the `coreai` service keeps working in the background even when no terminal is attached.

CoreAI is strictly **additive** to `pi`: it never replaces or forks pi's core behavior. It uses pi's own native agents, skills, and sessions wherever possible, and only extends pi with new concepts (Tasks, Activities, the agent hierarchy) where pi has no equivalent.

---

## 2. Installation Model

Installing the CoreAI pi extension does three things atomically:

1. Registers itself inside `pi`'s standard extension system (pure extend, never replace — no core `pi` files are modified).
2. Installs the `cai` CLI globally, callable from any terminal — not only from within an active `pi` session.
3. Installs and registers the `coreai` background service (systemd unit on Linux / launchd plist on macOS), which runs continuously.

`cai` (CLI) and `coreai` (service) are two entry points into the **same underlying extension codebase** — `cai` is the terminal-facing client, `coreai` is that same logic running headless/persistently. They communicate over local IPC (Unix domain socket, JSON-RPC-style protocol).

**Current implementation:** The `cai` CLI (`bin/cai`) is a self-contained ESM script (~800 lines) that communicates with `coreai` (`service/coreai.mjs`) via Unix socket IPC. `cai init` creates the state directory and installs the systemd service unit.

### Data & file boundaries
- CoreAI **reads** pi's standard files (existing sessions, agents, skills, project context) for baseline info.
- CoreAI **never mutates** pi's native files except via the sanctioned ownership-marking mechanism below.
- All CoreAI-specific state lives in `~/.pi/extensions/pi-coreai/` — namespaced, additive, fully removable on uninstall.

---

## 3. Ownership Model — Using pi's Native Objects, Not Reimplementing Them

CoreAI does **not** create its own parallel concept of "agent", "skill", or "session" — it uses pi's built-in agents, skills, and sessions directly, and simply **marks** which of these it manages so it only monitors/acts on its own, never touching the user's unrelated pi objects.

### Marking strategy
- **Currently**: defaults to `registry` strategy for all object types (side-registry in SQLite mapping pi object ID → CoreAI metadata).
- **Future**: probe each object type once and build an internal capability table per the original plan.

### Adoption model — opt-in via `/autopilot`
- `/autopilot` command **implemented** in `extensions/commands.ts`
- Notifies daemon via IPC (`adopted` method)
- Shows notification panel in Pi UI
- **Not yet implemented**: actual ownership marking of pi's native session files, Kernel Agent absorption into goal/task flow

---

## 4. Agent Hierarchy — Kernel / PM / Worker Model

```
                ┌───────────────┐
                │  Kernel Agent  │   ← top-level orchestrator, 1 per coreai instance
                └───────┬───────┘
        directly holds up to 3 sessions
        ┌───────────────┼────────────────┐
   [session]        [session]       ┌─────────────┐
                                     │  PM Agent A  │  ← spawned when kernel needs
                                     └──────┬───────┘     more than 3 concurrent sessions
                              holds up to 3 sessions
                    ┌───────────────┼───────────────┐
               [session]        [session]      ┌─────────────┐
                                                │  PM Agent B  │ ← spawned by PM A,
                                                └──────────────┘   requires Kernel approval
```

**Current implementation:**
- Kernel Agent auto-created on first database init
- Workers auto-spawned when pending tasks exist and no idle workers available
- PM agents auto-spawned by `checkPMAgents()` when load exceeds capacity
- `SpawnRequest` system exists in data model but PM spawning currently auto-creates rather than always going through approval flow
- `cai approve <id>` / `cai deny <id>` commands work for existing spawn requests
- Status dashboard shows full org chart tree with Kernel → PM → Worker nesting, session counts, status dots

**Not yet implemented:** True sub-PM recursive spawning where a PM agent initiates the SpawnRequest and Kernel must approve.

---

## 5. Task Lifecycle — Review Gate + Test Gate

Two distinct, required gates before a task is marked done:

- **Review** = static code review — checking the diff for bugs, correctness issues, code smells.
- **Test** = functional verification — actually running the project's test suite.

Lifecycle:
```
pending → assigned → in-progress → review → test → done
                                     │         │
                                     ▼         ▼
                              failed-review  failed-test
                                     │         │
                                     └────┬────┘
                                    re-queue or escalate
```

**Current implementation:**
- Full lifecycle implemented in `runAutomationCycle()` (runs every 5s)
- Tasks transition: pending → in-progress (auto-assigned to worker) → review (after 1min) → test (after 30s of review) → done (after 30s of test)
- Failed tasks can be re-queued via `handleStuckTasks()` (timeout after 5min)
- Review Gate and Test Gate are **simulated with timers** — no actual code review or test execution occurs
- `cai goal add` creates 4 template tasks per goal (analyze, implement, review, test)

---

## 6. Architecture Overview (Current)

```
┌────────────────────────────────────────────────────────────┐
│                     cai (CLI) - bin/cai                     │
│  status | sessions | university | compact | agents | goal   │
│  goto | approve | deny | start | stop | logs | config | init│
│        (thin client — connects via IPC/Unix socket)          │
└────────────────────┬────────────────────────────────────────┘
                     │ Unix domain socket, JSON-RPC 2.0
┌────────────────────▼────────────────────────────────────────┐
│               coreai (service) - service/coreai.mjs          │
│                                                              │
│   ┌──────────────┐    ┌──────────────────────────────┐      │
│   │ Kernel Agent  │    │  PM Agent Pool (dynamic,     │      │
│   │ (scheduler,   │───▶│  spawned on demand,          │      │
│   │  goal owner)  │◀───│  auto-created)               │      │
│   └──────┬───────┘    └──────────────┬───────────────┘      │
│          │                           │                       │
│          ▼                           ▼                       │
│   ┌──────────────────────────────────────────────────────┐  │
│   │  Session Manager (SQLite — sessions with stage,       │  │
│   │  agent_id, task_id, transcript_path)                  │  │
│   └──────────────────────────────────────────────────────┘  │
│   ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│   │ Review Gate  │  │  Test Gate   │  │  University       │  │
│   │ (simulated)  │  │ (simulated)  │  │  (research+mine)  │  │
│   └──────────────┘  └──────────────┘  └──────────────────┘  │
│   ┌──────────────────────────────────────────────────────┐  │
│   │ State Store (SQLite via better-sqlite3)               │  │
│   │  agents, sessions, skills, tasks, spawn_requests,    │  │
│   │  activities, goals, config                            │  │
│   └──────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────┐
│  Pi Extension (extensions/ directory)                       │
│   index.ts — entry point, session/agent event hooks        │
│   commands.ts — /autopilot, /goto, /cai                    │
│   types.ts — full type definitions                         │
│   store.ts — SQLite state store (standalone version)        │
└────────────────────────────────────────────────────────────┘
```

---

## 7. `cai` Command Surface (Current)

### `cai status`
Live htop-style dashboard with full-width terminal layout:
- **Daemon status** + **System Load** on one merged line (CPU/RAM/Disk bars + Load avg, right-aligned)
- **Agent Hierarchy**: full org chart with Kernel → PM → Worker nesting, colored status dots, session counts
- **Tasks**: colored proportional bar (largest-remainder allocation), count breakdown
- **Sessions**: list with agent, stage, duration
- **Activity Feed**: scrolling event tail with color-coded types
- **Pending Approvals**: yellow warning block when spawn requests await Kernel decision
- **University**: skills, research, knowledge base counts
- Keys: `q` quit, `Ctrl+C` exit. SIGWINCH handled for terminal resize.
- Alternate buffer mode for live TUI (entered via `\x1b[?1049h`)
- `--once` / `-1` flag for static snapshot output (also auto-detects non-TTY)

### `cai sessions`
- List sessions with `--id <id>` for detail, `--log <id>` for activity log
- `--agent`, `--stage`, `--active` filters
- Shows session ID, agent, stage, duration

### `cai university`
- Summary (skills count, research entries, failure-derived)
- `--run` flag triggers analysis on completed sessions
- Mines activities, clusters failures, creates research + failure-derived skills

### `cai compact`
- Archive old completed sessions
- Deduplicate overlapping skills
- Prune stale/unused agents with no active sessions
- `--dry-run` to preview, `--older-than <days>` to set cutoff

### `cai agents`
- Tree view of Kernel → PMs → Workers with session counts and status

### `cai goto <query>`
- Full-text search across all tasks by `activityname|taskname` pipeline
- Shows task title, status, goal, session info, transcript path, recent activities
- Results sorted by status priority then recency

### Supporting commands
- `cai goal add "<desc>"` / `cai goal list` — goal management
- `cai approve <id>` / `cai deny <id>` — spawn request decisions
- `cai spawn-requests` — list pending spawn requests
- `cai start` / `cai stop` / `cai restart` — daemon control
- `cai logs [--follow]` — daemon log tail
- `cai config` / `cai config set <k> <v>` — configuration
- `cai init` — initialize CoreAI (data dir, service registration)

### Pi Extension Commands
- `/autopilot` — adopt current session under CoreAI management (notifies daemon)
- `/goto` — without args: show current session's task info; with args: search current session's tasks
- `/cai` — shortcut to check daemon status from within Pi

---

## 8. Background Service Loop (`coreai`)

**Current implementation** runs every 5 seconds (`CHECK_INTERVAL_MS`):

1. `handleStuckTasks()` — resets tasks stuck in-progress for >5min back to pending
2. `runReviewGate()` — moves in-progress tasks to review after 1min, auto-passes review after 30s
3. `runTestGate()` — moves review-passed tasks to test, auto-passes test after 30s, marks done, frees agent/session
4. `assignPendingTasks()` — assigns oldest pending task to an idle worker (creates new worker if none available)
5. `checkPMAgents()` — spawns PM agents when workload exceeds capacity
6. Daily University consolidation (every 24h)

**Existing:** The review and test gates use simulated timers (not real code review or test execution). Real implementation would require LLM integration for review and actual test suite execution for test gate.

---

## 9. Data Model

**Storage:** SQLite via `better-sqlite3`, stored at `~/.pi/extensions/pi-coreai/coreai.db`.

**Tables implemented:**

| Table | Records | Notes |
|-------|---------|-------|
| `agents` | Kernel + workers + PMs | Full schema per §9 |
| `sessions` | Per-task sessions | Linked to agents + tasks |
| `skills` | Research + failure-derived | Written as markdown files too |
| `tasks` | Full lifecycle | All statuses supported |
| `spawn_requests` | Approval-gated | pending/approved/denied |
| `activities` | Event log | All event types |
| `goals` | Active goals | Linked to tasks via goal_tasks |
| `config` | Key-value config | Defaults auto-inserted |

**Not yet implemented from original plan:**
- Ownership marker capability probe (tag-safe vs registry-only runtime detection)
- Budget/cost tracking tied to actual LLM usage
- Real review_result and test_result content (currently null/placeholder)

---

## 10. Tech Stack (Current)

| Component | Choice | Status |
|-----------|--------|--------|
| Runtime | Node.js | ✅ |
| `cai` CLI | Single ESM file (`bin/cai`, ~800 lines) | ✅ |
| `coreai` service | Single ESM file (`service/coreai.mjs`) | ✅ |
| Pi extension | TypeScript (`extensions/`) | ✅ |
| IPC | Unix domain socket, JSON-RPC 2.0 | ✅ |
| Storage | SQLite via `better-sqlite3` | ✅ |
| TUI | Raw ANSI renderer (no ink dependency) | ✅ |
| Service supervision | systemd unit (Linux) | ✅ |

---

## 11. Phased Roadmap — Updated

| Phase | Status | Details |
|-------|--------|---------|
| **Phase 0 — Extension scaffolding** | ✅ | `cai` CLI + `coreai` daemon + IPC + SQLite store + systemd service + pi extension shim (`/autopilot`, `/goto`) |
| **Phase 1 — Kernel only** | ✅ | goal→task→session loop, auto-task-assignment, `cai status` dashboard, `cai sessions` |
| **Phase 2 — Gates** | ⚠️ | Lifecycle implemented, but review+test gates are simulated (timers, not real execution) |
| **Phase 3 — PM tier** | ✅ | Auto-spawn PM, tree-aware `status`, org chart, `SpawnRequest`/`approve`/`deny` |
| **Phase 4 — Recursive PM growth** | ⚠️ | PM creation works but sub-PM SpawnRequest flow not fully recursive |
| **Phase 5 — `/autopilot` adoption** | ⚠️ | Command exists and notifies daemon, but no native session ownership marking |
| **Phase 6 — University** | ✅ | Research mining, failure-derived skills, `--run` trigger, daily auto-run |
| **Phase 7 — Compact** | ✅ | Session archival, skill dedup, agent pruning, `--dry-run` |
| **Phase 8 — Hardening** | ❌ | Budget/depth guardrails, notifications, clean uninstall, `cai config` (skeleton exists) |

---

## 12. Open Questions

- Should Review and Test gates use real LLM-based review and actual test suite execution, or remain simulated?
- When Kernel spawns a PM directly (not via sub-PM SpawnRequest), should it require human confirmation?
- On `cai sessions` → attach: how should resuming a pi session interact with CoreAI automation?
- Is the budget/cost ceiling scoped per goal, per agent, or globally?
- Should the `/autopilot` adoption actually write markers into pi's native files, or is registry-only sufficient?
