import { requireHolder } from "./baton.ts";
import { CoreError } from "./errors.ts";
import { emit } from "./projects.ts";
import { normalizePattern, overlaps } from "./paths.ts";
import { enqueue, release } from "./sessions.ts";
import type { Core, Session, Task } from "./types.ts";

interface Claim { id: number; task_id: string; pattern: string; status: "granted" | "waiting"; session_id: string | null }

/** Tasks of the same project that hold (or, with `waiting`, also wait for) something that overlaps `patterns`. */
export function claimConflicts(c: Core, projectId: string, taskId: string, patterns: string[], includeWaiting: boolean): string[] {
  const live = c.db.all<Claim>("SELECT * FROM file_claim WHERE project_id = ? AND task_id <> ? AND status IN ('granted','waiting')", projectId, taskId);
  return [...new Set(live.filter((k) => (includeWaiting || k.status === "granted") && patterns.some((p) => overlaps(p, k.pattern))).map((k) => k.task_id))];
}

export function insertClaims(c: Core, task: Task, patterns: string[], status: "granted" | "waiting", sessionId: string | null): void {
  for (const p of patterns) {
    c.db.run("INSERT INTO file_claim (project_id, task_id, pattern, status, session_id, at) VALUES (?, ?, ?, ?, ?, ?)", task.project_id, task.id, p, status, sessionId, c.now());
  }
}

/** Reserves more files. If another task has them, the session waits and resumes by itself when they are free. */
export function claimFiles(c: Core, sessionId: string, taskId: string, files: string[]): { granted: boolean; heldBy: string[] } {
  return c.db.tx(() => {
    const { agent, task } = requireHolder(c, sessionId, taskId);
    if (agent.role !== "executor" && agent.role !== "prover") throw new CoreError("NOT_ALLOWED", "Only the Executor and the Prover reserve files");
    const patterns = files.map(normalizePattern);
    if (patterns.length === 0) throw new CoreError("INVALID", "Say which files you need");
    const heldBy = claimConflicts(c, task.project_id, taskId, patterns, false);
    insertClaims(c, task, patterns, heldBy.length ? "waiting" : "granted", sessionId);
    if (heldBy.length) release(c, sessionId, "waiting_files");
    return { granted: heldBy.length === 0, heldBy };
  });
}

/** Frees everything the task reserved and wakes, in order of arrival, the tasks that can now continue. */
export function releaseClaims(c: Core, task: Task): void {
  c.db.run("UPDATE file_claim SET status = 'released' WHERE task_id = ? AND status <> 'released'", task.id);
  const waiting = c.db.all<Claim>("SELECT * FROM file_claim WHERE project_id = ? AND status = 'waiting' ORDER BY id", task.project_id);
  for (const taskId of new Set(waiting.map((w) => w.task_id))) {
    const mine = waiting.filter((w) => w.task_id === taskId);
    if (claimConflicts(c, task.project_id, taskId, mine.map((m) => m.pattern), false).length) continue;
    c.db.run("UPDATE file_claim SET status = 'granted' WHERE task_id = ? AND status = 'waiting'", taskId);
    enqueue(c, mine[0]!.session_id!, `The files you asked for are now reserved for you: ${mine.map((m) => m.pattern).join(", ")}. They may have changed: read them again.`);
  }
}

/** Changed files that the task never reserved. Checked at the end of each turn. */
export function unclaimedFiles(c: Core, task: Task, changed: string[]): string[] {
  const mine = c.db.all<Claim>("SELECT * FROM file_claim WHERE task_id = ? AND status = 'granted'", task.id);
  return changed.filter((f) => !mine.some((k) => overlaps(normalizePattern(f), k.pattern)));
}

/** Tasks that must move before this one can: they have its files, or they keep the Guardian it is waiting for. */
export function blockersOf(c: Core, task: Task): string[] {
  if (task.holder_kind !== "session" || !task.holder_session) return [];
  const holder = c.db.get<Session & { role: string }>("SELECT s.*, a.role FROM session s JOIN agent a ON a.id = s.agent_id WHERE s.id = ?", task.holder_session)!;
  if (holder.activity === "waiting_files" || holder.after_turn === "waiting_files") {
    const wanted = c.db.all<Claim>("SELECT * FROM file_claim WHERE task_id = ? AND status = 'waiting'", task.id).map((w) => w.pattern);
    return claimConflicts(c, task.project_id, task.id, wanted, false);
  }
  if (holder.role === "guardian" && holder.activity === "queued") return guardianBusyWith(c, task.project_id, holder.id);
  return [];
}

/** The Guardian serves one request at a time: a request it is waiting on still occupies it, except when only the user can move it. */
export function guardianBusyWith(c: Core, projectId: string, exceptSession: string): string[] {
  return c.db.all<{ task_id: string }>(
    `SELECT s.task_id FROM session s JOIN agent a ON a.id = s.agent_id JOIN task t ON t.id = s.task_id
     WHERE s.project_id = ? AND a.role = 'guardian' AND s.id <> ? AND (s.turn_active = 1 OR (t.state <> 'blocked' AND s.activity IN ('waiting_baton','waiting_files')))`,
    projectId, exceptSession).map((r) => r.task_id);
}

/** Whether the task is, through others, waiting for itself. */
export function inWaitCycle(c: Core, task: Task): boolean {
  const seen = new Set<string>();
  const pending = blockersOf(c, task);
  while (pending.length) {
    const id = pending.pop()!;
    if (id === task.id) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...blockersOf(c, c.db.get<Task>("SELECT * FROM task WHERE id = ?", id)!));
  }
  return false;
}

/** Tells the Orchestrator, once per wait, about tasks that wait for files in a cycle. */
export function reportCycles(c: Core): void {
  const waiting = c.db.all<Task & { since: number }>(
    `SELECT t.*, MIN(k.at) AS since FROM task t JOIN file_claim k ON k.task_id = t.id AND k.status = 'waiting'
     WHERE t.state IN ('active','awaiting_merge') GROUP BY t.id`);
  for (const task of waiting) {
    const told = c.db.get("SELECT 1 FROM orchestrator_event WHERE task_id = ? AND kind = 'wait_cycle' AND at >= ?", task.id, task.since);
    if (!told && inWaitCycle(c, task)) emit(c, task.project_id, "wait_cycle", task.id);
  }
}
