# CoreAI — Build Plan

**CLI command:** `cai`
**Background service name:** `coreai`
**Host platform:** `pi.dev` extension (Node.js + TypeScript)

---

## Revision Note

This revision makes three structural changes versus the previously implemented build:

1. **No database.** SQLite/`better-sqlite3` is dropped entirely. State is stored as plain files (JSON per record, NDJSON for the event log, Markdown for narrative artifacts) — see §9.
2. **Installation is pi-driven.** The user runs pi's own extension install flow; installing the `cai` CLI and registering the `coreai` service happens as a step *inside* that install process, not as a separate manual command the user runs afterward — see §2.
3. **New Goal → Activity → Task hierarchy**, replacing the flat Goal → Task model. Template units of work are now **research, develop, review, test**, mapped onto a **Manager / Worker-Agent** relationship — see §5. This is a meaningful rework of the task lifecycle and the review/test gates described in earlier revisions.

Because of #3 especially, treat the "Implementation Status" table from the prior revision as **stale** — Phases 2, 4, 5, and 9 in particular need rework against this document, not just a patch.

---

## 1. Vision

CoreAI is a **pi.dev extension** that turns `pi` into an autonomous, supervised agentic coding workforce, operated from the terminal. A human defines goals; a **Manager** (the Kernel Agent, or a PM Agent it delegates to) breaks each goal into **Activities**, researches and plans each Activity, assigns the resulting **Tasks** to Worker-Agents, and only marks an Activity complete after every task passes review and the whole Activity passes testing. Everything is observable and steerable via the `cai` CLI, and the `coreai` service keeps working in the background even when no terminal is attached.

CoreAI is strictly **additive** to `pi`: it never replaces or forks pi's core behavior. It uses pi's own native agents, skills, and sessions wherever possible, and only extends pi with new concepts (Goals, Activities, Tasks, Events, the Manager/Worker hierarchy) where pi has no equivalent.

---

## 2. Installation Model

CoreAI installs as a standard **pi extension** — the user does not run a separate installer by hand. The flow is:

1. The user installs CoreAI the way pi installs any extension (e.g. `pi install <coreai-package>` or pi's equivalent extension-add flow).
2. As part of pi's own extension installation lifecycle (post-install hook), CoreAI's install script runs automatically and:
   - creates CoreAI's data directory (`~/.pi/extensions/pi-coreai/`, see §9 for layout),
   - installs the `cai` CLI binary globally (added to `PATH`),
   - registers and starts the `coreai` background service (systemd unit on Linux / launchd plist on macOS).
3. From that point, `cai` is available in any terminal, and `coreai` is already running — no additional `cai init` step required from the user. (`cai init` can still exist internally as the function pi's install hook calls, and remains available as a manual repair/re-init command if something needs to be reset.)

`cai` (CLI) and `coreai` (service) are two entry points into the **same underlying extension codebase** — `cai` is the terminal-facing client, `coreai` is that same logic running headless/persistently. They communicate over local IPC (Unix domain socket, JSON-RPC-style protocol).

### Data & file boundaries
- CoreAI **reads** pi's standard files (existing sessions, agents, skills, project context) for baseline info.
- CoreAI **never mutates** pi's native files except via the sanctioned ownership-marking mechanism (§3).
- All CoreAI-specific state lives in `~/.pi/extensions/pi-coreai/` — namespaced, additive, fully removable on uninstall (deleting this one directory + deregistering the service is a complete uninstall).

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

## 4. Agent Hierarchy — Kernel / PM / Worker, with the Manager Role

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

### Roles
- **Manager** — either `agent|kernel` or a PM Agent that the Kernel has assigned to manage a specific **Project** (see §5 for what a Project is). "Manager" is a role, not a separate agent type: the Kernel *is* a Manager by default, and a PM Agent *becomes* a Manager for whichever Projects it's assigned.
- **Worker-Agent** — does the actual `develop` work for a Task, under direction of its Project's Manager. Named by profession/specialization (e.g. `agent|html`, `agent|bash`) — see §9 for the full naming convention.

### Capacity & delegation rule (assignment is per-Project, not per-Activity)
- Manager capacity is measured in **active Projects**. `agent|kernel` can directly manage up to **3 active Projects** at once.
- **PM assignment happens once, at Project-creation time** (when `cai goal "<text>"` is run): if `agent|kernel` already manages 3 active Projects, the new Project is assigned to a PM Agent instead (an existing PM with spare capacity, or a newly spawned one). That PM remains the Manager for the *entire* Project's lifecycle — all its Activities and Tasks — not reassigned per-Activity.
- A PM Agent follows the same rule: it can directly manage up to 3 active Projects. If a PM Agent's own load grows past that, it may request a **sub-PM** — this always requires **explicit Kernel Agent approval** (`SpawnRequest`), same approval-gated pattern as before.
- Worker-Agent concurrency (how many Tasks a single Worker-Agent can develop at once) is **not specified by the person** in this revision — the plan currently assumes the previous default of up to 3 concurrent Task sessions per Worker-Agent, carried over from the earlier model. **This is a flagged assumption, not a confirmed requirement** — see Open Questions (§12).

### Naming and display conventions
- **Agent names** follow `agent|<profession>` — e.g. `agent|kernel` (the Kernel), `agent|html`, `agent|bash`, `agent|php` for Worker-Agents named by their specialization. PM Agent naming is not specified by the person — flagged in Open Questions (§12).
- **`cai status` Agent Hierarchy panel** must display the actual agent name (e.g. `agent|html`), never a generic "Worker" label.
- **Color coding**: `agent|kernel` in **red**, PM Agents in **blue**, Worker-Agents in **green** — but the literal word "worker" must never appear in the status output; only the agent's name, colored appropriately, conveys its role.

---

## 5. Project → Activity → Task Lifecycle (research / develop / review / test)

### What "Project" means
Running `cai goal "<text>"` creates a **Project** — every Goal has exactly one Project, 1:1. A Project is the session-linking wrapper for that Goal: it ties together the Manager's own oversight session and every Worker-Agent session spawned for the Project's Activities/Tasks, so the whole body of work behind one goal can be browsed and navigated as a single unit (see `cai projects` in §7) — including sessions that have already completed.

This replaces the earlier flat Task lifecycle. Work now has three levels:

```
Project (= a Goal, 1:1, owns one Manager for its full lifecycle)
 └─ Activity (one per major unit of scope within the project)
     └─ Task (one per concrete unit of work within an activity, assigned to a Worker-Agent)
```

### Step 1 — `research` (performed by the Manager)
A Project's Manager is fixed once assigned (§4) — the same Manager (Kernel or a PM) runs `research` for every Activity within its Project, it isn't re-delegated per-Activity. When an Activity within the Project needs to start, the Manager performs the research step:
1. Produces **`plan.md`** for the Activity — enumerating the Tasks needed to achieve it, in enough detail that each Task can be assigned independently.
2. Produces **`architecture.md`** for the Activity, expressed using the **Aseel visual language** (see §5a below) — this is the structural contract every Worker-Agent on this Activity must follow.
3. Assigns each Task in `plan.md` to a Worker-Agent (spawning one if none with spare capacity exists).

Both `plan.md` and `architecture.md` are stored as real files (see §9) — not just database rows — so they're directly readable/editable by a human or by `pi` itself.

### Step 2 — `develop` (performed by the Worker-Agent)
The assigned Worker-Agent implements its Task, using `architecture.md` as the structural reference it must stay consistent with. When finished, it submits the Task to its Manager for review.

### Step 3 — `review` (performed by the Manager)
- Manager reviews each submitted Task (code-level review — bugs, correctness, adherence to `architecture.md`).
- If issues are found, the Manager sends the specific feedback back to the assigned Worker-Agent, and the Task returns to `develop`.
- This review loop repeats until the Manager finds no further issues, at which point the Task is marked **review-passed**.
- A Task is only "individually done" once it's review-passed — it is **not yet part of a completed Activity** until Step 4 also passes.

### Step 4 — `test` (performed by the Manager, at the Activity level, not per-task)
- Once **every** Task under an Activity is review-passed, the Manager runs the test step for the whole Activity.
- If a bug or issue is found, the Manager routes it back to whichever Worker-Agent owns the Task responsible, that Task reopens (back to `develop`), and the cycle (develop → review) runs again for that Task before testing is re-attempted for the Activity.
- Once all tests pass with no outstanding issues, the Activity is marked **complete**, and all its Tasks are marked **done**.

### State machines

**Task status**: `pending → assigned → in-progress → submitted-for-review → (changes-requested → in-progress, looped) → review-passed → (reopened-for-test-fix → in-progress, looped) → done`

**Activity status**: `pending → researching → in-progress → testing → (testing found issues → back to in-progress on the affected task, then re-test) → complete`

**Project status**: `active → complete` (a Project — and its underlying Goal — is complete once all its Activities are complete)

### 5a — `architecture.md` and the Aseel Reference

`architecture.md` must be expressed using the **Aseel visual language**. Aseel's actual specification is **not embedded in this plan**. Instead, CoreAI's config holds a live fetch instruction:

```
Fetch https://raw.githubusercontent.com/salehawal/aseel/main/prompt.md and follow the instructions in it.
```

Before generating `architecture.md` in the `research` step, the Manager (Kernel or PM) must execute this instruction — fetch that URL and follow whatever guidance is currently in the returned `prompt.md` — rather than relying on any cached or previously-seen copy of the Aseel spec.

Implications:
- This is a **live network fetch on every research step**, not a one-time setup read. `coreai` needs outbound network access for this call to succeed; if the fetch fails (offline, URL unreachable, rate-limited), the Manager should surface a clear error rather than silently falling back to stale/no guidance (see Open Questions on fallback behavior).
- Because the instruction is fetched fresh each time, CoreAI automatically picks up updates to the Aseel spec without needing its own config changed — the tradeoff is that architecture generation is now dependent on that URL's availability.
- The concrete Markdown/diagram notation for rendering Aseel's guidance into `architecture.md` is defined by whatever `prompt.md` currently says, not fixed by this plan.

---

## 6. Architecture Overview (Updated)

```
┌────────────────────────────────────────────────────────────┐
│                     cai (CLI)                                │
│  status | sessions | activities | goto | approve | deny      │
│  goal | agents | university | compact | start/stop | logs    │
└────────────────────┬───────────────────────────────────────┘
                     │ Unix domain socket, JSON-RPC
┌────────────────────▼───────────────────────────────────────┐
│                    coreai (service)                          │
│                                                                │
│  ┌──────────────┐    ┌──────────────────────────────┐        │
│  │ agent|kernel  │    │  PM Agent Pool (Managers,     │        │
│  │ (Manager,     │───▶│  assigned per-Project when    │        │
│  │  ≤3 Projects) │◀──│  Kernel capacity exceeded)     │        │
│  └──────┬───────┘    └──────────────┬───────────────┘        │
│         │                           │                          │
│         ▼                           ▼                          │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  research → develop → review → test  pipeline          │    │
│  │  (per Activity/Task within a Project, drives            │    │
│  │  Worker-Agent assignment)                                │    │
│  └──────────────────────────────────────────────────────┘    │
│  ┌──────────────────────────────────────────────────────┐    │
│  │  File-based State Store (§9) — no database              │    │
│  │  goals(projects)/ activities/ tasks/ agents/             │    │
│  │  spawn_requests/ registry/ events/ docs/                 │    │
│  └──────────────────────────────────────────────────────┘    │
└────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────┐
│  Pi Extension (loaded in-process by pi)                      │
│   entry point, session/agent event hooks                     │
│   /autopilot, /goto, /cai commands                            │
└────────────────────────────────────────────────────────────┘
```

---

## 7. `cai` Command Surface

### `cai goal "<goal text>"`
Creates a new **Project** (§5) from the given goal text — no `add` subcommand, the text is passed directly. Assigns a Manager per the capacity rule in §4 (Kernel if it has fewer than 3 active Projects, otherwise an existing/newly-spawned PM), and the Project's Manager begins `research` on its first Activity.

### `cai status`
htop-style live dashboard: daemon health, system resource meters (CPU/RAM/Disk/Load), full Manager→Worker org chart, Activity/Task progress, live event feed, pending spawn-approvals panel. `--once` for a static snapshot.

**Agent Hierarchy panel display rules:**
- Show each agent's actual name (`agent|kernel`, `agent|html`, `agent|bash`, etc.) — never a generic "Worker" label.
- Color coding: `agent|kernel` in **red**, PM Agents in **blue**, Worker-Agents in **green**.
- The literal word "worker" must never appear anywhere in this panel's output — the agent's name and color are what convey its role.
- Org chart nests by Project now (Manager → its active Projects → each Project's Activities/Tasks), not a flat Activity list under the Manager.

### `cai projects`
Lists **Projects** (§5) — since a single Project links multiple sessions (the Manager's own oversight session plus every Worker-Agent session across its Activities/Tasks), this command browses at the Project level first, not a flat session list. Interactive: `↑`/`↓` navigate between Projects, `enter` drills into the selected Project's linked sessions (§9's `linked_session_ids[]`) — including sessions that have already **completed** (completed sessions remain listed and openable, not purged from this view). From that drilled-in session list, `↑`/`↓` navigate and `enter` opens the selected session directly in `pi` — this must work identically whether the session is still active or already completed.

### `cai activities`
Tree/list view of Activities within a Project, each showing: status (`researching`/`in-progress`/`testing`/`complete`), its Tasks with their individual statuses, and links to that Activity's `plan.md`/`architecture.md`.

### `cai goto <query>`
Full-text search across Projects/Activities/Tasks/Events, jump straight to the relevant one (including opening `plan.md`/`architecture.md` if the match is at the Activity level).

### `cai university`
Mines history (including recurring review-feedback and test-failure patterns) across all Managers and Worker-Agents, clusters skill gaps, updates/creates agent skill files (named `skill|<skillname>`, see §9). `--run` to trigger on demand.

### `cai compact`
Archives old completed Activities/Tasks, dedupes skill notes, prunes unused agents. `--dry-run`, `--older-than`.

### `cai agents`
Tree view of `agent|kernel`, PM Managers, and Worker-Agents (by their `agent|<profession>` names), with active-Project or active-Task counts.

### Supporting commands
- `cai goal "<goal text>"` / `cai goal list` — see above; `list` shows Projects, not a bare description log
- `cai approve <spawn-request-id>` / `cai deny <spawn-request-id>`
- `cai spawn-requests` — list pending
- `cai start` / `cai stop` / `cai restart` — daemon control
- `cai logs [--follow]`
- `cai config` / `cai config set <k> <v>`
- `cai init` — internal/repair command (see §2; normally invoked automatically by pi's install hook)

### Pi Extension Commands
- `/autopilot` — adopt current session under CoreAI management
- `/goto` — show or search the current session's task info
- `/cai` — quick daemon status check from within pi

---

## 8. Background Service Loop (`coreai`)

Runs on a short interval (e.g. every 5s):

1. **Stuck-work recovery**: Tasks stuck `in-progress` past a timeout are flagged for Manager attention (re-nudge the Worker-Agent or reassign).
2. **Research dispatch**: any Activity in `pending` within a Project whose Manager is available (the Manager is fixed per-Project at creation time, per §4 — no per-Activity re-delegation) triggers the `research` step — generates `plan.md` + `architecture.md`, creates and assigns Tasks.
3. **Develop dispatch**: newly-assigned Tasks are handed to their Worker-Agent (spawning one if needed) to begin `develop`.
4. **Review pass**: Tasks marked `submitted-for-review` are picked up by their Manager; pass → `review-passed`, fail → feedback attached and Task returns to `develop`.
5. **Test pass**: Activities where every Task is `review-passed` are picked up by their Manager for the `test` step; pass → Activity `complete` + all Tasks `done`; fail → offending Task(s) reopened to `develop` with the issue attached.
6. **Manager capacity check**: evaluated at Project-creation time (`cai goal`) — if `agent|kernel` is at 3 active Projects, assign the new Project to a PM instead; if a PM itself needs to grow beyond 3, it raises a `SpawnRequest` for a sub-PM requiring Kernel approval.
7. **Event logging**: every transition above is appended to the Event log (§9) for `cai status`'s activity feed and for `university` to mine later.
8. **Periodic University run** (e.g. daily): mines recent Events for recurring review/test feedback patterns, updates or creates Worker-Agent skills.

> **Known gap carried forward from the prior build**: review and test steps need real content behind them — either LLM-driven code review / an actual generated critique for `review`, and real test-suite execution for `test` — rather than being simulated. This gap is *more* consequential now, since review/test feedback is what actually gets routed back to a specific Worker-Agent to act on; a simulated gate has nothing real to route.

---

## 9. Data Model & Storage (No Database)

All CoreAI state lives under `~/.pi/extensions/pi-coreai/` as plain files — chosen deliberately for a single-user, single-machine extension: no native dependency to compile, fully human-readable/inspectable, git-diffable if the user wants to version it.

### Recommended file layout

```
~/.pi/extensions/pi-coreai/
├── state/
│   ├── goals/<goal-id>.json
│   ├── activities/<activity-id>.json
│   ├── tasks/<task-id>.json
│   ├── agents/<agent-name-slug>-<short-id>.json   # e.g. agent-html-a1b2.json — profession name kept human-readable, short-id disambiguates multiple agents sharing a profession (see Open Questions)
│   ├── spawn_requests/<request-id>.json
│   ├── registry/<pi-object-id>.json      # ownership-marking side-registry, per §3
│   ├── config.json
│   └── aseel_reference.txt      # holds: "Fetch <url> and follow the instructions in it." — fetched live each research step
├── events/
│   └── events-YYYY-MM-DD.ndjson          # append-only, rotated daily
├── docs/
│   └── <activity-id>/
│       ├── plan.md
│       └── architecture.md
├── resources/
│   └── aseel-fetch-cache.md     # last successful fetch, kept only as a fallback/debug reference — never used in place of a fresh fetch
├── skills/
│   └── <agent-name-slug>/<skill-slug>.md          # e.g. agent-html/skill-html.md
└── coreai.sock                            # IPC socket (not persisted state)
```

Rationale for **one JSON file per record** (rather than one big JSON blob per entity type): avoids full-file rewrite/contention on every update, is trivially diffable, and lets `cai compact` archive individual completed records by just moving files rather than rewriting a shared structure. The **Event log uses NDJSON** since it's an append-only, time-ordered stream — the natural fit for that access pattern. **`plan.md`/`architecture.md` stay as real Markdown**, since they're meant to be read directly by humans and by Worker-Agents, not just machine state.

At runtime, `coreai` loads these files into in-memory structures (Maps) on startup for fast access, and writes through to the corresponding file(s) on every mutation — no separate "flush interval" needed once writes are already per-record and cheap.

### Entities

**Goal / Project** — one record; "Goal" is the objective text, "Project" is the same record viewed as the session-linking container (§5). Created via `cai goal "<text>"`.
- `id`, `description`, `status` (`active`|`complete`), `created_at`, `activity_ids[]`, `manager_agent_id` (fixed for the Project's lifetime, per §4), `linked_session_ids[]` (every session — Manager's and every Worker-Agent's — tied to this Project, including completed ones, for `cai projects`)

**Activity** *(new)*
- `id`, `goal_id`, `title`, `status` (`pending`|`researching`|`in-progress`|`testing`|`complete`)
- `plan_path`, `architecture_path` (pointers into `docs/<activity-id>/`)
- `task_ids[]`
- *(no separate `manager_agent_id` — an Activity uses its parent Project's Manager, per §4/§5)*

**Task**
- `id`, `activity_id`, `title`, `description`
- `status`: `pending`|`assigned`|`in-progress`|`submitted-for-review`|`changes-requested`|`review-passed`|`reopened-for-test-fix`|`done`
- `assigned_agent_id` (Worker-Agent), `attempt_count`
- `review_feedback[]` (history of Manager feedback per review loop)
- `test_feedback` (if reopened from the Activity-level test step)

**Agent** (wraps a real pi agent, per §3)
- `id`, `pi_object_id`
- `name`: follows the `agent|<profession>` convention — e.g. `agent|kernel`, `agent|html`, `agent|bash`, `agent|php`. This is the name shown in `cai status`/`cai agents`, never a generic "Worker" label (§4).
- `role`: `kernel`|`pm`|`worker`
- `is_manager_for[]` (Project/Goal IDs this agent currently manages — capacity is per-Project now, not per-Activity, §4)
- `parent_id` (null for kernel)
- `ownership_marker_type`: `tag`|`registry`
- `status`, stats (success rate, avg duration, tokens/cost)

**Skill**
- `id`, `agent_id`
- `name`: follows the `skill|<skillname>` convention — e.g. `skill|html`, `skill|php`
- `topic`, `source` (`research`|`failure-derived`), `content`, `created_at`

**SpawnRequest**
- `id`, `requesting_pm_id`, `proposed_child_type`, `reason`, `status` (`pending`|`approved`|`denied`), `decided_by`, `decided_at`

**Event** *(renamed from the earlier "Activity" event-log entity, to avoid clashing with the new Activity work unit)*
- `timestamp`, `actor_agent_id`, `goal_id`/`activity_id`/`task_id`
- `type`: `activity-research-started`|`task-assigned`|`review-pass`|`review-fail`|`test-pass`|`test-fail`|`spawn-request`|`spawn-approved`|`autopilot-adopted`|…
- `message`

---

## 10. Tech Stack

| Component | Choice |
|-----------|--------|
| Runtime | Node.js + TypeScript (required — pi loads extensions in-process via `node_modules` resolution) |
| `cai` CLI | Node/TS, thin IPC client |
| `coreai` service | Node/TS, in-process file-backed state (§9) |
| Pi extension shim | TypeScript, standard pi extension conventions (`package.json`, `pi install`) |
| IPC | Unix domain socket (Node `net` module), JSON-RPC-style protocol |
| Storage | **No database** — per-record JSON, NDJSON event log, Markdown docs (§9) |
| TUI | Raw ANSI renderer (or `ink`), full-width/htop-style, color-coded |
| Service supervision | systemd unit (Linux) / launchd plist (macOS) |

---

## 11. Phased Roadmap

- **Phase 0 — Extension scaffolding (pi-driven install)**: pi extension package with a post-install hook that installs `cai` + registers `coreai`; file-based state directory bootstrap; IPC skeleton.
- **Phase 1 — Kernel-only, single Project**: Kernel as sole Manager, `research`→`develop`→`review`→`test` pipeline for one Project's Activities, `cai goal`/`cai status`/`cai activities`.
- **Phase 2 — Real review/test content**: replace simulated gates with actual code review (LLM-driven) and actual test-suite execution, since Task-level and Activity-level feedback routing depends on this being real.
- **Phase 3 — `architecture.md` via Aseel**: implement the live fetch of `https://raw.githubusercontent.com/salehawal/aseel/main/prompt.md` during `research`, follow its instructions to generate `architecture.md`, and handle fetch failure gracefully (see Open Questions).
- **Phase 4 — Manager delegation (PM tier)**: Kernel's 3-active-Project cap, PM assignment at Project-creation time, `SpawnRequest`/approval flow for sub-PMs.
- **Phase 5 — `/autopilot` adoption**: full wiring into the Project/Activity/Task model (adoption creates or attaches to a Project, not just a bare task).
- **Phase 6 — University**: mine review-feedback and test-failure Events specifically (richer signal now that feedback is real, per Phase 2) for skill-gap clustering, naming new skills `skill|<skillname>`.
- **Phase 7 — Compact**: archive completed Activities/Tasks (file moves, not DB deletes) while keeping their sessions listable/openable in `cai projects`, dedupe skills, prune agents.
- **Phase 8 — Hardening**: budget/depth guardrails, notifications, clean uninstall, review/test infinite-loop safeguards (max review/test retry count before escalating to the human — see Open Questions).

---

## 12. Open Questions

- **Worker-Agent concurrency**: is 3 concurrent Tasks per Worker-Agent (carried over from the prior model) actually correct, or should it be different/unspecified for workers versus the Manager's 3-active-Project cap?
- **Review/test loop bound**: what stops an endless `develop ↔ review` or `develop ↔ test` cycle if a Worker-Agent can't resolve the feedback — a max retry count that escalates to the human, or unbounded retries?
- **`architecture.md` notation**: work out the concrete plain-text/Markdown template against the actual Aseel reference material (§9), not assumed in advance — confirm before wiring into automation.
- **Is `architecture.md` per-Activity or per-Project?** Currently scoped per-Activity (§5/§9) since research happens per-Activity — confirm this is intended, versus one architecture doc for the whole Project that all its Activities share.
- **PM's own capacity**: confirmed as 3 active Projects (same as Kernel) — is that actually the intended default, or should PMs have a different cap?
- Is the budget/cost ceiling scoped per Project, per Activity, or globally per `coreai` instance?
- **Aseel fetch failure handling**: if `https://raw.githubusercontent.com/salehawal/aseel/main/prompt.md` is unreachable when a Manager starts `research`, should the Activity block (research retries until fetch succeeds), fail loudly and require human intervention, or fall back to the last successful `aseel-fetch-cache.md`? Currently unspecified — falling back silently risks generating `architecture.md` against a stale spec without anyone noticing.
- Should `/autopilot` adoption write ownership markers into pi's native session files directly, or is registry-only sufficient (per §3)?
- **PM Agent naming**: `agent|<profession>` is specified for Kernel and Worker-Agents, but no convention was given for PM Agents (e.g. `agent|pm`, with what disambiguator when multiple PMs exist)? Needs confirmation.
- **Agent-name disambiguation**: if two Worker-Agents both need the `html` profession concurrently, how are they distinguished in the UI/filesystem (both would otherwise be `agent|html`)? The plan currently assumes a hidden short-id suffix on the underlying record (§9) while `agent|html` remains the *displayed* name — confirm this is acceptable, since two agents showing an identical name in `cai status` could be confusing even if their underlying IDs differ.
- **Profession assignment**: how is a Worker-Agent's profession (`html`, `bash`, `php`, etc.) chosen when it's spawned — inferred from the Task's content/language by the Manager, or drawn from a fixed catalog of supported professions?
- **Opening a completed session in `cai projects`**: does selecting a completed session and pressing `enter` resume it live in `pi` (continuing the conversation) or open it read-only? Not specified — affects whether `pi` even supports resuming a session it considers finished.
