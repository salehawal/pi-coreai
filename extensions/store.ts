/**
 * Pi CoreAI — File-based State Store (v2)
 *
 * No database. All state is plain files:
 *   - JSON per record: state/<type>/<id>.json
 *   - NDJSON event log: events/events-YYYY-MM-DD.ndjson
 *   - Markdown docs: docs/<activity-id>/plan.md, architecture.md   *   - Skills: _skills/<category>/<skill-slug>.md  (general, reusable)
   *   - Skill Subjects: _subjects/<tech>_<domain>.md  (technology+domain specific)
   *   - Legacy: skills/<agent-slug>/<random>.md  (to be deduplicated)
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
  type SkillType,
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
      path.join(this.baseDir, '_skills'),
      path.join(this.baseDir, '_subjects'),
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
   * Resolve the generic skills storage directory (legacy per-agent).
   * Use pi's native skill location (~/.pi/agent/skills/) when available,
   * falling back to CoreAI's own skills/ dir.
   */
  private skillsDir(agentSlug?: string): string {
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

  /**
   * Directory for general, reusable skill files (_skills/<category>/).
   */
  private generalSkillsDir(category: string = 'general'): string {
    const d = path.join(this.baseDir, '_skills', slugify(category));
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    return d;
  }

  /**
   * Directory for skill subject files (_subjects/).
   */
  private skillSubjectsDir(): string {
    const d = path.join(this.baseDir, '_subjects');
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    return d;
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

  // ─── Skills (loaded from _skills/, _subjects/, and legacy skills/ directories) ─

  private loadSkills(): void {
    this.skills.clear();

    // Load from new _skills/ (general, reusable)
    this.loadSkillsFromDir(this.baseDir, '_skills');

    // Load from new _subjects/ (technology+domain specific)
    this.loadSkillsFromDir(this.baseDir, '_subjects', 'skill-subject');

    // NOTE: Legacy skills/ and ~/.pi/agent/skills/ dirs (109k+ files) are NOT loaded
    // during normal startup to avoid memory overflow. They are scanned directly
    // during deduplicateLegacySkills().
  }

  /**
   * Load skill files from a directory, creating SkillData entries.
   */
  private loadSkillsFromDir(base: string, subDir: string, kind: SkillType = 'skill', agentSlug?: string): void {
    const dirPath = subDir === '.' ? base : path.join(base, subDir);
    if (!fs.existsSync(dirPath)) return;
    const entries = fs.readdirSync(dirPath);
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        // Recurse into category subdirectories (_skills/<category>/<file>.md)
        this.loadSkillsFromDir(dirPath, entry, kind, agentSlug);
        continue;
      }
      if (!entry.endsWith('.md')) continue;
      try {
        const content = fs.readFileSync(fullPath, 'utf-8');
        const name = entry.replace(/\.md$/, '');
        const firstLine = content.split('\n')[0] || '';
        const topic = firstLine.replace(/^#\s*/, '').trim() || name;
        const isSubject = kind === 'skill-subject' || subDir === '_subjects';
        const prefix = isSubject ? 'skill-subject|' : 'skill|';
        const id = isSubject ? `skill-subject-${slugify(name)}` : `skill-${slugify(name)}`;

        const skill: SkillData = {
          id,
          name: `${prefix}${name}`,
          agentSlug: agentSlug || null,
          topic,
          kind: isSubject ? 'skill-subject' : 'skill',
          category: isSubject ? 'subject' : (subDir !== '.' && subDir !== '_skills' && subDir !== '_subjects' ? subDir : 'general'),
          keywords: this.extractKeywords(content, topic, name),
          usageCount: 0,
          projectsUsing: [],
          source: content.includes('failure') ? 'failure-derived' : 'research',
          content,
          createdAt: fs.statSync(fullPath).birthtimeMs,
          updatedAt: fs.statSync(fullPath).mtimeMs,
        };
        this.skills.set(id, skill);
      } catch { /* skip unreadable */ }
    }
  }

  /**
   * Extract meaningful keywords from skill content for matching.
   */
  private extractKeywords(content: string, topic: string, name: string): string[] {
    const words = new Set<string>();
    // Add topic words
    topic.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2).forEach(w => words.add(w));
    name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2).forEach(w => words.add(w));
    // Extract h2 and h3 headings
    const headingMatches = content.matchAll(/^#{2,3}\s+(.+)$/gm);
    for (const m of headingMatches) {
      m[1].toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2).forEach(w => words.add(w));
    }
    return Array.from(words).slice(0, 20);
  }

  /**
   * Maximum content size for a skill file (50KB). When content exceeds this,
   * old merged sections are trimmed to keep the file manageable.
   */
  private static readonly MAX_SKILL_CONTENT_BYTES = 50 * 1024;

  /**
   * Merge new content into existing, trimming old sections if over the limit.
   */
  private mergeContent(existing: string, newContent: string): string {
    const merged = existing + '\n\n---\n\n' + newContent;
    if (Buffer.byteLength(merged, 'utf-8') <= StateStore.MAX_SKILL_CONTENT_BYTES) {
      return merged;
    }
    // Keep the newest content and as many old sections as fit
    const sections = merged.split('\n\n---\n\n');
    const result: string[] = [];
    let totalBytes = 0;
    for (let i = sections.length - 1; i >= 0; i--) {
      const sectionBytes = Buffer.byteLength(sections[i], 'utf-8');
      if (totalBytes + sectionBytes + (result.length > 0 ? 6 : 0) <= StateStore.MAX_SKILL_CONTENT_BYTES) {
        result.unshift(sections[i]);
        totalBytes += sectionBytes + (result.length > 1 ? 6 : 0);
      } else {
        break;
      }
    }
    return result.join('\n\n---\n\n');
  }

  /**
   * Upsert a general skill: update if exists by topic, create otherwise.
   */
  upsertSkill(topic: string, content: string, category: string = 'general'): SkillData {
    const existing = this.findSkillByTopic(topic, 'skill');
    if (existing) {
      // Update existing skill — merge new knowledge, trim if over limit
      const merged = this.mergeContent(existing.content, content);
      const slug = slugify(topic);
      const filePath = path.join(this.generalSkillsDir(category), `${slug}.md`);
      fs.writeFileSync(filePath, merged, 'utf-8');
      existing.content = merged;
      existing.updatedAt = Date.now();
      existing.usageCount = (existing.usageCount || 0) + 1;
      existing.keywords = this.extractKeywords(merged, topic, topic);
      this.skills.set(existing.id, existing);
      return existing;
    }
    // Create new skill
    return this.writeGeneralSkill(topic, content, category);
  }

  /**
   * Write a new general skill file to _skills/<category>/.
   */
  writeGeneralSkill(topic: string, content: string, category: string = 'general'): SkillData {
    const slug = slugify(topic);
    const id = `skill-${slug}`;
    const dir = this.generalSkillsDir(category);
    const filePath = path.join(dir, `${slug}.md`);
    fs.writeFileSync(filePath, content, 'utf-8');

    const skill: SkillData = {
      id,
      name: `skill|${topic}`,
      agentSlug: null,
      topic,
      kind: 'skill',
      category,
      keywords: this.extractKeywords(content, topic, topic),
      usageCount: 1,
      projectsUsing: [],
      source: content.includes('failure') ? 'failure-derived' : 'research',
      content,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.skills.set(id, skill);
    return skill;
  }

  /**
   * Upsert a skill subject: update if exists by tech+domain, create otherwise.
   */
  upsertSkillSubject(tech: string, domain: string, content: string): SkillData {
    const subjectName = `${slugify(tech)}_${slugify(domain)}`;
    const existing = this.findSkillByTopic(subjectName, 'skill-subject');
    if (existing) {
      // Merge content (trim if over limit)
      const merged = this.mergeContent(existing.content, content);
      const filePath = path.join(this.skillSubjectsDir(), `${subjectName}.md`);
      fs.writeFileSync(filePath, merged, 'utf-8');
      existing.content = merged;
      existing.updatedAt = Date.now();
      existing.usageCount = (existing.usageCount || 0) + 1;
      existing.keywords = this.extractKeywords(merged, existing.topic, subjectName);
      this.skills.set(existing.id, existing);
      return existing;
    }
    return this.writeSkillSubject(tech, domain, content);
  }

  /**
   * Write a new skill subject file.
   */
  writeSkillSubject(tech: string, domain: string, content: string): SkillData {
    const subjectName = `${slugify(tech)}_${slugify(domain)}`;
    const id = `skill-subject-${subjectName}`;
    const dir = this.skillSubjectsDir();
    const filePath = path.join(dir, `${subjectName}.md`);
    fs.writeFileSync(filePath, content, 'utf-8');

    const skill: SkillData = {
      id,
      name: `skill-subject|${subjectName}`,
      agentSlug: null,
      topic: `${tech} + ${domain}`,
      kind: 'skill-subject',
      category: 'subject',
      keywords: this.extractKeywords(content, subjectName, subjectName),
      usageCount: 1,
      projectsUsing: [],
      source: 'research',
      content,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.skills.set(id, skill);
    return skill;
  }

  /**
   * Find an existing skill by topic name.
   */
  findSkillByTopic(topic: string, kind?: SkillType): SkillData | undefined {
    const searchTopic = topic.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
    for (const skill of this.skills.values()) {
      if (kind && skill.kind !== kind) continue;
      const skillTopic = skill.topic.toLowerCase().replace(/[^a-z0-9_]+/g, '_');
      if (skillTopic === searchTopic) return skill;
      const name = skill.name.replace(/^(skill\||skill-subject\|)/, '').toLowerCase().replace(/[^a-z0-9_]+/g, '_');
      if (name === searchTopic) return skill;
    }
    return undefined;
  }

  /**
   * Find skills by keywords (matches any of the provided keywords).
   */
  findSkillsByKeywords(keywords: string[], kind?: SkillType): SkillData[] {
    const q = keywords.map(k => k.toLowerCase());
    const results: SkillData[] = [];
    for (const skill of this.skills.values()) {
      if (kind && skill.kind !== kind) continue;
      if ((skill.keywords || []).some(k => q.some(qk => k.toLowerCase().includes(qk)))) {
        results.push(skill);
      }
    }
    return results;
  }

  /**
   * Get a summary of skills for display.
   */
  getSkillsSummary(): { total: number; skills: number; subjects: number; byCategory: Record<string, number>; bySource: Record<string, number> } {
    const all = Array.from(this.skills.values());
    const byCategory: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    let skillCount = 0;
    let subjectCount = 0;
    for (const s of all) {
      if (s.kind === 'skill-subject') subjectCount++;
      else skillCount++;
      byCategory[s.category] = (byCategory[s.category] || 0) + 1;
      bySource[s.source] = (bySource[s.source] || 0) + 1;
    }
    return { total: all.length, skills: skillCount, subjects: subjectCount, byCategory, bySource };
  }

  /**
   * Deduplicate legacy skills — consolidate the 109k review-lessons-* and test-lessons-* files
   * into meaningful skill files grouped by topic/subject.
   */
  /**
   * Load legacy skill files from a directory into a temporary array for deduplication.
   * Scans all agent subdirectories recursively.
   */
  private loadLegacySkillsForDedup(): { path: string; content: string; topic: string; agentSlug: string }[] {
    const results: { path: string; content: string; topic: string; agentSlug: string }[] = [];

    const scanDir = (rootDir: string) => {
      if (!fs.existsSync(rootDir)) return;
      try {
        const entries = fs.readdirSync(rootDir);
        for (const entry of entries) {
          const fullPath = path.join(rootDir, entry);
          try {
            const stat = fs.statSync(fullPath);
            if (stat.isDirectory()) {
              // Agent subdirectory — scan for .md files
              const files = fs.readdirSync(fullPath);
              for (const file of files) {
                if (!file.endsWith('.md')) continue;
                const filePath = path.join(fullPath, file);
                try {
                  const content = fs.readFileSync(filePath, 'utf-8');
                  const name = file.replace(/\.md$/, '');
                  const firstLine = content.split('\n')[0] || '';
                  const topic = firstLine.replace(/^#\s*/, '').trim() || name;
                  results.push({
                    path: filePath,
                    content,
                    topic,
                    agentSlug: entry, // the agent dir name
                  });
                } catch { /* skip unreadable */ }
              }
            }
          } catch { /* skip */ }
        }
      } catch { /* skip */ }
    };

    // Scan CoreAI's own skills/ directory
    const coreaiSkills = path.join(this.baseDir, 'skills');
    scanDir(coreaiSkills);

    // Scan Pi's agent skills directory
    const piSkillsDir = path.join(os.homedir(), '.pi', 'agent', 'skills');
    if (piSkillsDir !== coreaiSkills) {
      scanDir(piSkillsDir);
    }

    return results;
  }

  /**
   * Deduplicate legacy skills — consolidate the 109k review-lessons-* and test-lessons-* files
   * into meaningful skill files grouped by topic/subject.
   * Scans legacy directories directly (does NOT load them into the skills map).
   */
  deduplicateLegacySkills(dryRun: boolean = false): { removed: number; created: number; merged: number; details: string[] } {
    const result = { removed: 0, created: 0, merged: 0, details: [] as string[] };

    // Load legacy files directly from disk (not from this.skills)
    const legacyFiles = this.loadLegacySkillsForDedup();
    if (legacyFiles.length === 0) {
      result.details.push('No legacy skills found.');
      return result;
    }

    console.error(`[store] Deduplicating ${legacyFiles.length} legacy skills...`);

    // Group by extracted keywords
    let processed = 0;
    const totalLegacy = legacyFiles.length;
    const logInterval = Math.max(1000, Math.floor(totalLegacy / 20)); // Log every ~5%
    const groups = new Map<string, typeof legacyFiles>();
    for (const file of legacyFiles) {
      processed++;
      if (processed % logInterval === 0) {
        console.error(`[store] Deduplication progress: ${processed}/${totalLegacy} skills analyzed...`);
      }
      // Extract keywords from content
      const keywords = file.topic.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
      const headingMatches = file.content.matchAll(/^#{2,3}\s+(.+)$/gm);
      for (const m of headingMatches) {
        m[1].toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2).forEach(w => keywords.push(w));
      }
      // Use the first 2-3 meaningful keywords as a group key
      const keyTerms = keywords.filter(w => !['review', 'lesson', 'test', 'failure', 'source', 'task', 'activity', 'prevention', 'key', 'takeaway'].includes(w)).slice(0, 3).join('_');
      if (!keyTerms) {
        const topicKey = file.topic.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 30);
        if (!topicKey) continue;
        if (!groups.has(topicKey)) groups.set(topicKey, []);
        groups.get(topicKey)!.push(file);
      } else {
        if (!groups.has(keyTerms)) groups.set(keyTerms, []);
        groups.get(keyTerms)!.push(file);
      }
    }

    // For each group, merge into a single skill or subject
    for (const [key, group] of groups) {
      if (group.length <= 1) continue;
      group.sort((a, b) => {
        try { return fs.statSync(a.path).birthtimeMs - fs.statSync(b.path).birthtimeMs; } catch { return 0; }
      });

      const primary = group[0];
      const duplicates = group.slice(1);

      if (!dryRun) {
        // Merge all duplicate contents into primary
        let mergedContent = primary.content;
        for (const dup of duplicates) {
          mergedContent += '\n\n---\n\n' + dup.content;
        }

        // Write as a proper skill in _skills/<category>/
        const slug = slugify(primary.topic);
        const targetDir = this.generalSkillsDir('general');
        const filePath = path.join(targetDir, `${slug}.md`);
        fs.writeFileSync(filePath, mergedContent, 'utf-8');

        // Remove legacy files
        for (const file of group) {
          try { fs.unlinkSync(file.path); } catch {}
        }

        result.merged++;
        result.removed += duplicates.length;
        result.details.push(`Merged ${group.length} skills into "${primary.topic}" → ${slug}.md`);
      } else {
        result.details.push(`Would merge ${group.length} skills into "${primary.topic}"`);
        result.removed += duplicates.length;
      }
    }

    // Handle singletons — move them to _skills/ if they have meaningful content
    for (const file of legacyFiles) {
      if (!dryRun && file.content.trim().length > 50) {
        const slug = slugify(file.topic);
        const targetDir = this.generalSkillsDir('general');
        const filePath = path.join(targetDir, `${slug}.md`);
        if (!fs.existsSync(filePath)) {
          fs.writeFileSync(filePath, file.content, 'utf-8');
          try { fs.unlinkSync(file.path); } catch {}
          result.created++;
        }
      }
    }

    if (!dryRun) {
      // Reload skills from _skills/ and _subjects/ so the new files are visible
      this.loadSkillsFromDir(this.baseDir, '_skills');
      this.loadSkillsFromDir(this.baseDir, '_subjects', 'skill-subject');
      result.details.push(`Deduplication complete: ${result.removed} files removed, ${result.created} created, ${result.merged} merged`);
    }

    return result;
  }

  /**
   * Legacy writeSkill — kept for backward compat but delegates to upsertSkill.
   */
  writeSkill(name: string, content: string, agentSlug: string | null = null): SkillData {
    const topic = name.replace(/^(skill\||skill-subject\|)/, '').replace(/-lessons-[a-f0-9]+$/, '');
    // If agentSlug is null, use new upsert system
    if (!agentSlug) {
      return this.upsertSkill(topic, content, 'general');
    }
    // Legacy path: write to agent-specific directory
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
      topic,
      kind: 'skill',
      category: 'general',
      keywords: this.extractKeywords(content, topic, name),
      usageCount: 0,
      projectsUsing: [],
      source: content.includes('failure') ? 'failure-derived' : 'research',
      content,
      createdAt: Date.now(),
      updatedAt: Date.now(),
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

  deleteActivity(id: string): boolean {
    const activity = this.activities.get(id);
    if (activity) {
      const project = this.projects.get(activity.projectId);
      if (project) {
        project.activityIds = project.activityIds.filter(ai => ai !== id);
        this.writeRecord('projects', activity.projectId, project);
      }
    }
    this.activities.delete(id);
    this.deleteRecord('activities', id);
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

  // ─── Clear All (projects, activities, tasks) ────────────────────────────

  /**
   * Clear all projects, their activities, and all tasks.
   * Resets agent assignments. Returns a list of workspace paths that were affected.
   * Does NOT delete workspace directories on disk — only the CoreAI state records.
   */
  clearAll(): { clearedProjects: number; clearedActivities: number; clearedTasks: number; workspacePaths: string[] } {
    const workspacePaths = new Set<string>();
    let clearedProjects = 0;
    let clearedActivities = 0;
    let clearedTasks = 0;

    // Collect all projects and their workspace paths
    const allProjects = Array.from(this.projects.values());
    for (const p of allProjects) {
      if (p.workspacePath) workspacePaths.add(p.workspacePath);
    }

    // Delete all tasks
    for (const taskId of this.tasks.keys()) {
      this.deleteRecord('tasks', taskId);
      clearedTasks++;
    }
    this.tasks.clear();

    // Delete all activities
    for (const activityId of this.activities.keys()) {
      this.deleteRecord('activities', activityId);
      clearedActivities++;
    }
    this.activities.clear();

    // Delete all projects
    for (const projectId of this.projects.keys()) {
      this.deleteRecord('projects', projectId);
      clearedProjects++;
    }
    this.projects.clear();

    // Reset agent assignments
    for (const agent of this.agents.values()) {
      agent.managingProjectIds = [];
      agent.currentTaskIds = [];
      agent.status = agent.role === 'kernel' ? 'active' : 'idle';
      this.writeRecord('agents', agent.id, agent);
    }

    return {
      clearedProjects,
      clearedActivities,
      clearedTasks,
      workspacePaths: Array.from(workspacePaths),
    };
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
