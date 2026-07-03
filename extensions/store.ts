/**
 * Pi CoreAI — File-based State Store (v2)
 *
 * No database. All state is plain files:
 *   - JSON per record: state/<type>/<id>.json
 *   - NDJSON event log: events/events-YYYY-MM-DD.ndjson
 *   - Markdown docs: docs/<activity-id>/plan.md, architecture.md
 *   - Skills: skills/<agent-slug>/<skill-slug>.md
 *
 * At runtime, all records are loaded into in-memory Maps for fast access,
 * and written through on every mutation.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  type AgentData,
  type ProjectData,
  type ActivityData,
  type TaskData,
  type SkillData,
  type SpawnRequestData,
  type EventData,
  type CoreAIConfig,
  type ActivityStatus,
  type TaskStatus,
  DEFAULT_CONFIG,
  generateUuid,
  generateAgentId,
  generateProjectId,
  generateActivityId,
  generateTaskId,
  dateStamp,
  slugify,
  twoWordDirname,
} from './types.js';

const STATE_BASE = path.join(os.homedir(), '.pi', 'extensions', 'pi-coreai');

export class StateStore {
  private baseDir: string;

  // In-memory stores (loaded on startup, written through on mutation)
  agents = new Map<string, AgentData>();
  projects = new Map<string, ProjectData>();
  activities = new Map<string, ActivityData>();
  tasks = new Map<string, TaskData>();
  skills = new Map<string, SkillData>();
  spawnRequests = new Map<string, SpawnRequestData>();
  config: CoreAIConfig = { ...DEFAULT_CONFIG };

  constructor(baseDir?: string) {
    this.baseDir = baseDir || STATE_BASE;
    this.ensureDirs();
    this.loadAll();
    this.ensureKernelAgent();
  }

  // ─── Directory Layout ────────────────────────────────────────────────────

  private ensureDirs(): void {
    const dirs = [
      this.baseDir,
      path.join(this.baseDir, 'state'),
      path.join(this.baseDir, 'state', 'projects'),
      path.join(this.baseDir, 'state', 'activities'),
      path.join(this.baseDir, 'state', 'tasks'),
      path.join(this.baseDir, 'state', 'agents'),
      path.join(this.baseDir, 'state', 'spawn_requests'),
      path.join(this.baseDir, 'state', 'registry'),
      path.join(this.baseDir, 'events'),
      path.join(this.baseDir, 'docs'),
      path.join(this.baseDir, 'skills'),
    ];
    for (const d of dirs) {
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    }
  }

  private stateDir(sub?: string): string {
    if (!sub) return path.join(this.baseDir, 'state');
    return path.join(this.baseDir, 'state', sub);
  }

  private eventsDir(): string {
    return path.join(this.baseDir, 'events');
  }

  private docsDir(activityId: string): string {
    return path.join(this.baseDir, 'docs', activityId);
  }

  /**
   * Resolve the skills storage directory.
   * Use pi's native skill location (~/.pi/agent/skills/) when available,
   * falling back to CoreAI's own skills/ dir.
   */
  private skillsDir(agentSlug?: string): string {
    // Detect pi's skill directory
    const piSkillsDir = path.join(os.homedir(), '.pi', 'agent', 'skills');
    const skillsBase = fs.existsSync(piSkillsDir)
      ? piSkillsDir
      : path.join(this.baseDir, 'skills');

    if (agentSlug) {
      const d = path.join(skillsBase, agentSlug);
      if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
      return d;
    }
    return skillsBase;
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  // ─── Load / Save ─────────────────────────────────────────────────────────

  private loadAll(): void {
    this.loadMap('agents', this.agents);
    this.loadMap('projects', this.projects);
    this.loadMap('activities', this.activities);
    this.loadMap('tasks', this.tasks);
    this.loadMap('spawn_requests', this.spawnRequests);
    this.loadSkills();
    this.loadConfig();
  }

  private loadMap<T>(dir: string, map: Map<string, T>): void {
    const fullPath = this.stateDir(dir);
    if (!fs.existsSync(fullPath)) return;
    const files = fs.readdirSync(fullPath).filter(f => f.endsWith('.json'));
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(fullPath, file), 'utf-8')) as T;
        map.set((data as Record<string, unknown>).id as string, data);
      } catch (err) {
        console.error(`[store] Failed to load ${file}:`, (err as Error).message);
      }
    }
  }

  private writeRecord<T>(dir: string, id: string, data: T): void {
    const fullPath = this.stateDir(dir);
    if (!fs.existsSync(fullPath)) fs.mkdirSync(fullPath, { recursive: true });
    fs.writeFileSync(path.join(fullPath, `${id}.json`), JSON.stringify(data, null, 2), 'utf-8');
  }

  private deleteRecord(dir: string, id: string): void {
    const filePath = path.join(this.stateDir(dir), `${id}.json`);
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }

  // ─── Skills (loaded from skills/ directory) ───────────────────────────────

  private loadSkills(): void {
    this.skills.clear();
    const skillsBase = this.skillsDir();
    if (!fs.existsSync(skillsBase)) return;
    const agentDirs = fs.readdirSync(skillsBase);
    for (const agentDir of agentDirs) {
      const agentPath = path.join(skillsBase, agentDir);
      if (!fs.statSync(agentPath).isDirectory()) continue;
      const skillFiles = fs.readdirSync(agentPath).filter(f => f.endsWith('.md'));
      for (const file of skillFiles) {
        try {
          const content = fs.readFileSync(path.join(agentPath, file), 'utf-8');
          const name = file.replace(/\.md$/, '');
          const firstLine = content.split('\n')[0] || '';
          const topic = firstLine.replace(/^#\s*/, '').trim() || name;
          const skill: SkillData = {
            id: `skill-${slugify(name)}`,
            name: `skill|${name}`,
            agentSlug: agentDir || null,
            topic,
            source: content.includes('failure') ? 'failure-derived' : 'research',
            content,
            createdAt: fs.statSync(path.join(agentPath, file)).birthtimeMs,
          };
          this.skills.set(skill.id, skill);
        } catch { /* skip unreadable */ }
      }
    }
  }

  writeSkill(name: string, content: string, agentSlug: string | null = null): SkillData {
    const skillName = name.startsWith('skill|') ? name : `skill|${name}`;
    const slug = slugify(name.replace('skill|', ''));
    const id = `skill-${slug}`;
    const dir = this.skillsDir(agentSlug || '_common');
    const filePath = path.join(dir, `${slug}.md`);
    fs.writeFileSync(filePath, content, 'utf-8');

    const skill: SkillData = {
      id,
      name: skillName,
      agentSlug: agentSlug || null,
      topic: name,
      source: content.includes('failure') ? 'failure-derived' : 'research',
      content,
      createdAt: Date.now(),
    };
    this.skills.set(id, skill);
    return skill;
  }

  // ─── Config ──────────────────────────────────────────────────────────────

  private loadConfig(): void {
    const cfgPath = path.join(this.baseDir, 'state', 'config.json');
    if (fs.existsSync(cfgPath)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
        this.config = { ...DEFAULT_CONFIG, ...loaded };
      } catch { /* use defaults */ }
    } else {
      this.config = { ...DEFAULT_CONFIG };
      this.saveConfig();
    }
  }

  private saveConfig(): void {
    fs.writeFileSync(path.join(this.baseDir, 'state', 'config.json'), JSON.stringify(this.config, null, 2), 'utf-8');
  }

  getConfig(): CoreAIConfig {
    return { ...this.config };
  }

  setConfig(key: string, value: unknown): void {
    (this.config as Record<string, unknown>)[key] = value;
    this.saveConfig();
  }

  // ─── Kernel Agent (always exists) ────────────────────────────────────────

  private ensureKernelAgent(): void {
    const maxSessions = this.config.maxActiveSessions;
    const existing = Array.from(this.agents.values()).find(a => a.role === 'kernel');
    if (existing) {
      // Update kernel capacity to match current config
      if (existing.capacity !== maxSessions) {
        existing.capacity = maxSessions;
        this.writeRecord('agents', existing.id, existing);
      }
      return;
    }
    const kernel: AgentData = {
      id: 'agent|kernel',
      name: 'agent|kernel',
      role: 'kernel',
      piObjectId: null,
      parentId: null,
      capacity: maxSessions,
      managingProjectIds: [],
      currentTaskIds: [],
      ownershipMarkerType: 'registry',
      status: 'active',
      successRate: 0,
      avgDurationMs: 0,
      tokensUsed: 0,
      cost: 0,
      createdAt: Date.now(),
    };
    this.agents.set(kernel.id, kernel);
    this.writeRecord('agents', kernel.id, kernel);
  }

  getKernelAgent(): AgentData | undefined {
    return this.getAgent('agent|kernel');
  }

  // ─── Agents ──────────────────────────────────────────────────────────────

  createAgent(name: string, role: AgentData['role'], parentId: string | null, capacity: number = 3): AgentData {
    const id = generateAgentId();
    const agent: AgentData = {
      id,
      name,
      role,
      piObjectId: null,
      parentId,
      capacity,
      managingProjectIds: [],
      currentTaskIds: [],
      ownershipMarkerType: 'registry',
      status: 'idle',
      successRate: 0,
      avgDurationMs: 0,
      tokensUsed: 0,
      cost: 0,
      createdAt: Date.now(),
    };
    this.agents.set(id, agent);
    this.writeRecord('agents', id, agent);
    return agent;
  }

  getAgent(id: string): AgentData | undefined {
    return this.agents.get(id);
  }

  getAllAgents(): AgentData[] {
    return Array.from(this.agents.values());
  }

  getAgentsByRole(role: AgentData['role']): AgentData[] {
    return Array.from(this.agents.values()).filter(a => a.role === role);
  }

  getChildAgents(parentId: string): AgentData[] {
    return Array.from(this.agents.values()).filter(a => a.parentId === parentId);
  }

  updateAgent(id: string, updates: Partial<AgentData>): boolean {
    const agent = this.agents.get(id);
    if (!agent) return false;
    Object.assign(agent, updates);
    this.writeRecord('agents', id, agent);
    return true;
  }

  deleteAgent(id: string): boolean {
    const existed = this.agents.has(id);
    this.agents.delete(id);
    this.deleteRecord('agents', id);
    return existed;
  }

  // ─── Projects ────────────────────────────────────────────────────────────

  /** Expand ~/ to user home dir */
  private resolveHome(p: string): string {
    if (p.startsWith('~/')) {
      return path.join(os.homedir(), p.slice(2));
    }
    return p;
  }

  createProject(description: string, managerAgentId: string, dirname?: string): ProjectData {
    const id = generateProjectId(description);
    const dirName = dirname || twoWordDirname(description);
    const wsDir = this.resolveHome(this.config.workspaceDir || '~/workstation');
    const projectDir = path.join(wsDir, dirName);

    // Workspace directory is created later by processRefineProject
    // (AI generates the folder name in background)

    const project: ProjectData = {
      id,
      description,
      status: 'active',
      managerAgentId,
      workspacePath: projectDir,
      dirname: dirName,
      activityIds: [],
      linkedSessionIds: [],
      createdAt: Date.now(),
      completedAt: null,
    };
    this.projects.set(id, project);
    this.writeRecord('projects', id, project);
    // Register the project with the manager
    const manager = this.agents.get(managerAgentId);
    if (manager) {
      manager.managingProjectIds.push(id);
      this.writeRecord('agents', managerAgentId, manager);
    }
    return project;
  }

  getProject(id: string): ProjectData | undefined {
    return this.projects.get(id);
  }

  getWorkspaceDir(): string {
    return this.resolveHome(this.config.workspaceDir || '~/workstation');
  }

  getAllProjects(): ProjectData[] {
    return Array.from(this.projects.values());
  }

  getProjectsByManager(agentId: string): ProjectData[] {
    return Array.from(this.projects.values()).filter(p => p.managerAgentId === agentId);
  }

  updateProject(id: string, updates: Partial<ProjectData>): boolean {
    const project = this.projects.get(id);
    if (!project) return false;
    Object.assign(project, updates);
    this.writeRecord('projects', id, project);
    return true;
  }

  linkSessionToProject(projectId: string, sessionId: string): void {
    const project = this.projects.get(projectId);
    if (project && !project.linkedSessionIds.includes(sessionId)) {
      project.linkedSessionIds.push(sessionId);
      this.writeRecord('projects', projectId, project);
    }
  }

  // ─── Activities ──────────────────────────────────────────────────────────

  createActivity(projectId: string, title: string): ActivityData {
    const id = generateActivityId(title);
    const activity: ActivityData = {
      id,
      projectId,
      title,
      status: 'pending',
      planPath: null,
      architecturePath: null,
      taskIds: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.activities.set(id, activity);
    this.writeRecord('activities', id, activity);
    // Link to project
    const project = this.projects.get(projectId);
    if (project) {
      project.activityIds.push(id);
      this.writeRecord('projects', projectId, project);
    }
    // Create docs directory
    const docsDir = this.docsDir(id);
    if (!fs.existsSync(docsDir)) fs.mkdirSync(docsDir, { recursive: true });
    return activity;
  }

  getActivity(id: string): ActivityData | undefined {
    return this.activities.get(id);
  }

  getActivitiesByProject(projectId: string): ActivityData[] {
    return Array.from(this.activities.values()).filter(a => a.projectId === projectId);
  }

  updateActivity(id: string, updates: Partial<ActivityData>): boolean {
    const activity = this.activities.get(id);
    if (!activity) return false;
    Object.assign(activity, updates, { updatedAt: Date.now() });
    this.writeRecord('activities', id, activity);
    return true;
  }

  writePlanMd(activityId: string, content: string): string {
    const dir = this.docsDir(activityId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'plan.md');
    fs.writeFileSync(filePath, content, 'utf-8');
    this.updateActivity(activityId, { planPath: filePath } as Partial<ActivityData>);
    return filePath;
  }

  writeArchitectureMd(activityId: string, content: string): string {
    const dir = this.docsDir(activityId);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'architecture.md');
    fs.writeFileSync(filePath, content, 'utf-8');
    this.updateActivity(activityId, { architecturePath: filePath } as Partial<ActivityData>);
    return filePath;
  }

  // ─── Tasks ───────────────────────────────────────────────────────────────

  createTask(activityId: string, projectId: string, title: string, description: string, model?: string): TaskData {
    const id = generateTaskId(title);
    const task: TaskData = {
      id,
      activityId,
      projectId,
      title,
      description,
      status: 'pending',
      assignedAgentId: null,
      model: model || null,
      attemptCount: 0,
      reviewFeedback: [],
      testFeedback: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
    };
    this.tasks.set(id, task);
    this.writeRecord('tasks', id, task);
    // Link to activity
    const activity = this.activities.get(activityId);
    if (activity) {
      activity.taskIds.push(id);
      this.writeRecord('activities', activityId, activity);
    }
    return task;
  }

  getTask(id: string): TaskData | undefined {
    return this.tasks.get(id);
  }

  getTasksByActivity(activityId: string): TaskData[] {
    return Array.from(this.tasks.values()).filter(t => t.activityId === activityId);
  }

  getTasksByProject(projectId: string): TaskData[] {
    return Array.from(this.tasks.values()).filter(t => t.projectId === projectId);
  }

  getTasksByStatus(status: TaskStatus): TaskData[] {
    return Array.from(this.tasks.values()).filter(t => t.status === status);
  }

  getTasksByAgent(agentId: string): TaskData[] {
    return Array.from(this.tasks.values()).filter(t => t.assignedAgentId === agentId);
  }

  getAllTasks(): TaskData[] {
    return Array.from(this.tasks.values());
  }

  updateTask(id: string, updates: Partial<TaskData>): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    Object.assign(task, updates, { updatedAt: Date.now() });
    this.writeRecord('tasks', id, task);
    return true;
  }

  deleteTask(id: string): boolean {
    const task = this.tasks.get(id);
    if (task) {
      const activity = this.activities.get(task.activityId);
      if (activity) {
        activity.taskIds = activity.taskIds.filter(ti => ti !== id);
        this.writeRecord('activities', task.activityId, activity);
      }
    }
    this.tasks.delete(id);
    this.deleteRecord('tasks', id);
    return true;
  }

  // ─── Spawn Requests ─────────────────────────────────────────────────────

  createSpawnRequest(requestingPmId: string, proposedChildName: string, reason: string): SpawnRequestData {
    const id = `sr-${generateUuid().slice(0, 8)}`;
    const sr: SpawnRequestData = {
      id,
      requestingPmId,
      proposedChildName,
      reason,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      createdAt: Date.now(),
    };
    this.spawnRequests.set(id, sr);
    this.writeRecord('spawn_requests', id, sr);
    return sr;
  }

  getSpawnRequest(id: string): SpawnRequestData | undefined {
    return this.spawnRequests.get(id);
  }

  getPendingSpawnRequests(): SpawnRequestData[] {
    return Array.from(this.spawnRequests.values()).filter(sr => sr.status === 'pending');
  }

  getAllSpawnRequests(): SpawnRequestData[] {
    return Array.from(this.spawnRequests.values());
  }

  updateSpawnRequest(id: string, updates: Partial<SpawnRequestData>): boolean {
    const sr = this.spawnRequests.get(id);
    if (!sr) return false;
    Object.assign(sr, updates);
    this.writeRecord('spawn_requests', id, sr);
    return true;
  }

  // ─── Events (NDJSON log) ─────────────────────────────────────────────────

  appendEvent(event: EventData): void {
    const eventFile = path.join(this.eventsDir(), `events-${dateStamp()}.ndjson`);
    const line = JSON.stringify(event) + '\n';
    fs.appendFileSync(eventFile, line, 'utf-8');
  }

  getRecentEvents(limit: number = 50): EventData[] {
    const events: EventData[] = [];
    const files = fs.readdirSync(this.eventsDir())
      .filter(f => f.startsWith('events-') && f.endsWith('.ndjson'))
      .sort()
      .reverse();

    for (const file of files) {
      if (events.length >= limit) break;
      try {
        const content = fs.readFileSync(path.join(this.eventsDir(), file), 'utf-8');
        const lines = content.trim().split('\n').filter(Boolean).reverse();
        for (const line of lines) {
          if (events.length >= limit) break;
          try {
            events.push(JSON.parse(line) as EventData);
          } catch { /* skip malformed */ }
        }
      } catch { /* skip unreadable */ }
    }

    return events;
  }

  getEventsByProject(projectId: string, limit: number = 50): EventData[] {
    return this.getRecentEvents(200).filter(e => e.projectId === projectId).slice(0, limit);
  }

  getEventsByActivity(activityId: string, limit: number = 50): EventData[] {
    return this.getRecentEvents(200).filter(e => e.activityId === activityId).slice(0, limit);
  }

  // ─── Ownership Registry ──────────────────────────────────────────────────

  writeRegistry(piObjectId: string, metadata: Record<string, unknown>): void {
    fs.writeFileSync(
      path.join(this.stateDir('registry'), `${piObjectId}.json`),
      JSON.stringify(metadata, null, 2),
      'utf-8',
    );
  }

  readRegistry(piObjectId: string): Record<string, unknown> | null {
    const filePath = path.join(this.stateDir('registry'), `${piObjectId}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    } catch { return null; }
  }

  // ─── Aseel Reference ─────────────────────────────────────────────────────

  readAseelReference(): string | null {
    const filePath = path.join(this.baseDir, 'state', 'aseel_reference.txt');
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf-8').trim();
  }

  writeAseelReference(content: string): void {
    fs.writeFileSync(path.join(this.baseDir, 'state', 'aseel_reference.txt'), content, 'utf-8');
  }

  // ─── Cleanup ─────────────────────────────────────────────────────────────

  close(): void {
    // In file-based mode, nothing needs explicit closing.
    // All state is persisted on each write.
  }
}
