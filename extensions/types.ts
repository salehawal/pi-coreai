/**
 * Pi CoreAI — Core type definitions for the multi-agent orchestration system.
 *
 * Aligned with the plan: each entity maps to the spec in §9 Data Model.
 * Agent / Session / Skill wrap real pi objects (§3 Ownership Model).
 * Task, SpawnRequest, Activity, Goal are CoreAI-native concepts.
 */

// ─── Agent (wraps a real pi agent) ─────────────────────────────────────────

export interface AgentStats {
  successRate: number;       // 0–1
  avgDurationMs: number;
  tokensUsed: number;
  cost: number;
}

export interface AgentData {
  id: string;
  piObjectId: string;
  type: 'kernel' | 'pm' | 'worker';
  parentId: string | null;         // null for kernel
  sessionCapacity: 3;              // fixed per plan
  currentSessionCount: number;
  ownershipMarkerType: 'tag' | 'registry';
  adoptedVia: 'created-by-coreai' | 'autopilot-adoption';
  status: 'active' | 'idle' | 'busy';
  stats: AgentStats;
  createdAt: number;
}

// ─── Session (wraps a real pi session) ─────────────────────────────────────

export interface SessionData {
  id: string;
  piObjectId: string;
  agentId: string;                 // owning agent
  taskId: string | null;
  ownershipMarkerType: 'tag' | 'registry';
  stage: 'in-progress' | 'review' | 'test';
  startedAt: number;
  endedAt: number | null;
  transcriptPath: string | null;
}

// ─── Skill (wraps a real pi skill file) ────────────────────────────────────

export interface SkillData {
  id: string;
  piObjectId: string | null;
  agentId: string | null;
  ownershipMarkerType: 'tag' | 'registry';
  topic: string;
  source: 'research' | 'failure-derived';
  content: string;
  createdAt: number;
}

// ─── Task (CoreAI-native) ─────────────────────────────────────────────────

export type TaskStatus =
  | 'pending'
  | 'assigned'
  | 'in-progress'
  | 'review'
  | 'test'
  | 'failed-review'
  | 'failed-test'
  | 'done';

export interface TaskData {
  id: string;
  goalId: string;
  title: string;
  description: string;
  status: TaskStatus;
  assignedAgentId: string | null;
  attemptCount: number;
  dependencies: string[];
  reviewResult: string | null;
  testResult: string | null;
  createdAt: number;
  completedAt: number | null;
}

// ─── SpawnRequest (CoreAI-native) ──────────────────────────────────────────

export interface SpawnRequestData {
  id: string;
  requestingPmId: string;
  proposedChildType: 'pm' | 'worker';
  reason: string;                  // load detail
  status: 'pending' | 'approved' | 'denied';
  decidedBy: string | null;        // kernel id
  decidedAt: number | null;
  createdAt: number;
}

// ─── Activity (CoreAI-native event log) ────────────────────────────────────

export type ActivityType =
  | 'assigned'
  | 'review-pass'
  | 'review-fail'
  | 'test-pass'
  | 'test-fail'
  | 'spawn-request'
  | 'spawn-approved'
  | 'spawn-denied'
  | 'autopilot-adopted'
  | 'goal-created'
  | 'session-created'
  | 'pm-spawned'
  | 'task-done'
  | string; // allow extensibility

export interface ActivityData {
  id: string;
  timestamp: number;
  actorAgentId: string;
  sessionId: string | null;
  taskId: string | null;
  type: ActivityType;
  message: string;
}

// ─── Goal (CoreAI-native) ─────────────────────────────────────────────────

export interface GoalData {
  id: string;
  description: string;
  status: 'active' | 'completed' | 'failed';
  createdAt: number;
  taskIds: string[];
}

// ─── Config (CoreAI-native) ───────────────────────────────────────────────

export interface CoreAIConfig {
  budgetCapTokens: number;
  budgetCapCost: number;
  approvalPolicy: 'automatic-first-three' | 'always-ask';
  reviewStrictness: 'standard' | 'strict';
  testStrictness: 'standard' | 'strict';
  retryCapPerTask: number;
}

export const DEFAULT_CONFIG: CoreAIConfig = {
  budgetCapTokens: 1_000_000,
  budgetCapCost: 100,
  approvalPolicy: 'automatic-first-three',
  reviewStrictness: 'standard',
  testStrictness: 'standard',
  retryCapPerTask: 3,
};

// ─── Utilities ─────────────────────────────────────────────────────────────

export function generateId(): string {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yy = String(now.getFullYear()).slice(-2);
  const hh = String(now.getHours()).padStart(2, '0');
  const min = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${dd}${mm}${yy}${hh}${min}${ss}`;
}

export function generateUuid(): string {
  // Simple UUID v4
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
