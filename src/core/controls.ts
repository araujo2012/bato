import { CoreError } from "./errors.ts";
import { getProject, getTask } from "./projects.ts";
import { enqueue } from "./sessions.ts";
import type { Core, Session } from "./types.ts";

/** How the user stopped a task: paused, or taken to work on it directly. */
export const PAUSED = 1;
export const TAKEN = 2;

/** Whether the user stopped every agent. Nothing starts until they resume. */
export const halted = (c: Core): boolean => c.db.get("SELECT 1 FROM setting WHERE key = 'halted' AND value = '1'") !== undefined;

export function setHalted(c: Core, on: boolean): void {
  c.db.run("INSERT INTO setting (key, value) VALUES ('halted', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", on ? "1" : "0");
}

/** Turns in progress, to be ended. */
export const activeTurns = (c: Core, where: string, ...params: string[]): Session[] =>
  c.db.all<Session>(`SELECT * FROM session WHERE turn_active = 1 AND ${where}`, ...params);

/**
 * Stops the agents of a task. The one with the baton keeps it and continues when the user resumes.
 * Taking it also lets the user change the files of the task meanwhile.
 */
export function pauseTask(c: Core, projectId: string, taskId: string, how: typeof PAUSED | typeof TAKEN): Session[] {
  return c.db.tx(() => {
    const task = getTask(c, projectId, taskId);
    if (task.paused) throw new CoreError("WRONG_STATE", `A ${taskId} já está parada`);
    if (!["active", "awaiting_merge"].includes(task.state) || task.holder_kind !== "session") throw new CoreError("WRONG_STATE", `A ${taskId} não está com um agente agora`);
    if (how === TAKEN && !task.worktree) throw new CoreError("WRONG_STATE", `A ${taskId} não tem uma pasta de trabalho`);
    c.db.run("UPDATE task SET paused = ? WHERE id = ?", how, taskId);
    c.db.run("INSERT INTO baton_event (task_id, type, content, at) VALUES (?, ?, '{}', ?)", taskId, how === TAKEN ? "user_took" : "user_paused", c.now());
    return activeTurns(c, "(task_id = ? OR id IN (SELECT caller_session FROM call_frame WHERE task_id = ? AND open = 1))", taskId, taskId);
  });
}

/** The agent with the baton continues. After the user worked on the task, it is told to look at what changed. */
export function resumeTask(c: Core, projectId: string, taskId: string, note = ""): void {
  c.db.tx(() => {
    const task = getTask(c, projectId, taskId);
    if (!task.paused) throw new CoreError("WRONG_STATE", `A ${taskId} não está parada`);
    c.db.run("UPDATE task SET paused = 0 WHERE id = ?", taskId);
    c.db.run("INSERT INTO baton_event (task_id, type, content, at) VALUES (?, 'user_resumed', ?, ?)", taskId, JSON.stringify(note.trim() ? { reason: note.trim() } : {}), c.now());
    if (task.holder_kind !== "session" || !task.holder_session) return;
    const message = task.paused === TAKEN
      ? `The user worked on ${taskId} directly and gave the baton back to you.${note.trim() ? ` Their note: ${note.trim()}` : ""}\nLook at what changed in the folder (git status, git diff) before you continue: those changes are part of the task now.`
      : `The user had paused ${taskId} and resumed it now. Continue where you stopped.`;
    enqueue(c, task.holder_session, message);
  });
}

/** Ends the turns of the tasks of a paused project. The Orchestrator, the Curator and the Interlocutor are not about one task and are left alone. */
export function projectTurns(c: Core, projectId: string): Session[] {
  getProject(c, projectId);
  return activeTurns(c, "project_id = ? AND task_id IS NOT NULL", projectId);
}
