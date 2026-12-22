import { record } from "./baton.ts";
import { claimConflicts, guardianBusyWith, insertClaims } from "./claims.ts";
import { halted } from "./controls.ts";
import { CoreError } from "./errors.ts";
import { emit, getAccount, getAgent, getProject, getSession, getTask, GLOBAL_MAX_DEFAULT } from "./projects.ts";
import { agentOf, createSession, enqueue, markStarting } from "./sessions.ts";
import type { Agent, Core, Project, Route, Session } from "./types.ts";

// Slots. Only active turns count, so an agent that waits for another never keeps a slot from it.

/** Outside the limits of simultaneous tasks. They still count in the limit of their account, except the Orchestrator. */
const NOT_A_TASK_SLOT = "('orchestrator','curator','interlocutor')";
const RANK = "CASE p.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 WHEN 'low' THEN 2 ELSE 3 END";

const count = (c: Core, where: string, ...params: string[]): number =>
  c.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM session s JOIN agent a ON a.id = s.agent_id WHERE s.turn_active = 1 AND ${where}`, ...params)!.n;

export const globalMax = (c: Core): number =>
  Number(c.db.get<{ value: string }>("SELECT value FROM setting WHERE key = 'global_max_sessions'")?.value ?? GLOBAL_MAX_DEFAULT);

export function freeGlobalSlots(c: Core): number {
  return Math.max(0, globalMax(c) - count(c, `a.role NOT IN ${NOT_A_TASK_SLOT}`));
}

const freeProjectSlots = (c: Core, project: Project): number =>
  Math.max(0, project.max_parallel - count(c, `s.project_id = ? AND a.role NOT IN ${NOT_A_TASK_SLOT}`, project.id));

export type Obstacle =
  | "not_ready" | "dependency_pending" | "dependency_cancelled" | "files_reserved" | "project_paused"
  | "no_global_slot" | "no_project_slot" | "no_account_slot" | "account_unavailable";
const SLOT_OBSTACLES: readonly Obstacle[] = ["no_global_slot", "no_project_slot", "no_account_slot"];

function slotObstacles(c: Core, project: Project, agent: Agent): Obstacle[] {
  const account = getAccount(c, agent.account_id);
  const out: Obstacle[] = [];
  if (project.priority === "paused") out.push("project_paused");
  if (account.status !== "ok") out.push("account_unavailable");
  if (agent.role === "orchestrator") return out;
  if (count(c, "a.account_id = ? AND a.role <> 'orchestrator'", account.id) >= account.max_sessions) out.push("no_account_slot");
  if (agent.role === "curator" || agent.role === "interlocutor") return out; // the user should not wait for a task to end
  if (freeGlobalSlots(c) === 0) out.push("no_global_slot");
  if (freeProjectSlots(c, project) === 0) out.push("no_project_slot");
  return out;
}

/** What keeps a task from starting. Without `agent`, any available agent that could begin it is considered. */
export function obstacles(c: Core, projectId: string, taskId: string, agent?: Agent): Obstacle[] {
  const task = getTask(c, projectId, taskId);
  const project = getProject(c, projectId);
  const out: Obstacle[] = task.state === "ready" ? [] : ["not_ready"];
  const deps = c.db.all<{ state: string }>("SELECT t.state FROM task_dependency d JOIN task t ON t.id = d.depends_on WHERE d.task_id = ?", taskId).map((d) => d.state);
  if (deps.includes("cancelled")) out.push("dependency_cancelled");
  if (deps.some((s) => s !== "done" && s !== "cancelled")) out.push("dependency_pending");
  if (claimConflicts(c, projectId, taskId, JSON.parse(task.areas) as string[], true).length) out.push("files_reserved");
  const candidates = agent ? [agent] : c.db.all<Agent>(
    "SELECT a.* FROM agent a JOIN project_agent p ON p.agent_id = a.id WHERE p.project_id = ? AND a.role IN ('executor','prover')", projectId);
  const bySlot = candidates.map((a) => slotObstacles(c, project, a)).sort((a, b) => a.length - b.length);
  return [...out, ...(bySlot[0] ?? ["account_unavailable"])];
}

/** `by` is the session of an Orchestrator, or the project when the user starts the task by hand. */
export function startTask(c: Core, by: string | { userIn: string }, t: {
  taskId: string; route: Route; reason: string; agents: { executor: string; guardian: string; prover?: string };
  /** Required by the direct route: why no new test is needed. */
  coveredBy?: "existing_tests" | "text_only";
}): string {
  return c.db.tx(() => {
    const caller = typeof by === "string" ? getSession(c, by) : undefined;
    if (halted(c)) throw new CoreError("WRONG_STATE", "Os agentes estão parados. Retome antes de iniciar uma task");
    if (caller && agentOf(c, caller).role !== "orchestrator") throw new CoreError("NOT_ALLOWED", "Only the Orchestrator starts tasks");
    const task = getTask(c, caller?.project_id ?? (by as { userIn: string }).userIn, t.taskId);
    if (t.route === "direct" && !t.coveredBy) throw new CoreError("INVALID", "The direct route needs existing tests or a text-only change");
    if (t.route === "proven" && !t.agents.prover) throw new CoreError("INVALID", "The proven route needs a Prover");
    if (!t.reason.trim()) throw new CoreError("INVALID", "Say why you chose this route");
    for (const [role, id] of Object.entries(t.agents)) {
      if (getAgent(c, task.project_id, id).role !== role) throw new CoreError("INVALID", `${id} is not a ${role}`);
    }
    const first = getAgent(c, task.project_id, t.route === "proven" ? t.agents.prover! : t.agents.executor);
    const why = obstacles(c, task.project_id, task.id, first);
    if (why.length) throw new CoreError("NOT_ELIGIBLE", `${task.id} cannot start: ${why.join(", ")}`);

    for (const [role, id] of Object.entries(t.agents)) c.db.run("INSERT INTO task_agent (task_id, role, agent_id) VALUES (?, ?, ?)", task.id, role, id);
    insertClaims(c, task, JSON.parse(task.areas) as string[], "granted", null);
    const sessionId = createSession(c, task.project_id, task.id, first.id);
    c.db.run("UPDATE task SET state = 'active', route = ?, phase = ?, holder_kind = 'session', holder_session = ?, gate = ? WHERE id = ?",
      t.route, t.route === "proven" ? "write_tests" : "implement", sessionId, c.gates ? "prepare" : null, task.id);
    record(c, task.id, "start", caller?.id ?? null, sessionId, { route: t.route, coveredBy: t.coveredBy ?? null });
    c.db.run("INSERT INTO orchestrator_decision (project_id, task_id, decision, reason, at) VALUES (?, ?, ?, ?, ?)", task.project_id, task.id, `start:${t.route}`, t.reason, c.now());
    c.db.run("UPDATE project SET served_at = ? WHERE id = ?", c.now(), task.project_id);
    // Reserving the slot in this same transaction keeps two starts from sharing the last one.
    enqueue(c, sessionId, `Start ${task.id}: ${task.title}`);
    markStarting(c, sessionId);
    return sessionId;
  });
}

function canStart(c: Core, s: Session): boolean {
  if (halted(c)) return false;
  const agent = agentOf(c, s);
  if (slotObstacles(c, getProject(c, s.project_id), agent).length) return false;
  if (!s.task_id) return true;
  if (c.db.get("SELECT 1 FROM task WHERE id = ? AND (gate IS NOT NULL OR paused <> 0)", s.task_id)) return false;
  // The previous owner must have ended its turn, even an Orchestrator, whose session belongs to no task.
  const busy = c.db.get(
    `SELECT 1 FROM session WHERE turn_active = 1 AND id <> ?1 AND (task_id = ?2
       OR id IN (SELECT caller_session FROM call_frame WHERE task_id = ?2 AND open = 1))`, s.id, s.task_id);
  return !busy && !(agent.role === "guardian" && guardianBusyWith(c, s.project_id, s.id).length);
}

/** Gives free slots to the turns in the queue, by project priority and then by arrival. Returns the sessions to launch. */
export function dispatch(c: Core): string[] {
  return c.db.tx(() => {
    const queue = c.db.all<{ id: string }>(
      `SELECT s.id FROM session s JOIN project p ON p.id = s.project_id WHERE s.activity = 'queued' AND s.turn_active = 0
       ORDER BY ${RANK}, s.queued_at, s.rowid`);
    for (const { id } of queue) if (canStart(c, getSession(c, id))) markStarting(c, id);
    return c.db.all<{ id: string }>("SELECT id FROM session WHERE turn_active = 1 AND launched = 0 AND (task_id IS NULL OR task_id IN (SELECT id FROM task WHERE gate IS NULL))").map((s) => s.id);
  });
}

const eligibleTasks = (c: Core, projectId: string): string[] =>
  c.db.all<{ id: string }>("SELECT id FROM task WHERE project_id = ? AND state = 'ready' ORDER BY priority DESC, seq", projectId).map((t) => t.id)
    .filter((id) => obstacles(c, projectId, id).every((o) => SLOT_OBSTACLES.includes(o)));

/** Free slots offered to each project: higher priority first, taking turns between projects of the same priority. */
export function offers(c: Core): { projectId: string; slots: number }[] {
  const projects = c.db.all<Project & { rank: number }>(`SELECT p.*, ${RANK} AS rank FROM project p WHERE p.priority <> 'paused' ORDER BY rank, p.served_at, p.rowid`);
  const room = projects.map((p) => ({ projectId: p.id, rank: p.rank, slots: 0, room: Math.min(eligibleTasks(c, p.id).length, freeProjectSlots(c, p)) }));
  let free = freeGlobalSlots(c);
  for (const rank of [0, 1, 2]) {
    const group = room.filter((r) => r.rank === rank);
    while (free > 0 && group.some((r) => r.slots < r.room)) {
      for (const r of group) if (free > 0 && r.slots < r.room) { r.slots++; free--; }
    }
  }
  return room.filter((r) => r.slots > 0).map(({ projectId, slots }) => ({ projectId, slots }));
}

/** Projects with work that could run, but that have not been given a slot for longer than `ms`. */
export function starving(c: Core, ms: number): string[] {
  const offered = new Set(offers(c).map((o) => o.projectId));
  return c.db.all<Project>("SELECT * FROM project WHERE priority <> 'paused'").filter((p) => {
    if (offered.has(p.id) || eligibleTasks(c, p.id).length === 0 || freeProjectSlots(c, p) === 0) return false;
    const oldest = c.db.get<{ at: number }>("SELECT MIN(created_at) AS at FROM task WHERE project_id = ? AND state = 'ready'", p.id)!.at;
    return c.now() - Math.max(p.served_at, oldest) > ms;
  }).map((p) => p.id);
}

/** Wakes the Orchestrator for tasks that became eligible, once per task until it handles the event. */
export function announceEligible(c: Core): void {
  for (const { projectId } of offers(c)) {
    for (const id of eligibleTasks(c, projectId)) {
      if (!c.db.get("SELECT 1 FROM orchestrator_event WHERE task_id = ? AND kind = 'task_eligible'", id)) emit(c, projectId, "task_eligible", id);
    }
  }
}
