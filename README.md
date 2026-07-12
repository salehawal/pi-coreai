# Pi CoreAI (v2)

**File-based Pi extension** that turns `pi` into an autonomous, supervised agentic coding workforce — operated from the terminal. A human defines goals; a **Manager** (Kernel or PM) breaks each goal into **Activities**, researches and plans each Activity, assigns **Tasks** to Worker-Agents, and only marks work done after it passes review and testing.

`cai` (CLI) and `coreai` (service) communicate over **local IPC** (Unix domain socket, JSON-RPC 2.0).

---

## Architecture (v2)

```
┌────────────────────────────────────────────────────────────┐
│                     cai (CLI)                               │
│  status | goal | projects | activities | sessions | agents  │
│  approve | deny | university | compact | start | stop       │
└────────────────────┬────────────────────────────────────────┘
                     │ Unix domain socket, JSON-RPC
┌────────────────────▼────────────────────────────────────────┐
│                    coreai (service)                          │
│                                                              │
│  ┌──────────────┐    ┌──────────────────────────────┐      │
│  │ agent|kernel  │    │  PM Agent Pool                │      │
│  │ (Manager,     │───▶│  assigned per-Project when    │      │
│  │  ≤3 Projects) │◀───│  Kernel capacity exceeded)     │      │
│  └──────┬───────┘    └──────────────┬───────────────┘      │
│         │                           │                       │
│         ▼                           ▼                       │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  research → develop → review → test  pipeline          │  │
│  │  (Project → Activity → Task hierarchy)                 │  │
│  └──────────────────────────────────────────────────────┘  │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  File-based State Store (no database)                  │  │
│  │  per-record JSON, NDJSON events, Markdown docs         │  │
│  └──────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────┘
```

---

## Key Changes in v2

- **No database** — SQLite removed. State is plain files: JSON per record, NDJSON event log, Markdown documents.
- **New hierarchy** — Project → Activity → Task replaces flat Goal → Task model.
- **Agent naming** — `agent|kernel`, `agent|html`, `agent|bash`, `agent|php`, etc.
- **Skill naming** — `skill|<skillname>` convention (e.g. `skill|html`, `skill|php`).
- **Manager/Worker** — Kernel and PM Agents are Managers; Worker-Agents do the actual development.
- **Color coding** — kernel=red, PM=blue, Worker-Agents=green (never the word "worker" in status).

---

## Installation

As a pi extension, CoreAI installs via pi's standard extension flow. A post-install hook automatically creates the data directory and registers the CLI + service.

```bash
# Install
pi install ./path/to/pi-coreai

# Or initialize manually
cai init
cai start
```

---

## CLI Commands

| Command | Description |
|---------|-------------|
| `cai status` | Live dashboard — daemon, agents, projects, tasks, activity feed |
| `cai goal "<text>"` | Create a new **Project** from goal text (no `add` subcommand) |
| `cai projects` | Browse all projects |
| `cai activities` | Tree/list view of activities and their tasks |
| `cai sessions` | List all sessions across projects |
| `cai agents` | Agent hierarchy (kernel=red, PM=blue, Worker-Agents=green) |
| `cai approve <id>` | Approve a pending spawn request |
| `cai deny <id>` | Deny a pending spawn request |
| `cai spawn-requests` | List spawn requests |
| `cai university [--run]` | University status / trigger analysis |
| `cai compact [--dry-run]` | Archive, dedup, prune |
| `cai start` | Start the daemon |
| `cai stop` | Stop the daemon |
| `cai restart` | Restart the daemon |
| `cai logs [--follow]` | View daemon logs |
| `cai config` | View configuration |
| `cai config set <k> <v>` | Set a config value |
| `cai init` | Initialize CoreAI data directory |

### From Pi

| Command | Description |
|---------|-------------|
| `/autopilot` | Adopt the current Pi session under CoreAI management |
| `/goto [query]` | Show or search task info |
| `/cai` | Quick daemon status check |

---

## How CoreAI Works (v2)

### 1. Set a Goal

```bash
cai goal "Build a REST API for a todo app"
```

Creates a **Project** with an initial Activity. The Manager (Kernel if <3 active Projects, otherwise a PM) is assigned.

### 2. Research Phase

The Manager performs research:
1. Generates `plan.md` — enumerates the Tasks needed
2. Generates `architecture.md` — structural contract using the Aseel visual language (§5a)
3. Assigns each Task to a Worker-Agent

### 3. Develop → Review → Test

```
Task: pending → assigned → in-progress → submitted-for-review
  → (changes-requested → in-progress loop) → review-passed
  → (reopened-for-test-fix → in-progress loop) → done

Activity: pending → researching → in-progress
  → testing → (back to in-progress on affected task) → complete
```

### 4. Agent Hierarchy

```
agent|kernel  (red, max 3 active Projects)
 ├─ agent|pm-xyz  (blue, assigned a Project when Kernel at capacity)
 │   ├─ agent|html  (green, Worker-Agent)
 │   └─ agent|bash  (green, Worker-Agent)
 └─ agent|php  (green, direct Worker-Agent under Kernel)
```

### 5. University

Mines completed Activities/Tasks for recurring patterns and failures, clusters skill gaps, and creates/updates skill files (`skill|<skillname>`).

### 6. Compact

Archives old completed tasks, deduplicates overlapping skills, prunes unused agents.

---

## Data Storage (File-based, No Database)

All CoreAI state lives under `~/.pi/extensions/pi-coreai/`:

```
~/.pi/extensions/pi-coreai/
├── state/
│   ├── projects/<project-id>.json
│   ├── activities/<activity-id>.json
│   ├── tasks/<task-id>.json
│   ├── agents/<agent-id>.json
│   ├── spawn_requests/<request-id>.json
│   ├── registry/<pi-object-id>.json      # ownership side-registry (§3)
│   └── config.json
├── events/
│   └── events-YYYY-MM-DD.ndjson          # append-only, daily rotation
├── docs/
│   └── <activity-id>/
│       ├── plan.md
│       └── architecture.md
├── skills/
│   └── <agent-slug>/<skill-slug>.md
└── coreai.sock                           # IPC socket (not persisted)
```

---

## Tech Stack

- **Runtime**: Node.js + TypeScript (ESM modules)
- **IPC**: Unix domain socket (`net` module) with JSON-RPC 2.0
- **Storage**: Per-record JSON files, NDJSON event log, Markdown docs — **no database**
- **Service supervision**: systemd (Linux)
- **TUI**: Raw ANSI terminal renderer, full-width htop-style, Vintage Solid Block progress bars
