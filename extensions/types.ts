/**
 * Pi CoreAI — Core type definitions (v2, file-based)
 *
 * Aligned with the plan §9:
 *   - No database — per-record JSON, NDJSON events, Markdown docs
 *   - Naming: agent|<profession>, skill|<skillname>
 *   - Hierarchy: Project → Activity → Task
 *   - Roles: kernel | pm | worker
 */

// ─── Agent (wraps a real pi agent) ─────────────────────────────────────────
// name follows agent|<profession>: agent|kernel, agent|html, agent|bash, etc.

export type AgentRole = 'kernel' | 'pm' | 'worker';

export interface AgentData {
  id: string;
  /** The human-readable name: agent|kernel, agent|html, agent|bash */
  name: string;
  role: AgentRole;
  /** pi's native object ID if applicable */
  piObjectId: string | null;
  /** null for kernel */
  parentId: string | null;
  /** max active Projects this agent can manage (kernel/pm) or max Tasks (worker) */
  capacity: number;
  /** Project IDs this agent currently manages (for kernel/pm) */
  managingProjectIds: string[];
  /** Task IDs currently assigned (for workers) */
  currentTaskIds: string[];
  ownershipMarkerType: 'tag' | 'registry';
  status: 'active' | 'idle' | 'busy';
  successRate: number;
  avgDurationMs: number;
  tokensUsed: number;
  cost: number;
  createdAt: number;
}

// ─── Project (= a Goal, 1:1) ───────────────────────────────────────────────
// Created by `cai goal "<text>"`.

export type ProjectStatus = 'active' | 'complete';

export interface ProjectData {
  id: string;
  description: string;
  status: ProjectStatus;
  /** Fixed at creation time: the Manager (agent|kernel or a PM) */
  managerAgentId: string;
  /** Workspace directory path for project output files (e.g. ~/workstation/build_calculator) */
  workspacePath: string;
  /** Custom dirname override if user passed --dirname */
  dirname: string;
  activityIds: string[];
  /** Every session (Manager's oversight + every Worker-Agent session) */
  linkedSessionIds: string[];
  createdAt: number;
  completedAt: number | null;
}

// ─── Activity (per major unit of scope within a Project) ────────────────────

export type ActivityStatus =
  | 'pending'
  | 'researching'
  | 'in-progress'
  | 'testing'
  | 'complete';

export interface ActivityData {
  id: string;
  projectId: string;
  title: string;
  status: ActivityStatus;
  /** Pointer to docs/<activity-id>/plan.md */
  planPath: string | null;
  /** Pointer to docs/<activity-id>/architecture.md */
  architecturePath: string | null;
  taskIds: string[];
  createdAt: number;
  updatedAt: number;
}

// ─── Task (concrete unit of work within an Activity) ────────────────────────

export type TaskStatus =
  | 'pending'
  | 'assigned'
  | 'in-progress'
  | 'submitted-for-review'
  | 'changes-requested'
  | 'review-passed'
  | 'reopened-for-test-fix'
  | 'done';

export interface ReviewFeedbackEntry {
  timestamp: number;
  reviewerAgentId: string;
  feedback: string;
  round: number;
}

export interface TaskData {
  id: string;
  activityId: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  /** The Worker-Agent assigned to this task */
  assignedAgentId: string | null;
  /** Override AI model for this task (e.g. 'openrouter/gemini-2.0-flash-001'). Null = use default model */
  model: string | null;
  attemptCount: number;
  /** History of Manager feedback per review loop */
  reviewFeedback: ReviewFeedbackEntry[];
  /** Test feedback if reopened from Activity-level test */
  testFeedback: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

// ─── Skill & Skill Subject (skill|<skillname>, skill-subject|<tech>_<domain>) ─

/**
 * Skill type:
 * - 'skill': General, reusable across projects (e.g. html, css, rest_api)
 * - 'skill-subject': Technology + domain specific (e.g. fastify_ecommerce, react_dashboard)
 */
export type SkillType = 'skill' | 'skill-subject';

export type SkillSource = 'research' | 'failure-derived';

export interface SkillData {
  id: string;
  /** skill|<skillname> or skill-subject|<name> */
  name: string;
  agentSlug: string | null;
  topic: string;
  kind: SkillType;
  /** e.g. 'frontend', 'backend', 'database', 'devops', 'general' */
  category: string;
  /** Keywords for matching/finding this skill */
  keywords: string[];
  /** How many projects/tasks reference this skill */
  usageCount: number;
  /** Project IDs that use this skill (for subjects: specific projects) */
  projectsUsing: string[];
  source: SkillSource;
  content: string;
  createdAt: number;
  updatedAt: number;
}

// ─── SpawnRequest (approval-gated sub-PM) ─────────────────────────────────

export interface SpawnRequestData {
  id: string;
  requestingPmId: string;
  proposedChildName: string;
  reason: string;
  status: 'pending' | 'approved' | 'denied';
  decidedBy: string | null;
  decidedAt: number | null;
  createdAt: number;
}

// ─── Event (append-only, time-ordered — replaces old "Activity" event log) ─

export type EventType =
  | 'project-created'
  | 'activity-research-started'
  | 'task-assigned'
  | 'task-submitted-for-review'
  | 'review-pass'
  | 'review-fail'
  | 'changes-requested'
  | 'test-pass'
  | 'test-fail'
  | 'task-reopened-for-test-fix'
  | 'activity-complete'
  | 'project-complete'
  | 'spawn-request'
  | 'spawn-approved'
  | 'spawn-denied'
  | 'autopilot-adopted'
  | 'pm-assigned'
  | 'worker-spawned'
  | string;

export interface EventData {
  timestamp: number;
  actorAgentId: string;
  projectId: string | null;
  activityId: string | null;
  taskId: string | null;
  type: EventType;
  message: string;
}

// ─── Config ────────────────────────────────────────────────────────────────

export interface CoreAIConfig {
  budgetCapTokens: number;
  budgetCapCost: number;
  approvalPolicy: 'automatic-first-three' | 'always-ask';
  reviewStrictness: 'standard' | 'strict';
  testStrictness: 'standard' | 'strict';
  retryCapPerTask: number;
  /** URL for the Aseel reference (§5a) */
  aseelReferenceUrl: string;
  /** Max active projects (sessions) the kernel/PM can manage at once */
  maxActiveSessions: number;
  /** Max active projects a PM agent can handle */
  pmProjectLimit: number;
  /** Default workspace directory for project output files */
  workspaceDir: string;
  /** Selected pi model for AI calls (e.g. 'openrouter/free', 'google/gemini-3.5-flash') */
  piModel: string;
  /** Tracks the last successfully tested model (for fallback) */
  lastTestedModel: string;
  /** Cached list of available models from pi --list-models */
  availableModels: string[];
  /** Max reconnection attempts per minute (default 20) */
  maxRetriesPerMinute: number;
}

export const DEFAULT_CONFIG: CoreAIConfig = {
  budgetCapTokens: 1_000_000,
  budgetCapCost: 100,
  approvalPolicy: 'automatic-first-three',
  reviewStrictness: 'standard',
  testStrictness: 'standard',
  retryCapPerTask: 3,
  aseelReferenceUrl: 'https://raw.githubusercontent.com/salehawal/aseel/main/prompt.md',
  maxActiveSessions: 6,
  pmProjectLimit: 3,
  workspaceDir: '~/workstation',
  piModel: 'openrouter/free',
  lastTestedModel: '',
  availableModels: [],
  maxRetriesPerMinute: 20,
};

// ─── IPC envelope ──────────────────────────────────────────────────────────

export interface IpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface IpcSuccessResponse {
  jsonrpc: '2.0';
  id: number;
  result: unknown;
}

export interface IpcErrorResponse {
  jsonrpc: '2.0';
  id: number;
  error: { code: number; message: string };
}

export type IpcResponse = IpcSuccessResponse | IpcErrorResponse;

// ─── Utilities ─────────────────────────────────────────────────────────────

export function generateUuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Generate an agent ID: agent-<short-uuid> */
export function generateAgentId(): string {
  return `agent-${generateUuid().slice(0, 8)}`;
}

/** Generate a skill ID: skill-<short-uuid> */
export function generateSkillId(): string {
  return `skill-${generateUuid().slice(0, 8)}`;
}

/** Generate a spawn request ID: sr-<short-uuid> */
export function generateSpawnRequestId(): string {
  return `sr-${generateUuid().slice(0, 8)}`;
}

/** Generate an event log line (we don't use IDs for events — they're NDJSON) */
export function generateEventId(): string {
  return `evt-${generateUuid().slice(0, 8)}`;
}

/** Current date as YYYY-MM-DD for event log rotation */
export function dateStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Extract first 2 words from text as a TitleCase string (for human-readable IDs) */
export function twoWordSummary(text: string): string {
  const cleaned = text.replace(/[:;,.!?()"'\[\]{}]+/g, ' ').trim();
  const words = cleaned.split(/\s+/).filter(w => w.length > 0);
  const firstTwo = words.slice(0, 2);
  if (firstTwo.length === 0) return 'Unknown';
  return firstTwo.map(w => w[0].toUpperCase() + w.slice(1).toLowerCase()).join('');
}

/** Compact timestamp: YYYYMMDDHHMM */
export function timestampCompact(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${y}${m}${day}${h}${min}`;
}

/** Generate a project ID: PR-<Summary>-YYYYMMDDHHMM */
export function generateProjectId(description: string): string {
  return `PR-${twoWordSummary(description)}-${timestampCompact()}`;
}

/** Generate an activity ID: ACT-<Summary>-YYYYMMDDHHMM */
export function generateActivityId(title: string): string {
  return `ACT-${twoWordSummary(title)}-${timestampCompact()}`;
}

/** Generate a task ID: TA-<Summary>-YYYYMMDDHHMM */
export function generateTaskId(title: string): string {
  const summary = twoWordSummary(title);
  return `TA-${summary}-${timestampCompact()}`;
}

/** 
 * Extract 2 significant words from text for directory naming.
 * Filters out common English articles (a, an, the) and returns lowercase words joined with underscore.
 */
export function twoWordDirname(text: string): string {
  const articles = new Set(['a', 'an', 'the']);
  const cleaned = text.replace(/[:;,.!?()"'\[\]{}]+/g, ' ').trim();
  const allWords = cleaned.split(/\s+/).filter(w => w.length > 0);
  // Filter out articles, take first 2 significant words
  const significant = allWords.filter(w => !articles.has(w.toLowerCase()));
  let dirWords: string[];
  if (significant.length >= 2) {
    dirWords = significant.slice(0, 2);
  } else if (significant.length === 1) {
    // Only 1 significant word, pad with next non-article word from original
    const secondWord = allWords.filter(w => w.toLowerCase() !== significant[0].toLowerCase())[0] || 'project';
    dirWords = [significant[0], secondWord];
  } else {
    // No significant words at all (rare edge case)
    dirWords = allWords.length >= 2 ? allWords.slice(0, 2) : ['new', 'project'];
  }
  return dirWords.map(w => w.toLowerCase()).join('_');
}

/** Slugify a string for file/directory names */
export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
