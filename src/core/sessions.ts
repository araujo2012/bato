import { randomUUID } from "node:crypto";
import { emit, getSession } from "./projects.ts";
import type { Activity, Agent, Core, Session, Task } from "./types.ts";

export const RESUMABLE_PROMPT = "Continue from where you stopped.";

export function createSession(c: Core, projectId: string, taskId: string | null, agentId: string): string {
  const id = randomUUID();
  c.db.run("INSERT INTO session (id, project_id, task_id, agent_id, activity, started_at) VALUES (?, ?, ?, ?, 'finished', ?)",
    id, projectId, taskId, agentId, c.now());
  return id;
}

/** An agent keeps one session per task, so it remembers its own work when the baton comes back. */
export function sessionFor(c: Core, task: Task, agentId: string, fresh = false): string {
  const existing = fresh ? undefined : c.db.get<{ id: string }>(
    "SELECT id FROM session WHERE task_id = ? AND agent_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1", task.id, agentId);
  return existing?.id ?? createSession(c, task.project_id, task.id, agentId);
}

/** Asks for a new turn with `input`. It starts when the dispatcher finds a slot. */
export function enqueue(c: Core, sessionId: string, input: string, nudge = false): void {
  c.db.run(
    `UPDATE session SET pending_input = CASE WHEN pending_input IS NULL THEN ?1 ELSE pending_input || char(10) || char(10) || ?1 END,
       activity = CASE WHEN turn_active = 1 THEN activity ELSE 'queued' END,
       after_turn = CASE WHEN turn_active = 1 THEN 'queued' ELSE NULL END,
       queued_at = COALESCE(queued_at, ?2), nudged = ?3, ended_at = NULL WHERE id = ?4`,
    input, c.now(), nudge ? 1 : 0, sessionId);
}

/**
 * The session gave up the baton. If its turn is still running, it moves to `after` when the turn ends.
 * An Orchestrator (no task of its own) may have another answer waiting, and that one is kept.
 */
export function release(c: Core, sessionId: string, after: Activity): void {
  const s = getSession(c, sessionId);
  const keep = s.task_id === null && s.pending_input !== null;
  c.db.run(
    `UPDATE session SET delivered = 1, delivered_at = ?1,
       after_turn = CASE WHEN turn_active = 1 THEN ?2 ELSE NULL END,
       activity = CASE WHEN turn_active = 1 THEN activity ELSE ?2 END,
       pending_input = CASE WHEN ?3 THEN pending_input END, queued_at = CASE WHEN ?3 THEN queued_at END WHERE id = ?4`,
    c.now(), keep ? "queued" : after, keep ? 1 : 0, sessionId);
}

/** Reserves the slot. From here on the session counts in the limits. */
export function markStarting(c: Core, sessionId: string): void {
  c.db.run(
    `UPDATE session SET turn_active = 1, launched = 0, activity = 'starting', turn_no = turn_no + 1, delivered = 0, delivered_at = NULL,
       interrupting = 0, after_turn = NULL, queued_at = NULL, command_since = NULL, last_signal_at = ? WHERE id = ?`, c.now(), sessionId);
}

/** Called right before the CLI process is started, so a crash of the app can never start the same turn twice. */
export function markLaunched(c: Core, sessionId: string): string {
  return c.db.tx(() => {
    const input = getSession(c, sessionId).pending_input ?? RESUMABLE_PROMPT;
    c.db.run("UPDATE session SET launched = 1, pending_input = NULL WHERE id = ?", sessionId);
    return input;
  });
}

export const holdsBaton = (c: Core, sessionId: string): Task[] =>
  c.db.all<Task>("SELECT * FROM task WHERE holder_kind = 'session' AND holder_session = ?", sessionId);

export function closeTurn(c: Core, s: Session, activity: Activity): void {
  c.db.run(`UPDATE session SET turn_active = 0, activity = ?, after_turn = NULL, interrupting = 0, command_since = NULL, pid = NULL, pid_since = NULL,
    ended_at = CASE WHEN ? IN ('finished','crashed') THEN ? ELSE NULL END WHERE id = ?`, activity, activity, c.now(), s.id);
}

export const agentOf = (c: Core, s: Session): Agent => c.db.get<Agent>("SELECT * FROM agent WHERE id = ?", s.agent_id)!;

export function notifyHuman(c: Core, r: { projectId?: string | null; taskId?: string | null; accountId?: string; kind: string; question: string; options?: string[] }): number {
  return c.db.get<{ id: number }>(
    "INSERT INTO human_request (project_id, task_id, account_id, kind, question, options, at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
    r.projectId ?? null, r.taskId ?? null, r.accountId ?? null, r.kind, r.question, JSON.stringify(r.options ?? []), c.now())!.id;
}

/** Gives the baton to the user. The session that had it is kept, to resume with the answer. */
export function blockTask(c: Core, task: Task, kind: string, question: string, options?: string[]): number {
  c.db.run("UPDATE task SET state = 'blocked', state_before_block = state, holder_kind = 'human' WHERE id = ?", task.id);
  c.db.run("INSERT INTO baton_event (task_id, type, from_session, content, at) VALUES (?, 'to_human', ?, ?, ?)",
    task.id, task.holder_session, JSON.stringify({ kind, question }), c.now());
  emit(c, task.project_id, "task_blocked", task.id);
  return notifyHuman(c, { projectId: task.project_id, taskId: task.id, kind, question, ...(options ? { options } : {}) });
}
