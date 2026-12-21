import { CoreError } from "./errors.ts";
import { normalizePattern } from "./paths.ts";
import type { Account, Agent, Core, OrchestratorEventKind, Priority, Project, Session, Task } from "./types.ts";

// Lookups. Task lookups always take the project, so data cannot leak from one project to another.

function found<T>(row: T | undefined, what: string): T {
  if (!row) throw new CoreError("NOT_FOUND", `${what} not found`);
  return row;
}
export const getProject = (c: Core, id: string) => found(c.db.get<Project>("SELECT * FROM project WHERE id = ?", id), `Project ${id}`);
export const getAccount = (c: Core, id: string) => found(c.db.get<Account>("SELECT * FROM account WHERE id = ?", id), `Account ${id}`);
export const getSession = (c: Core, id: string) => found(c.db.get<Session>("SELECT * FROM session WHERE id = ?", id), `Session ${id}`);
export const getTask = (c: Core, projectId: string, id: string) =>
  found(c.db.get<Task>("SELECT * FROM task WHERE id = ? AND project_id = ?", id, projectId), `Task ${id}`);
export const getAgent = (c: Core, projectId: string, id: string) =>
  found(c.db.get<Agent>("SELECT a.* FROM agent a JOIN project_agent p ON p.agent_id = a.id WHERE a.id = ? AND p.project_id = ?", id, projectId), `Agent ${id}`);

export function emit(c: Core, projectId: string, kind: OrchestratorEventKind, taskId: string | null = null): void {
  c.db.run("INSERT INTO orchestrator_event (project_id, task_id, kind, at) VALUES (?, ?, ?, ?)", projectId, taskId, kind, c.now());
}

export function addProject(c: Core, p: { id: string; name: string; path: string; priority?: Priority; maxParallel?: number }): void {
  c.db.run("INSERT INTO project (id, name, path, priority, max_parallel) VALUES (?, ?, ?, ?, ?)", p.id, p.name, p.path, p.priority ?? "normal", p.maxParallel ?? 3);
}

export function addAccount(c: Core, a: { id: string; name: string; cli: string; dir: string; maxSessions?: number }): void {
  c.db.run("INSERT INTO account (id, name, cli, dir, max_sessions) VALUES (?, ?, ?, ?, ?)", a.id, a.name, a.cli, a.dir, a.maxSessions ?? 3);
}

export function addAgent(c: Core, a: { id: string; name: string; role: string; accountId: string; projects: string[]; model?: string; callableRoles?: string[] }): void {
  c.db.tx(() => {
    c.db.run("INSERT INTO agent (id, name, role, account_id, model, callable_roles) VALUES (?, ?, ?, ?, ?, ?)",
      a.id, a.name, a.role, a.accountId, a.model ?? null, a.callableRoles ? JSON.stringify(a.callableRoles) : null);
    for (const p of a.projects) c.db.run("INSERT INTO project_agent (project_id, agent_id) VALUES (?, ?)", p, a.id);
  });
}

export const GLOBAL_MAX_DEFAULT = 6;
export function setGlobalMax(c: Core, max: number): void {
  if (!Number.isInteger(max) || max < 1) throw new CoreError("INVALID", "The global limit must be a positive integer");
  c.db.run("INSERT INTO setting (key, value) VALUES ('global_max_sessions', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(max));
}

export interface NewTask {
  projectId: string; title: string; areas: string[]; dependsOn?: string[]; priority?: number; parentId?: string;
}

/** Creates a task in `draft`. Dependencies may be in another project. A task can only depend on older ones, so no cycle can form. */
export function createTask(c: Core, t: NewTask): string {
  return c.db.tx(() => {
    if (t.areas.length === 0) throw new CoreError("INVALID", "A task needs at least one expected area");
    if (t.parentId) getTask(c, t.projectId, t.parentId);
    const { id } = c.db.get<{ id: string }>(
      "INSERT INTO task (project_id, parent_id, title, areas, priority, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
      t.projectId, t.parentId ?? null, t.title, JSON.stringify(t.areas.map(normalizePattern)), t.priority ?? 0, c.now())!;
    for (const d of new Set(t.dependsOn ?? [])) {
      found(c.db.get("SELECT 1 FROM task WHERE id = ?", d), `Dependency ${d}`);
      c.db.run("INSERT INTO task_dependency (task_id, depends_on) VALUES (?, ?)", id, d);
    }
    return id;
  });
}

/** The user confirmed the plan. */
export function confirmTask(c: Core, projectId: string, taskId: string): void {
  c.db.tx(() => {
    if (getTask(c, projectId, taskId).state !== "draft") throw new CoreError("WRONG_STATE", `${taskId} is not a draft`);
    c.db.run("UPDATE task SET state = 'ready' WHERE id = ?", taskId);
  });
}
