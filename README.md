# Pi CoreAI

**CLI-first Pi extension** that turns `pi` into an autonomous, supervised agentic coding workforce — operated from the terminal. A human defines goals; a **Kernel Agent** orchestrates workers, applies review & test gates, and learns from results.

`cai` (CLI) and `coreai` (service) are two entry points into the same underlying extension. `cai` is the terminal client; `coreai` is the headless background service. They communicate over **local IPC** (Unix domain socket, JSON-RPC 2.0).

---

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│                     cai (CLI)                               │
│  status | sessions | university | compact | agents | goal   │
│  approve | deny | start | stop | logs | config | init      │
│  (thin client — connects via IPC/Unix socket)               │
└────────────────────┬────────────────────────────────────────┘
                     │ IPC (Unix domain socket, JSON-RPC 2.0)
┌────────────────────▼────────────────────────────────────────┐
│                   coreai (service)                          │
│                                                              │
│   ┌──────────────┐    ┌──────────────────────────────┐      │
│   │ Kernel Agent  │    │  PM Agent Pool (dynamic,      │      │
│   │ (scheduler,   │───▶│  spawned on demand, needs     │      │
│   │  goal owner)  │◀───│  kernel approval to nest)     │      │
│   └──────┬───────┘    └──────────────┬───────────────┘      │
│          │                           │                       │
│          ▼                           ▼                       │
│   ┌──────────────────────────────────────────────────────┐  │
│   │  Session Manager  (≤3 sessions/agent, wraps pi       │  │
│   │  sessions — no reimplementation)                     │  │
│   └──────────────────────────────────────────────────────┘  │
│   ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐  │
│   │ Review Gate  │  │  Test Gate   │  │  University       │  │
│   │ (code review)│  │ (functional) │  │  (research+mine)  │  │
│   └──────────────┘  └──────────────┘  └──────────────────┘  │
│   ┌──────────────────────────────────────────────────────┐  │
│   │ State Store (In-memory + JSON flush)                   │  │
│   │  goals, tasks, agents, sessions, skills, activities,  │  │
│   │  spawn requests, config                               │  │
│   └──────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────┘
```

---

## Installation

```bash
# Install the extension from within the project
pi install ./path/to/pi-coreai

# Initialize CoreAI (creates data dir, installs service file)
cai init

# Start the daemon
cai start

# Or via systemd
systemctl --user start coreai
```

---

## CLI Commands

| Command | Description |
|---------|-------------|
| `cai status` | Live system dashboard — daemon, agents, sessions, tasks, goals, university |
| `cai sessions` | List sessions (`--id <id>` for detail, `--log <id>` for activity log) |
| `cai university` | University status (`--run` to trigger analysis on completed sessions) |
| `cai compact` | Archive old sessions, dedup skills, prune agents (`--dry-run` to preview) |
| `cai agents` | Show agent hierarchy tree (Kernel → PMs → workers) |
| `cai goal add "..."` | Create a new goal (decomposed into tasks automatically) |
| `cai goal list` | List all goals with their tasks |
| `cai approve <id>` | Approve a pending spawn request |
| `cai deny <id>` | Deny a pending spawn request |
| `cai start` | Start the coreai daemon |
| `cai stop` | Stop the coreai daemon |
| `cai restart` | Restart the coreai daemon |
| `cai logs [--follow]` | View daemon logs or tail them |
| `cai config` | View configuration |
| `cai config set <k> <v>` | Set a configuration value |
| `cai init` | Initialize CoreAI (data dir, service registration) |

### From Pi

| Command | Description |
|---------|-------------|
| `/autopilot` | Adopt the current Pi session under CoreAI management |

---

## How CoreAI Works

### 1. Set a Goal

```bash
cai goal add "Build a REST API for a todo app"
```

The Kernel Agent creates tasks from the goal and stores them as `pending`.

### 2. Daemon Assigns Work

The `coreai` daemon (running 24/7) continuously:
- **Assigns pending tasks** to worker agents (up to 3 sessions per agent)
- **Manages the agent hierarchy** — spawns PM agents when load exceeds capacity
- **Review Gate** — tasks move to review state; static code review checks for correctness
- **Test Gate** — tasks move to test state; functional verification
- **Completes tasks** — marks done only after both gates pass

### 3. Agent Hierarchy

```
                Kernel Agent  (1 per coreai instance — up to 3 sessions)
               /        |        \
        [session]  [session]  PM Agent A  (up to 3 sessions)
                              /        \
                       [session]   PM Agent B  (requires Kernel approval)
                                     \
                                  [session]
```

- Every agent has a **hard cap of 3 concurrent sessions**
- PM Agents spawn automatically when load grows
- Sub-PM spawning requires **Kernel Agent approval** (via `SpawnRequest`)

### 4. Task Lifecycle

```
pending → assigned → in-progress → review → test → done
                                      │         │
                                      ▼         ▼
                               failed-review  failed-test
                                      │         │
                                      └────┬────┘
                                      re-queue or escalate
```

- **Review** = static code review (diff analysis, correctness checks)
- **Test** = functional verification (test suite execution)
- Failures are logged for the University to learn from

### 5. University Learns

The University runs automatically (daily) or on demand (`cai university --run`):
1. Mines completed sessions for failures and patterns
2. Clusters recurring problems by topic
3. Creates **skills** from research and failure analysis
4. Skills are available for future sessions

### 6. Compact

`cai compact` keeps the system lean:
- Archives old completed sessions
- Deduplicates overlapping skills
- Prunes stale/unused agents with no sessions

---

## Data Storage

All CoreAI state lives under `~/.pi/extensions/pi-coreai/`:

```
~/.pi/extensions/pi-coreai/
├── state.json              # Persisted state snapshot (goals, tasks, agents, sessions, skills, activities, spawn requests, config)
├── service.log             # Service activity log
├── service.status.json     # Service heartbeat & status
├── service.pid             # Process ID
├── service.sock            # Unix domain socket (IPC)
└── university/
    ├── research/           # Research markdown from completed sessions
    └── skills/             # Skill markdown files
```

---

## Ownership Model

CoreAI uses **pi's native agents, skills, and sessions** directly — never reimplementing them. It marks objects it manages via a **side-registry** (mapping pi object ID → CoreAI metadata), keeping all data in its own namespaced store.

Adoption is always **user-initiated** via `/autopilot` inside Pi — CoreAI never reaches in on its own.

---

## Tech Stack

- **Runtime**: Node.js + TypeScript for both `coreai` (service) and `cai` (CLI)
- **IPC**: Unix domain socket (`net.createServer`) with JSON-RPC 2.0 protocol
- **Storage**: In-memory state (plain objects/Maps) flushed periodically to flat JSON files + flat files for transcripts/skills
- **Service supervision**: systemd unit for Linux
