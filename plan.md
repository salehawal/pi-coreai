# Pi CoreAI — Minimal In-Pi Extension Plan (v4)

**Host:** `pi.dev` extension only — **no standalone CLI, no separate service binary**
**Entry points:** `/goal`, `/coreai` (all run inside `pi`)
**Unattended mode:** `pi --coreai` (headless flag on the pi binary itself), designed to be invoked by **cron**
**Design principle:** smallest possible surface area — one agent type at the top, no middle-management layer, no long-lived analysis subsystem

---

## Revision Note

v4 is a ground-up simplification of v3. It strips CoreAI down to its essential loop:

- **No Activities.** `Project → Task` only, two levels instead of three.
- **No PM Agents.** A single **Kernel Agent** manages every Project directly. No spawn requests, no approve/deny.
- **No University.** Replaced by a lightweight **Research** step that runs per-agent, triggered by that agent's own completed/failed Tasks — it tunes the agent's skill file, nothing more.
- **Agent reuse is mandatory.** Before creating any agent, CoreAI checks whether a matching agent already exists (by profession/skill) and reuses it. Agents are created once and kept.
- **Cron-native headless mode.** `pi --coreai` is a single-pass, run-to-completion invocation: it processes whatever is due, then exits. Continuous operation comes from a cron schedule calling it repeatedly — CoreAI itself has no internal scheduler or loop-forever daemon.
- **Status bar integration.** Pi's own status bar shows a compact `coreai[P=x,T=y | A=z]` indicator whenever CoreAI has active state, in addition to the fuller `/coreai` panel.
- **Codebase cleanup as a standing final step.** Once a Project's Tasks are all done, CoreAI reuses (or creates once) a `cleanup` agent whose job is to scan the codebase for dead code and unused npm packages and submit a cleanup Task before the Project is considered complete.

---

## 1. Vision

CoreAI turns `pi` into a small, supervised, autonomous coding loop. A human types `/goal` inside pi, describes what they want built, and the **Kernel Agent** breaks it into **Tasks**, assigns each to a **Worker-Agent**, and only marks a Task done after it passes review. There is exactly one layer of management (Kernel) and one layer of execution (Worker-Agents) — nothing in between.

CoreAI is strictly **additive** to pi — it never forks or replaces pi's core behavior, and reuses pi's native agents, skills, and sessions wherever possible.

---

## 2. Installation

```bash
pi install ./path/to/pi-coreai
# or
pi install npm:@lalone/coreai
```

The post-install hook creates `~/.pi/extensions/pi-coreai/` and registers `/goal` and `/coreai`. No CLI binary, no `PATH` install, no system service registration.

---

## 3. `/goal` — Starting Work

1. **"What are you trying to build?"** — free-text goal description.
2. **"Where should I create the project?"** — current directory, or a new folder path.
3. **Existing work detection** — if the target folder already has CoreAI state (`state/projects/<id>.json`) or recognizable source code, CoreAI resumes that Project: it re-reads the Project's Tasks and continues from wherever they left off, rather than starting over.
4. **Model auto-selection** — the Kernel picks a **Thinking Model** (planning/review) and an **Action Model** (development/test) per Task based on the nature of the work. No user input needed unless overridden (§5).
5. CoreAI creates the Project and the Kernel begins **planning**.

Planning output must be a **detailed, explicit guide written for a less-capable model to execute, not to think** — concrete steps, file paths, and acceptance criteria, minimizing judgment calls left to the Worker-Agent.

This is the only way to start a goal — there is no text-argument form.

---

## 4. `/coreai` — Status & Configuration

`/coreai` (no arguments) shows a live status view: active Projects, Agent list (kernel = red, Worker-Agents = green — never the word "worker"), current Tasks, and recent activity.

| Subcommand | Description |
|---|---|
| `/coreai status` | Same as bare `/coreai` |
| `/coreai projects` | List all Projects |
| `/coreai tasks [project-id]` | Flat list of Tasks (optionally scoped to one Project) |
| `/coreai agents` | List existing Agents and what profession/skill each covers |
| `/coreai model <phase> <model>` | Override the model for `planning`, `development`, `review`, or `test` |
| `/coreai model <phase>` | Show the current model for that phase (`auto` if not overridden) |
| `/coreai maxprojects <N>` | Set how many active Projects the Kernel handles concurrently (default 3) |
| `/coreai research [--run] [agent-id]` | View or trigger a Research pass for one agent (or all) |
| `/coreai compact [--dry-run]` | Archive completed Projects/Tasks, prune unused agents |
| `/coreai config` | View all configuration |

No `/coreai start`, `/coreai stop`, `/coreai init`, no PM approve/deny, no spawn-requests — none of that machinery exists in v4.

---

## 5. Model Selection

- **Default:** automatic. The Kernel assigns a model to each of four phases — `planning`, `development`, `review`, `test` — favoring stronger reasoning models for planning/review and faster/cheaper models for development/test.
- **Manual override:** `/coreai model <phase> <model>` pins a model for that phase across all Projects until cleared.
- **Per-task override:** a Task may carry its own `model` field that wins over the phase default.
- **`maxprojects`:** caps how many Projects the Kernel runs concurrently (default 3). There is no PM tier to overflow into — once at capacity, new goals queue until a slot frees up.

---

## 6. Background / Headless Mode (cron-native)

```bash
pi --coreai
```

This is a **single pass, not a daemon**: it wakes up, does one round of work across all active Projects (advance eligible Tasks: plan → develop → review → test → research-if-needed), and exits. It does not loop internally and does not sleep-and-retry.

Continuous progress comes from scheduling this yourself:

```cron
* * * * * cd /path/to/project && pi --coreai >> ~/.pi/coreai.log 2>&1
```

- Interactive `/goal` sessions and cron-triggered `pi --coreai` passes read/write the same file-based state in `~/.pi/extensions/pi-coreai/state/`.
- Multiple concurrent invocations (interactive + cron, or overlapping cron runs) are safe via simple per-record advisory file locks — no socket, no IPC layer, since only `pi` itself ever touches the files.

---

## 7. `/autopilot` and `/goto`

- **`/autopilot`** — adopts the current interactive pi session under CoreAI management. Opt-in only. The Kernel is notified and folds the session into an existing or new Project.
- **`/goto [query]`** — shows or searches Task info relevant to the current session.

---

## 8. Agent Model (single tier, reuse-first)

```
agent|kernel      (red — the only manager, handles all active Projects up to maxprojects)
 ├─ agent|html    (green, Worker-Agent)
 ├─ agent|php     (green, Worker-Agent)
 ├─ agent|cleanup (green, Worker-Agent — dead code / unused dependency sweep)
 └─ agent|gen-xxxx (green, Worker-Agent, fallback profession)
```

- There is exactly one Manager: `agent|kernel`. No PM tier, no sub-Kernel delegation, no SpawnRequests to approve.
- **Agent reuse is mandatory:** before creating a Worker-Agent for a Task, the Kernel checks `state/agents/` for an existing agent matching the required profession/skill. It reuses that agent (and its accumulated skill file) rather than creating a duplicate. A new agent is created only when no matching one exists.
- Skill files follow `skill|<skillname>`, one per agent, updated by Research (§10).

---

## 9. Project → Task Lifecycle

```
Project (= a Goal, 1:1, owned by the Kernel for its full lifecycle)
 └─ Task (one concrete unit of work assigned to a Worker-Agent)
```

There is no Activity grouping layer — Tasks belong directly to a Project.

**Plan** (Kernel): generates `plan.md` (and `architecture.md` if the goal needs one, using the Aseel reference, §9a) and breaks the goal directly into Tasks assigned to Worker-Agents. Plans are written as explicit step-by-step guides for a less-capable model to execute.

**Develop** (Worker-Agent): implements the Task; submits for review.

**Review** (Kernel): pass → `review-passed`; fail → feedback attached, Task loops back to `develop`.

**Test** (Kernel, once every Task in the Project is review-passed): pass → Project moves to **Cleanup**; fail → offending Task(s) reopened to `develop`.

**Cleanup** (Worker-Agent `agent|cleanup`, reused/created once): scans the codebase for dead code and unused npm packages, removes/flags them, and submits its own Task through the same develop → review cycle. Only after this Task is `done` does the Project become `complete`.

### State machines
- **Task**: `pending → assigned → in-progress → submitted-for-review → (changes-requested → in-progress, looped) → review-passed → (reopened-for-test-fix → in-progress, looped) → done`
- **Project**: `active → testing → (issues found → back to active) → cleanup → complete`

### 9a — Aseel Reference
Before generating `architecture.md`, the Kernel fetches a configurable Aseel reference URL (`aseelReferenceUrl` config, default the public Aseel prompt) and follows its guidance. Fetch failure → planning retries, no stale-cache fallback.

---

## 10. Research (replaces University)

There is no periodic mining subsystem. Instead, **Research is per-agent and event-triggered**:

- After a Worker-Agent's Task reaches `done`, or after it fails review/test some threshold number of times, the Kernel runs a short Research pass **scoped to that one agent**.
- Research reads that agent's own recent Tasks (successes and failures) and updates its `skill|<agent-slug>` file with what worked, what didn't, and what to avoid next time.
- Research never looks across the whole system for cross-agent patterns and does not generate new agents — it only tunes the skill file of the agent that triggered it.
- Can also be run manually: `/coreai research [--run] [agent-id]`.

---

## 11. Status Bar Integration

Whenever CoreAI has any active state, pi's own status bar shows a compact summary alongside its normal indicators:

```
coreai[P=1,T=1 | A=3]
```

- `P` — active Projects
- `T` — Tasks currently in-progress (not counting pending/done)
- `A` — total Agents that exist (kernel + Worker-Agents)

This is separate from the full `/coreai` panel — it's a glanceable indicator, not a report.

---

## 12. Data Storage (file-based, no database, no socket)

```
~/.pi/extensions/pi-coreai/
├── state/
│   ├── projects/<project-id>.json
│   ├── tasks/<task-id>.json
│   ├── agents/<agent-id>.json
│   └── config.json                   # per-phase model overrides, maxProjects
├── events/
│   └── events-YYYY-MM-DD.ndjson       # append-only, daily rotation
├── docs/
│   └── <project-id>/
│       ├── plan.md
│       └── architecture.md
└── skills/
    └── <agent-slug>.md                # one skill file per agent, tuned by Research
```

No `activities/`, no `spawn_requests/`, no `registry/`, no `coreai.sock`, no `daemon.pid` — there is no Activity layer, no PM tier, and no separate daemon process.

---

## 13. What Was Removed From v3

- The **Activity** layer entirely — Tasks now belong directly to a Project.
- **PM Agents** and the SpawnRequest/approve/deny flow.
- **University** as a periodic, system-wide mining subsystem — replaced by per-agent, event-triggered Research.
- Any notion of an internally-looping headless daemon — `pi --coreai` is a single pass meant to be re-invoked by cron.

All PM/CLI/service ambitions from earlier drafts remain out of scope for this extension — see the separate standalone-product plan if that direction is ever revisited.

---

## 14. Tech Stack

- **Runtime:** Node.js + TypeScript (ESM), as a standard pi extension
- **Storage:** per-record JSON, NDJSON event log, Markdown docs — no database, no socket
- **Model access:** pi's own SDK/model plumbing (`pi --list-models`, pi's native model invocation) — CoreAI never talks to model providers directly
- **Concurrency:** file-level advisory locks so interactive `pi` sessions and cron-triggered `pi --coreai` passes can safely share state
- **Scheduling:** none built-in — cron (or any process supervisor) drives repeated `pi --coreai` invocations
