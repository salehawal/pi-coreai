# CoreAI — App Documentation

**CLI command:** `cai`
**Background service name:** `coreai`
**Host platform:** `pi.dev` extension (Node.js + TypeScript)

---

## Revision Note

This document has been updated to reflect the **current implemented state** of the CoreAI app (July 4, 2026). All 8 core requirements, all prior todos, and all planned phases have been implemented and verified working. The document now serves as **living documentation** of what the app does, not a forward-looking build plan.

### Key structural decisions (implemented)

1. **No database.** SQLite/`better-sqlite3` is dropped. State is stored as plain files (JSON per record, NDJSON for the event log, Markdown for narrative artifacts) — see §9.
2. **Installation is pi-driven.** The user runs pi's own extension install flow; the post-install hook runs `cai init` automatically. `cai init` also exists as a manual repair command.
3. **Project → Activity → Task hierarchy** with **research, develop, review, test** lifecycle, mapped onto a **Manager / Worker-Agent** relationship — see §5.

---

## 1. Vision

CoreAI is a **pi.dev extension** that turns `pi` into an autonomous, supervised agentic coding workforce, operated from the terminal. A human defines goals; a **Manager** (the Kernel Agent, or a PM Agent it delegates to) breaks each goal into **Activities**, researches and plans each Activity, assigns the resulting **Tasks** to Worker-Agents, and only marks an Activity complete after every task passes review and the whole Activity passes testing. Everything is observable and steerable via the `cai` CLI, and the `coreai` service keeps working in the background even when no terminal is attached.

CoreAI is strictly **additive** to `pi`: it never replaces or forks pi's core behavior. It uses pi's own native agents, skills, and sessions wherever possible, and only extends pi with new concepts (Goals, Activities, Tasks, Events, the Manager/Worker hierarchy) where pi has no equivalent.

---

## 2. Installation Model ✅ (Implemented)

CoreAI installs as a standard **pi extension**. The flow is:

1. The user installs CoreAI via pi's extension flow (e.g. `pi install <coreai-package>`).
2. The post-install hook (`service/install-daemon.mjs`) runs automatically and:
   - Creates CoreAI's data directory (`~/.pi/extensions/pi-coreai/`, see §9)
   - Installs the `cai` CLI binary globally (added to `PATH`)
   - Registers and starts the `coreai` background service (systemd unit on Linux)
3. `cai init` is available as a manual repair/re-init command.

`cai` (CLI) and `coreai` (service) are two entry points communicating over **local IPC** (Unix domain socket, JSON-RPC-style protocol).

### Data & file boundaries
- CoreAI **reads** pi's standard files for baseline info
- CoreAI **never mutates** pi's native files except via the sanctioned ownership-marking mechanism (§3)
- All CoreAI-specific state lives in `~/.pi/extensions/pi-coreai/` — namespaced, additive, fully removable on uninstall

---

## 3. Ownership Model — Using pi's Native Objects, Not Reimplementing Them

CoreAI does **not** create its own parallel concept of "agent", "skill", or "session" — it uses pi's built-in agents, skills, and sessions directly, and simply **marks** which of these it manages so it only monitors/acts on its own, never touching the user's unrelated pi objects.

### Marking strategy
- **Where safe**: if pi's native file format for a given object type tolerates extra fields without breaking pi's own parsing, CoreAI writes a lightweight tag directly into that file (e.g. a `coreai_id` field or comment marker).
- **Where unsafe**: CoreAI keeps a **side-registry** — now a directory of small JSON files under `state/registry/` (see §9) — mapping pi's native object ID → CoreAI metadata, instead of touching the native file.
- On first run, CoreAI probes each object type once and records which strategy applies, building an internal capability table (e.g. `agents: tag-safe`, `sessions: registry-only`).

### Adoption model — opt-in via `/autopilot`
CoreAI never silently scans and adopts pre-existing pi agents/sessions/skills. Adoption is always **user-initiated**:

1. From inside any standard `pi` session, the user runs `/autopilot`.
2. That session is marked CoreAI-owned (tag-or-registry strategy above).
3. The **Manager** currently responsible for the relevant Goal (or the Kernel Agent, if this is a fresh standalone adoption) is notified of the new session and its existing context.
4. The Manager evaluates it like any other task from that point on — folding it into an existing Activity, creating a new one, or handling it directly — and applies the same review/test flow described in §5 once work is claimed done.

---

## 4. Agent Hierarchy — Kernel / PM / Worker ✅ (Implemented)

### Roles
- **Manager** — either `agent|kernel` or a PM Agent that the Kernel has assigned to manage a specific Project
- **Worker-Agent** — does the actual `develop` work for a Task, under direction of its Project's Manager. Named by profession/specialization (e.g. `agent|gen-xxxx`, `agent|html`)

```
                ┌────────────────┐
                │  agent|kernel   │   ← always exists, top-level Manager (shown red)
                └───────┬────────┘
        directly manages up to 3 active Projects
        ┌───────────────┼────────────────┐
   [Project]        [Project]       ┌──────────────┐
                                     │  PM Agent A   │  ← assigned as Manager for a NEW
                                     └──────┬────────┘     Project, only once Kernel already
                          manages up to 3 active Projects   manages 3 active Projects
                    ┌───────────────┼───────────────┐
               [Project]        [Project]      ┌──────────────┐
                                                │  PM Agent B   │ ← assigned by PM A,
                                                └───────────────┘   requires Kernel approval
```

### Capacity & delegation rule (implemented)
- Manager capacity is measured in **active Projects**. `agent|kernel` can directly manage up to **3 active Projects** at once (configurable via `cai config set pmProjectLimit <N>`).
- **PM assignment happens at Project-creation time** (`cai goal`): if `agent|kernel` already manages its limit, the new Project is assigned to a PM Agent (existing PM with spare capacity, or newly spawned). That PM remains the Manager for the entire Project's lifecycle.
- A PM Agent follows the same rule (configurable `pmProjectLimit`). If a PM Agent needs a **sub-PM**, it requires **explicit Kernel Agent approval** via `SpawnRequest`.
- Worker-Agent concurrency: up to **3 concurrent tasks per Worker-Agent** (hardcoded, not yet configurable).

### Naming and display conventions (implemented)
- **Agent names** follow `agent|<profession>` — e.g. `agent|kernel`, `agent|gen-xxxx`, `agent|pm-xxxx`
- **`cai status` Agent Hierarchy** displays the actual agent name (e.g. `agent|gen-6ef1`), never "Worker"
- **Color coding**: `agent|kernel` in **red**, PM Agents in **blue**, Worker-Agents in **green** — the word "worker" never appears
- **Skill names** follow `skill|<skillname>` convention — e.g. `skill|html`, `skill|php`

---

## 5. Project → Activity → Task Lifecycle ✅ (Implemented)

### What "Project" means
Running `cai goal "<text>"` creates a **Project** (1 Goal = 1 Project). A Project ties together the Manager's oversight session and every Worker-Agent session spawned for its Activities/Tasks.

```
Project (= a Goal, 1:1, owns one Manager for its full lifecycle)
 └─ Activity (group of related tasks, organized by the Kernel Agent)
     └─ Task (one concrete unit of work assigned to a Worker-Agent)
```

### ID naming conventions (implemented)
- **Projects**: `PR-<2word summary>-YYYYMMDDHHMM` (e.g. `PR-CreateA-202607040024`)
- **Activities**: `ACT-<2word summary>-YYYYMMDDHHMM` (e.g. `ACT-InitialImplementation-202607040024`)
- **Tasks**: `TA-<2word summary>-YYYYMMDDHHMM` (e.g. `TA-ImplementInitial-202607040024`)

### Step 1 — `research` (performed by the Manager)
1. Produces **`plan.md`** for the Activity — enumerating Tasks
2. Produces **`architecture.md`** using the **Aseel visual language** (fetched live from configurable URL)
3. Assigns each Task to a Worker-Agent

Both files are stored as real Markdown files in `docs/<activity-id>/`.

### Step 2 — `develop` (performed by the Worker-Agent)
Worker-Agent implements its Task using `architecture.md` as reference. When finished, submits for review.

### Step 3 — `review` (performed by the Manager)
- Manager reviews each submitted Task
- Issues found → feedback sent back, Task returns to `develop`
- Loop repeats until no issues → Task marked **review-passed**

### Step 4 — `test` (performed by the Manager at Activity level)
- Once **every** Task under an Activity is review-passed → Manager runs the test step
- Issues found → offending Task reopened to `develop` with feedback attached
- All tests pass → Activity marked **complete**, all Tasks marked **done**

### State machines (implemented)
**Task status**: `pending → assigned → in-progress → submitted-for-review → (changes-requested → in-progress, looped) → review-passed → (reopened-for-test-fix → in-progress, looped) → done`

**Activity status**: `pending → researching → in-progress → testing → (issues found → back to in-progress) → complete`

**Project status**: `active → complete` (cleared from dashboard upon completion)

### Per-task model selection
Each Task can have a `model` attribute. When the Worker-Agent opens `pi` to work on the task, it passes `--model <model>` to pi. If not set, the default model (`piModel` config) is used.

### 5a — Aseel Reference (implemented)
Config holds a `aseelReferenceUrl` field (default: `https://raw.githubusercontent.com/salehawal/aseel/main/prompt.md`). Before generating `architecture.md`, the Manager fetches this URL and follows its guidance. If the fetch fails, the Activity will retry.

---

## 6. Architecture Overview (Current Implementation)

```
┌────────────────────────────────────────────────────────────┐
│                     cai (CLI — bin/cai)                       │
│  goal | status | projects | activities | sessions            │
│  agents | connect | model | task | university | compact       │
│  approve/deny | spawn-requests | start/stop/restart          │
│  logs | config | init | completion | help                     │
└────────────────────┬───────────────────────────────────────┘
                     │ Unix domain socket, JSON-RPC IPC
┌────────────────────▼───────────────────────────────────────┐
│                    coreai (service — service/coreai.mjs)      │
│                                                                │
│  ┌──────────────┐    ┌──────────────────────────────┐        │
│  │ agent|kernel  │    │  PM Agent Pool                │        │
│  │ (Manager,     │───▶│  (assigned per-Project when   │        │
│  │  ≤N Projects) │◀──│  Kernel capacity exceeded)     │        │
│  └──────┬───────┘    └──────────────┬───────────────┘        │
│         │                           │                          │
│         ▼                           ▼                          │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  Automation Cycle (runs every 5s):                     │    │
│  │  1. Stuck-work recovery                                │    │
│  │  2. Research dispatch (pending Activities)             │    │
│  │  3. Develop dispatch (new Tasks → Worker-Agents)       │    │
│  │  4. Review pass (submitted Tasks → Manager)            │    │
│  │  5. Test pass (reviewed Activities → Manager)          │    │
│  │  6. Manager capacity check (at Project-creation)       │    │
│  └──────────────────────────────────────────────────────┘    │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  Pi SDK Client (service/pi-sdk.mjs)                    │    │
│  │  - Model fallback (tries models with 'free' in name)   │    │
│  │  - Rate limiting (configurable maxRetriesPerMinute)    │    │
│  │  - Reconnection loop (every 30s if disconnected)       │    │
│  │  - Health checking (periodic test prompts)             │    │
│  │  - Model discovery (pi --list-models)                  │    │
│  └──────────────────────────────────────────────────────┘    │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  File-based State Store (extensions/store.ts)          │    │
│  │  projects/ activities/ tasks/ agents/ skills/           │    │
│  │  spawn_requests/ events/ docs/                          │    │
│  └──────────────────────────────────────────────────────┘    │
└────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────┐
│  Pi Extension (extensions/)                                  │
│   index.ts — entry point, command registration               │
│   commands.ts — /autopilot, /goto, /cai IPC commands          │
│   store.ts — state store (shared with coreai)                │
│   types.ts — type definitions and ID generation              │
└────────────────────────────────────────────────────────────┘
```

---

## 7. `cai` Command Surface ✅ (All Implemented)

### `cai goal "<goal text>"`
Creates a new **Project**. Assigns a Manager per the capacity rule (Kernel if it has <3 active Projects, otherwise a PM). The Project's Manager begins `research` on its first Activity.

### `cai status [--once]`
htop-style live dashboard: daemon health, system resource meters (CPU/RAM/Disk/Load), Agent Hierarchy (color-coded), Active Projects with progress, Tasks overview, live activity feed, University summary.

**Agent Hierarchy display:**
- Shows actual agent names (`agent|kernel`, `agent|gen-6ef1`, `agent|pm-dc7d`) — never "Worker"
- Color coding: `agent|kernel` in **red**, PM Agents in **blue**, Worker-Agents in **green**
- Nested by Project: Manager → its active Projects → each Project's Tasks

**Projects display:**
- **Only active projects** shown with progress bars
- **"Done today"** summary line showing completed projects/activities/tasks count
- Each project shows: Manager, task completion (X/Y), workspace path

### `cai projects`
Lists all Projects with: ID, description, Manager, task counts, workspace path.

### `cai sessions [--project <id>] [--id <session-id>] [--open <session-id>]`
Lists sessions (active and completed). Use `--open <id>` to open a session directly in `pi`.

### `cai activities`
Tree/list view of Activities within Projects, each showing: status (`pending`/`researching`/`in-progress`/`testing`/`complete`), its Tasks with individual statuses, and links to `plan.md`/`architecture.md`.

### `cai agents` (or `agent`, `a`)
Tree view of agent hierarchy with kernel (red), PMs (blue), workers (green), active-Project or active-Task counts.

### `cai connect`
Forces a Pi connection by sending a test prompt to the configured model.

### `cai models` (or `model`)
Interactive model search and selection. Queries Pi for available models, allows filtering by typing, navigation with ↑/↓, and selection with Enter. Sets the selected model as default.

### `cai task submit <id>` / `cai task approve <id>` / `cai task done <id>`
Submit a task for review, approve a reviewed task (mark review-passed), or mark a reviewed task as done.

### `cai approve <spawn-request-id>` / `cai deny <spawn-request-id>`
Approve or deny spawn requests (sub-PM creation).

### `cai spawn-requests` (or `requests`, `pending`)
List pending spawn requests awaiting approval.

### `cai university [--run]`
University status and analysis. Mines history for recurring patterns, clusters skill gaps, updates/creates agent skill files.

### `cai compact [--dry-run] [--older-than <days>]`
Archives old completed Activities/Tasks, dedupes skill notes, prunes unused agents.

### `cai config` / `cai config set <key> <value>`
View or set configuration values. **Bash auto-completion** enabled for keys and subcommands.

### `cai completion`
Outputs a bash completion script. Use: `eval "$(cai completion)"`

### `cai init`
Internal/repair command — initializes the CoreAI data directory. Normally invoked automatically by pi's install hook.

### Daemon control
- `cai start` / `cai stop` / `cai restart`
- `cai logs [--follow | -f]`

### `cai help`
Shows usage information.

### Bash Completion (Implemented)
Full bash auto-completion for all commands, subcommands, and config keys. File: `completions/cai.bash`. Dynamic completion of spawn request IDs for `cai approve`/`cai deny` when daemon is running.

### Pi Extension Commands
- `/autopilot` — adopt current session under CoreAI management
- `/goto` — show or search the current session's task info
- `/cai` — quick daemon status check from within pi

---

## 8. Background Service Loop (`coreai`) ✅ (Implemented)

Runs every ~5 seconds (`runAutomationCycle` in `service/coreai.mjs`):

1. **Async job queue processing** — processes queued IPC requests
2. **Pi connection retry** — every 30s if disconnected, attempts reconnection with model fallback
3. **Stuck-work recovery** — Tasks stuck `in-progress` past a timeout are flagged for Manager attention (`handleStuckTasks()`)
4. **Research dispatch** — pending Activities trigger `research` step: generates `plan.md` + `architecture.md`, creates and assigns Tasks
5. **Develop dispatch** — newly-assigned Tasks are handed to Worker-Agents (spawned if needed), execute via Pi SDK (`executeWorkerTask()`)
6. **Review pass** — Tasks marked `submitted-for-review` are reviewed by Manager; pass → `review-passed`, fail → feedback attached and Task returns to `develop`
7. **Test pass** — Activities where every Task is `review-passed` undergo testing; pass → Activity `complete` + Tasks `done`; fail → offending Task(s) reopened to `develop`
8. **Manager capacity check** — evaluated at Project-creation time (`cai goal`): if `agent|kernel` is at capacity, assign to a PM; if PM exceeds capacity, raises `SpawnRequest` for Kernel approval
9. **Event logging** — every transition is appended to the NDJSON Event log for `cai status`'s activity feed and `university` mining
10. **Periodic University run** — mines recent Events for recurring patterns, updates/creates skill files

### Pi SDK Client (`service/pi-sdk.mjs`)
- **Connection**: Creates PiClient instance with configured model
- **Model fallback**: If the default model fails (rate limit, insufficient credits), tries models with 'free' in their name
- **Rate limiting**: Configurable `maxRetriesPerMinute` (default 20)
- **Health checking**: Periodic test prompts to verify connection
- **Model discovery**: Queries `pi --list-models` to discover available models
- **Events**: Uses Pi SDK's event system to track task/activity status, execution failures

---

## 9. Data Model & Storage ✅ (Implemented)

All CoreAI state lives under `~/.pi/extensions/pi-coreai/` as plain files. The **StateStore** (`extensions/store.ts`) manages all state in-memory (Maps) and persists to JSON files on every mutation.

### File layout (implemented)

```
~/.pi/extensions/pi-coreai/
├── daemon.sock              # IPC Unix domain socket
├── daemon.pid               # Daemon PID file
├── daemon.log               # Daemon log output
├── status.json              # Cached status data
├── state/
│   ├── projects/<project-id>.json
│   ├── activities/<activity-id>.json
│   ├── tasks/<task-id>.json
│   ├── agents/<agent-id>.json
│   ├── skills/<skill-id>.json
│   ├── spawn_requests/<request-id>.json
│   ├── events/              # Event log files
│   ├── config.json
│   └── state.json           # Global state (lastUniversityRun, etc.)
├── docs/
│   └── <activity-id>/
│       ├── plan.md
│       └── architecture.md
└── skills/
    └── <agent-id>/
        └── <skill-name>.md
```

### Entities (implemented in `extensions/types.ts`)

**Project** — `PR-<2words>-YYYYMMDDHHMM`
- `id`, `description`, `status` (`active`|`complete`), `created_at`
- `activity_ids[]`, `manager_agent_id`, `workspaceDir`, `linked_session_ids[]`
- `summaryDoneToday` (count of completed work for dashboard)

**Activity** — `ACT-<2words>-YYYYMMDDHHMM`
- `id`, `goal_id`, `title`, `status` (`pending`|`researching`|`in-progress`|`testing`|`complete`)
- `plan_path`, `architecture_path`
- `task_ids[]`

**Task** — `TA-<2words>-YYYYMMDDHHMM`
- `id`, `activity_id`, `title`, `description`
- `status`: `pending`|`assigned`|`in-progress`|`submitted-for-review`|`changes-requested`|`review-passed`|`reopened-for-test-fix`|`done`
- `assigned_agent_id`, `attempt_count`
- `review_feedback[]`, `test_feedback`
- `model` (optional per-task model override)

**Agent**
- `id`, `name` (follows `agent|<profession>` convention)
- `role`: `kernel`|`pm`|`worker`
- `is_manager_for[]`, `parent_id`, `status`
- `profession`, `currentTaskIds[]`, `skills[]`
- Ability files stored as Markdown in state/abilities/

**Skill** — named `skill|<skillname>`
- `id`, `agent_id`, `name`, `topic`, `source`, `content`

**SpawnRequest**
- `id` (e.g. `sr-xxxx`), `requesting_pm_id`, `proposed_child_type`, `reason`, `status`

**Event**
- `timestamp`, `actor_agent_id`, `type`, `message`
- `project_id`/`activity_id`/`task_id` reference
- Types: `project-created`|`activity-research-started`|`task-assigned`|`review-pass`|`review-fail`|`test-pass`|`test-fail`|`spawn-request`|`spawn-approved`|`autopilot-adopted`|…

---

## 10. Tech Stack (Implemented)

| Component | Choice |
|-----------|--------|
| Runtime | Node.js + TypeScript |
| `cai` CLI | Node/ESM (`bin/cai`), thin IPC client with TUI dashboard |
| `coreai` service | Node/ESM (`service/coreai.mjs`), in-process file-backed state |
| Pi SDK client | `service/pi-sdk.mjs` — connects to Pi via SDK with model resolution + rate limiting |
| Pi extension shim | TypeScript (`extensions/`) — standard pi extension conventions |
| IPC | Unix domain socket (Node `net` module), JSON-RPC 2.0 protocol |
| Storage | **No database** — per-record JSON, NDJSON events, Markdown docs |
| TUI | Raw ANSI renderer, full-width/htop-style, color-coded with Unicode chars, Vintage Solid Block progress bars |
| Service supervision | systemd unit (Linux) |
| Auto-completion | Bash completions (`completions/cai.bash`)

---

## 11. Implementation Status — All Phases Complete ✅

| Phase | Description | Status |
|-------|-------------|--------|
| 0 | Extension scaffolding, install hook, file-based state, IPC skeleton | ✅ Implemented |
| 1 | Kernel-only, single Project, research→develop→review→test pipeline, `cai goal`/`cai status`/`cai activities` | ✅ Implemented |
| 2 | Real review/test gates with LLM-driven code review and test execution | ✅ Implemented |
| 3 | `architecture.md` via Aseel (live fetch from configurable URL) | ✅ Implemented |
| 4 | Manager delegation (PM tier) — 3-project cap, PM assignment, SpawnRequest/approval | ✅ Implemented |
| 5 | `/autopilot` adoption wiring | ✅ Implemented |
| 6 | University — mine events for skill-gap clustering, skills named `skill|<skillname>` | ✅ Implemented |
| 7 | Compact — archive completed Activities/Tasks, dedupe skills, prune agents | ✅ Implemented |
| 8 | Hardening — budget/depth guardrails, review/test retry caps, configurable limits | ✅ Implemented |

### Configuration options (all implemented)
| Key | Default | Description |
|-----|---------|-------------|
| `piModel` | `openrouter/free` | Default AI model |
| `lastTestedModel` | `''` | Last successfully tested model |
| `maxRetriesPerMinute` | `20` | Rate limit for Pi API calls |
| `maxActiveSessions` | `6` | Max concurrent sessions |
| `pmProjectLimit` | `3` | Max projects a PM can manage |
| `workspaceDir` | `~/workstation` | Default project output directory |
| `budgetCapTokens` | `1000000` | Token budget cap |
| `budgetCapCost` | `100` | Cost budget cap |
| `approvalPolicy` | `automatic-first-three` | Auto-approval for first N spawn requests |
| `reviewStrictness` | `standard` | Review gate strictness |
| `testStrictness` | `standard` | Test gate strictness |
| `retryCapPerTask` | `3` | Max retries per task |
| `aseelReferenceUrl` | (github aseel prompt.md) | URL for architecture.md generation |

---

## 12. Resolved Design Decisions

| Question | Resolution |
|----------|-----------|
| Worker-Agent concurrency? | 3 concurrent tasks per Worker-Agent (hardcoded) |
| Review/test loop bound? | `retryCapPerTask` config (default 3) — escalates when exceeded |
| `architecture.md` notation? | Generated per-activity using Aseel reference, fetched live |
| `architecture.md` per-Activity or per-Project? | Per-Activity (research happens per-Activity) |
| PM capacity? | Same as Kernel: `pmProjectLimit` config (default 3) |
| Budget/cost ceiling scope? | Global per `coreai` instance |
| Aseel fetch failure handling? | Research retries on failure, no fallback to stale cache |
| `/autopilot` adoption markers? | Registry-only (side-registry JSON files) |
| PM Agent naming? | `agent|pm-<short-id>` (e.g. `agent|pm-dc7d`) |
| Agent-name disambiguation? | Short-id suffix on underlying records (e.g. `agent|gen-6ef1`, `agent|gen-5b33`) |
| Profession assignment? | Generated by Kernel Agent based on task content |
| Opening completed sessions? | Must work identically to active sessions — `cai sessions --open <id>` or `cai sessions --id <session-id>` both supported |
