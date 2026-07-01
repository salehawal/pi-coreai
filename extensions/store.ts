/**
 * Pi CoreAI — SQLite-backed state store.
 *
 * All CoreAI-specific state (tasks, activities, hierarchy metadata, spawn
 * requests, goals, config) lives in a dedicated CoreAI folder inside pi's
 * extension directory structure — namespaced, additive, fully removable.
 *
 * Storage: SQLite via better-sqlite3 for structured/queryable data.
 * Flat files for transcripts and skill-note content.
 */

import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type AgentData,
  type SessionData,
  type SkillData,
  type TaskData,
  type SpawnRequestData,
  type ActivityData,
  type GoalData,
  type CoreAIConfig,
  type TaskStatus,
  DEFAULT_CONFIG,
  generateUuid,
} from './types.js';

const STATE_DIR_REL = path.join('.pi', 'extensions', 'pi-coreai');
const DB_FILE = 'coreai.db';

export class StateStore {
  private db: Database.Database;
  private stateDir: string;

  constructor(cwd: string) {
    this.stateDir = path.join(cwd, STATE_DIR_REL);
    this.ensureDir();
    this.db = new Database(path.join(this.stateDir, DB_FILE));
    this.db.pragma('journal_mode = WAL');
    this.initSchema();
  }

  // ─── Schema ──────────────────────────────────────────────────────────────

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        pi_object_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('kernel','pm','worker')),
        parent_id TEXT,
        session_capacity INTEGER NOT NULL DEFAULT 3,
        current_session_count INTEGER NOT NULL DEFAULT 0,
        ownership_marker_type TEXT NOT NULL DEFAULT 'registry',
        adopted_via TEXT NOT NULL DEFAULT 'created-by-coreai',
        status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('active','idle','busy')),
        success_rate REAL NOT NULL DEFAULT 0,
        avg_duration_ms INTEGER NOT NULL DEFAULT 0,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        cost REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        pi_object_id TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        task_id TEXT,
        ownership_marker_type TEXT NOT NULL DEFAULT 'registry',
        stage TEXT NOT NULL DEFAULT 'in-progress' CHECK(stage IN ('in-progress','review','test')),
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        transcript_path TEXT
      );

      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        pi_object_id TEXT,
        agent_id TEXT REFERENCES agents(id),
        ownership_marker_type TEXT NOT NULL DEFAULT 'registry',
        topic TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('research','failure-derived')),
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL REFERENCES goals(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','assigned','in-progress','review','test','failed-review','failed-test','done')),
        assigned_agent_id TEXT REFERENCES agents(id),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        dependencies TEXT NOT NULL DEFAULT '[]',
        review_result TEXT,
        test_result TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS spawn_requests (
        id TEXT PRIMARY KEY,
        requesting_pm_id TEXT NOT NULL REFERENCES agents(id),
        proposed_child_type TEXT NOT NULL CHECK(proposed_child_type IN ('pm','worker')),
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied')),
        decided_by TEXT REFERENCES agents(id),
        decided_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activities (
        id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        actor_agent_id TEXT NOT NULL REFERENCES agents(id),
        session_id TEXT REFERENCES sessions(id),
        task_id TEXT REFERENCES tasks(id),
        type TEXT NOT NULL,
        message TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','failed')),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS goal_tasks (
        goal_id TEXT NOT NULL REFERENCES goals(id),
        task_id TEXT NOT NULL REFERENCES tasks(id),
        PRIMARY KEY (goal_id, task_id)
      );

      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Ensure kernel agent exists
    this.ensureKernelAgent();
    // Ensure default config
    this.ensureConfig();
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  ensureDir(): void {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true });
    }
  }

  getStateDir(): string {
    return this.stateDir;
  }

  getUniversityDir(): string {
    const dir = path.join(this.stateDir, 'university', 'research');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getSkillsDir(): string {
    const dir = path.join(this.stateDir, 'university', 'skills');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private now(): number {
    return Date.now();
  }

  // ─── Kernel Agent ────────────────────────────────────────────────────────

  ensureKernelAgent(): AgentData {
    const existing = this.db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get() as AgentData | undefined;
    if (existing) return existing;
    const id = `kernel-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO agents (id, pi_object_id, type, parent_id, session_capacity, current_session_count,
        ownership_marker_type, adopted_via, status, success_rate, avg_duration_ms, tokens_used, cost, created_at)
      VALUES (?, ?, 'kernel', NULL, 3, 0, 'registry', 'created-by-coreai', 'active', 0, 0, 0, 0, ?)
    `).run(id, id, this.now());
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentData;
  }

  getKernelAgent(): AgentData | undefined {
    return this.db.prepare("SELECT * FROM agents WHERE type = 'kernel'").get() as AgentData | undefined;
  }

  // ─── Agents ──────────────────────────────────────────────────────────────

  createAgent(type: 'kernel' | 'pm' | 'worker', parentId: string | null, adoptedVia: 'created-by-coreai' | 'autopilot-adoption'): AgentData {
    const id = `agent-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO agents (id, pi_object_id, type, parent_id, session_capacity, current_session_count,
        ownership_marker_type, adopted_via, status, success_rate, avg_duration_ms, tokens_used, cost, created_at)
      VALUES (?, ?, ?, ?, 3, 0, 'registry', ?, 'idle', 0, 0, 0, 0, ?)
    `).run(id, id, type, parentId, adoptedVia, this.now());
    return this.getAgent(id)!;
  }

  getAgent(id: string): AgentData | undefined {
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentData | undefined;
  }

  getAllAgents(): AgentData[] {
    return this.db.prepare('SELECT * FROM agents ORDER BY created_at').all() as AgentData[];
  }

  getAgentsByType(type: string): AgentData[] {
    return this.db.prepare('SELECT * FROM agents WHERE type = ? ORDER BY created_at').all(type) as AgentData[];
  }

  getAgentsByParent(parentId: string): AgentData[] {
    return this.db.prepare('SELECT * FROM agents WHERE parent_id = ? ORDER BY created_at').all(parentId) as AgentData[];
  }

  updateAgent(id: string, updates: Partial<AgentData>): boolean {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [key, val] of Object.entries(updates)) {
      // Map camelCase to snake_case
      const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      if (col === 'stats') {
        const s = val as AgentData['stats'];
        sets.push('success_rate = ?, avg_duration_ms = ?, tokens_used = ?, cost = ?');
        vals.push(s.successRate, s.avgDurationMs, s.tokensUsed, s.cost);
      } else {
        sets.push(`${col} = ?`);
        vals.push(val);
      }
    }
    if (sets.length === 0) return false;
    vals.push(id);
    const result = this.db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return result.changes > 0;
  }

  deleteAgent(id: string): boolean {
    const result = this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    return result.changes > 0;
  }

  // ─── Sessions ────────────────────────────────────────────────────────────

  createSession(piObjectId: string, agentId: string): SessionData {
    const id = `session-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO sessions (id, pi_object_id, agent_id, ownership_marker_type, stage, started_at)
      VALUES (?, ?, ?, 'registry', 'in-progress', ?)
    `).run(id, piObjectId, agentId, this.now());
    // Update agent session count
    this.db.prepare('UPDATE agents SET current_session_count = current_session_count + 1 WHERE id = ?').run(agentId);
    return this.getSession(id)!;
  }

  getSession(id: string): SessionData | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionData | undefined;
  }

  getSessionsByAgent(agentId: string): SessionData[] {
    return this.db.prepare('SELECT * FROM sessions WHERE agent_id = ? ORDER BY started_at').all(agentId) as SessionData[];
  }

  getActiveSessions(): SessionData[] {
    return this.db.prepare("SELECT * FROM sessions WHERE ended_at IS NULL ORDER BY started_at").all() as SessionData[];
  }

  getCompletedSessions(): SessionData[] {
    return this.db.prepare("SELECT * FROM sessions WHERE ended_at IS NOT NULL ORDER BY started_at DESC").all() as SessionData[];
  }

  getAllSessions(): SessionData[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY started_at DESC').all() as SessionData[];
  }

  updateSession(id: string, updates: Partial<SessionData>): boolean {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [key, val] of Object.entries(updates)) {
      const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      sets.push(`${col} = ?`);
      vals.push(val);
    }
    if (sets.length === 0) return false;
    vals.push(id);
    const result = this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return result.changes > 0;
  }

  endSession(id: string): boolean {
    return this.updateSession(id, { endedAt: this.now() } as Partial<SessionData>);
  }

  // ─── Skills ──────────────────────────────────────────────────────────────

  createSkill(topic: string, source: 'research' | 'failure-derived', content: string, agentId: string | null = null): SkillData {
    const id = `skill-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO skills (id, pi_object_id, agent_id, ownership_marker_type, topic, source, content, created_at)
      VALUES (?, ?, ?, 'registry', ?, ?, ?, ?)
    `).run(id, id, agentId, topic, source, content, this.now());
    // Write skill markdown file
    this.writeSkillMarkdown(topic, content);
    return this.getSkill(id)!;
  }

  getSkill(id: string): SkillData | undefined {
    return this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as SkillData | undefined;
  }

  getAllSkills(): SkillData[] {
    return this.db.prepare('SELECT * FROM skills ORDER BY created_at DESC').all() as SkillData[];
  }

  updateSkill(id: string, updates: Partial<SkillData>): boolean {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [key, val] of Object.entries(updates)) {
      const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      sets.push(`${col} = ?`);
      vals.push(val);
    }
    if (sets.length === 0) return false;
    vals.push(id);
    const result = this.db.prepare(`UPDATE skills SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return result.changes > 0;
  }

  // ─── Tasks ───────────────────────────────────────────────────────────────

  createTask(goalId: string, title: string, description: string, dependencies: string[] = []): TaskData {
    const id = `task-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO tasks (id, goal_id, title, description, status, assigned_agent_id, attempt_count,
        dependencies, review_result, test_result, created_at)
      VALUES (?, ?, ?, ?, 'pending', NULL, 0, ?, NULL, NULL, ?)
    `).run(id, goalId, title, description, JSON.stringify(dependencies), this.now());
    // Link to goal
    this.db.prepare('INSERT OR IGNORE INTO goal_tasks (goal_id, task_id) VALUES (?, ?)').run(goalId, id);
    return this.getTask(id)!;
  }

  getTask(id: string): TaskData | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      ...row,
      dependencies: typeof row.dependencies === 'string' ? JSON.parse(row.dependencies) : row.dependencies,
    } as TaskData;
  }

  getTasksByGoal(goalId: string): TaskData[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE goal_id = ? ORDER BY created_at').all(goalId) as Record<string, unknown>[];
    return rows.map(r => ({
      ...r,
      dependencies: typeof r.dependencies === 'string' ? JSON.parse(r.dependencies) : r.dependencies,
    })) as TaskData[];
  }

  getTasksByStatus(status: TaskStatus): TaskData[] {
    const rows = this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at').all(status) as Record<string, unknown>[];
    return rows.map(r => ({
      ...r,
      dependencies: typeof r.dependencies === 'string' ? JSON.parse(r.dependencies) : r.dependencies,
    })) as TaskData[];
  }

  getAllTasks(): TaskData[] {
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY created_at').all() as Record<string, unknown>[];
    return rows.map(r => ({
      ...r,
      dependencies: typeof r.dependencies === 'string' ? JSON.parse(r.dependencies) : r.dependencies,
    })) as TaskData[];
  }

  updateTask(id: string, updates: Partial<TaskData>): boolean {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [key, val] of Object.entries(updates)) {
      if (key === 'dependencies') {
        sets.push('dependencies = ?');
        vals.push(JSON.stringify(val));
      } else {
        const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
        sets.push(`${col} = ?`);
        vals.push(val);
      }
    }
    if (sets.length === 0) return false;
    vals.push(id);
    const result = this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return result.changes > 0;
  }

  deleteTask(id: string): boolean {
    this.db.prepare('DELETE FROM goal_tasks WHERE task_id = ?').run(id);
    const result = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return result.changes > 0;
  }

  // ─── Goals ───────────────────────────────────────────────────────────────

  createGoal(description: string): GoalData {
    const id = `goal-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO goals (id, description, status, created_at)
      VALUES (?, ?, 'active', ?)
    `).run(id, description, this.now());
    return this.getGoal(id)!;
  }

  getGoal(id: string): GoalData | undefined {
    const goal = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as GoalData | undefined;
    if (!goal) return undefined;
    const tasks = this.db.prepare('SELECT task_id FROM goal_tasks WHERE goal_id = ?').all(id) as { task_id: string }[];
    return { ...goal, taskIds: tasks.map(t => t.task_id) };
  }

  getAllGoals(): GoalData[] {
    const goals = this.db.prepare('SELECT * FROM goals ORDER BY created_at DESC').all() as GoalData[];
    return goals.map(g => {
      const tasks = this.db.prepare('SELECT task_id FROM goal_tasks WHERE goal_id = ?').all(g.id) as { task_id: string }[];
      return { ...g, taskIds: tasks.map(t => t.task_id) };
    });
  }

  updateGoal(id: string, updates: Partial<GoalData>): boolean {
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [key, val] of Object.entries(updates)) {
      if (key === 'taskIds') continue; // handled via goal_tasks table
      const col = key.replace(/([A-Z])/g, '_$1').toLowerCase();
      sets.push(`${col} = ?`);
      vals.push(val);
    }
    if (sets.length === 0) return false;
    vals.push(id);
    const result = this.db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return result.changes > 0;
  }

  // ─── Spawn Requests ──────────────────────────────────────────────────────

  createSpawnRequest(requestingPmId: string, proposedChildType: 'pm' | 'worker', reason: string): SpawnRequestData {
    const id = `sr-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO spawn_requests (id, requesting_pm_id, proposed_child_type, reason, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?)
    `).run(id, requestingPmId, proposedChildType, reason, this.now());
    return this.getSpawnRequest(id)!;
  }

  getSpawnRequest(id: string): SpawnRequestData | undefined {
    return this.db.prepare('SELECT * FROM spawn_requests WHERE id = ?').get(id) as SpawnRequestData | undefined;
  }

  getPendingSpawnRequests(): SpawnRequestData[] {
    return this.db.prepare("SELECT * FROM spawn_requests WHERE status = 'pending' ORDER BY created_at").all() as SpawnRequestData[];
  }

  getAllSpawnRequests(): SpawnRequestData[] {
    return this.db.prepare('SELECT * FROM spawn_requests ORDER BY created_at DESC').all() as SpawnRequestData[];
  }

  approveSpawnRequest(id: string, decidedBy: string): boolean {
    const result = this.db.prepare(`
      UPDATE spawn_requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'
    `).run(decidedBy, this.now(), id);
    return result.changes > 0;
  }

  denySpawnRequest(id: string, decidedBy: string): boolean {
    const result = this.db.prepare(`
      UPDATE spawn_requests SET status = 'denied', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'
    `).run(decidedBy, this.now(), id);
    return result.changes > 0;
  }

  // ─── Activities (event log) ──────────────────────────────────────────────

  appendActivity(actorAgentId: string, type: string, message: string, sessionId: string | null = null, taskId: string | null = null): ActivityData {
    const id = `act-${generateUuid()}`;
    this.db.prepare(`
      INSERT INTO activities (id, timestamp, actor_agent_id, session_id, task_id, type, message)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, this.now(), actorAgentId, sessionId, taskId, type, message);
    return this.getActivity(id)!;
  }

  getActivity(id: string): ActivityData | undefined {
    return this.db.prepare('SELECT * FROM activities WHERE id = ?').get(id) as ActivityData | undefined;
  }

  getRecentActivities(limit: number = 50): ActivityData[] {
    return this.db.prepare('SELECT * FROM activities ORDER BY timestamp DESC LIMIT ?').all(limit) as ActivityData[];
  }

  getActivitiesBySession(sessionId: string): ActivityData[] {
    return this.db.prepare('SELECT * FROM activities WHERE session_id = ? ORDER BY timestamp').all(sessionId) as ActivityData[];
  }

  getActivitiesByTask(taskId: string): ActivityData[] {
    return this.db.prepare('SELECT * FROM activities WHERE task_id = ? ORDER BY timestamp').all(taskId) as ActivityData[];
  }

  // ─── Config ──────────────────────────────────────────────────────────────

  ensureConfig(): void {
    for (const [key, val] of Object.entries(DEFAULT_CONFIG)) {
      this.db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)').run(key, JSON.stringify(val));
    }
  }

  getConfig(): CoreAIConfig {
    const rows = this.db.prepare('SELECT key, value FROM config').all() as { key: string; value: string }[];
    const config = { ...DEFAULT_CONFIG };
    for (const row of rows) {
      (config as Record<string, unknown>)[row.key] = JSON.parse(row.value);
    }
    return config;
  }

  setConfig(key: string, value: unknown): boolean {
    const result = this.db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
    return result.changes > 0;
  }

  // ─── Flat File Utilities ─────────────────────────────────────────────────

  writeResearchMarkdown(sessionId: string, content: string): string {
    const dir = this.getUniversityDir();
    const filePath = path.join(dir, `${sessionId}-research.md`);
    fs.writeFileSync(filePath, content, 'utf-8');
    return filePath;
  }

  writeSkillMarkdown(name: string, content: string): string {
    const dir = this.getSkillsDir();
    const filePath = path.join(dir, `${name}.md`);
    fs.writeFileSync(filePath, content, 'utf-8');
    return filePath;
  }

  collectMarkdownFiles(): string[] {
    const files: string[] = [];
    const researchDir = path.join(this.stateDir, 'university', 'research');
    const skillsDir = path.join(this.stateDir, 'university', 'skills');
    for (const dir of [researchDir, skillsDir]) {
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith('.md')) files.push(path.join(dir, f));
        }
      }
    }
    return files;
  }

  // ─── Cleanup ─────────────────────────────────────────────────────────────

  close(): void {
    this.db.close();
  }
}
