import { note } from "./metrics.ts";
import { emit, getAccount, getSession } from "./projects.ts";
import type { AgentEvent, Probe } from "./ports.ts";
import { agentOf, blockTask, closeTurn, enqueue, holdsBaton, notifyHuman, RESUMABLE_PROMPT } from "./sessions.ts";
import type { Core, Project, Session } from "./types.ts";

// Knows what each session is doing from local signals only. It never uses a model.

export const NUDGE = "Your turn ended, but you still hold the baton. If you are done, deliver it. If not, continue. If something stops you, use ask_human or call_agent and explain.";

export function handleEvent(c: Core, e: AgentEvent): void {
  c.db.tx(() => {
    const s = getSession(c, e.sessionId);
    if (!s.turn_active || s.turn_no !== e.turn) return; // about a turn that is already over
    const signal = (activity: string, commandSince: number | null) => {
      if (s.activity === "stalled") note(c, s, "stalled_false"); // it was only quiet
      c.db.run("UPDATE session SET activity = ?, command_since = ?, last_signal_at = ? WHERE id = ?", activity, commandSince, c.now(), s.id);
    };
    switch (e.type) {
      case "process":
        return void c.db.run("UPDATE session SET pid = ?, pid_since = ? WHERE id = ?", e.pid, e.since, s.id);
      case "started":
        c.db.run("UPDATE session SET cli_session_id = ? WHERE id = ?", e.cliSessionId, s.id);
        return void signal("working", null);
      case "command_started":
        return void signal("running_command", c.now());
      case "command_ended":
      case "tool_used":
        return void signal("working", null);
      case "output":
        // A command that prints is still the same command.
        return void (s.command_since === null ? signal("working", null) : signal("running_command", s.command_since));
      case "turn_ended":
        if (e.usage !== undefined) {
          c.db.run("UPDATE session SET usage = ? WHERE id = ?", JSON.stringify(e.usage), s.id);
          note(c, s, "usage", e.usage);
        }
        return endTurn(c, s);
      case "exited":
        return crash(c, s);
      case "limit_reached":
      case "auth_expired":
        return pauseAccount(c, s, e.type);
    }
  });
}

/** The turn is over. What comes next depends on whether the agent delivered the baton. */
export function endTurn(c: Core, s: Session): void {
  if (s.after_turn) return closeTurn(c, s, s.after_turn);
  const held = holdsBaton(c, s.id);
  if (held.length === 0) return closeTurn(c, s, "finished");
  closeTurn(c, s, "idle");
  if (s.interrupting) return; // the Orchestrator is about to take it
  if (!s.nudged) return enqueue(c, s.id, NUDGE, true);
  abandon(c, s, "session_idle");
}

/** The process died. A baton delivered before that stands: only the sender is gone. */
export function crash(c: Core, s: Session): void {
  if (s.after_turn) return closeTurn(c, s, s.after_turn);
  closeTurn(c, s, "crashed");
  if (!s.interrupting) { note(c, s, "crashed"); abandon(c, s, "session_crashed"); }
}

/** Someone has to act on the tasks this session holds: the Orchestrator, or the user if it was the Orchestrator itself. */
function abandon(c: Core, s: Session, kind: "session_idle" | "session_crashed"): void {
  if (agentOf(c, s).role !== "orchestrator") return emit(c, s.project_id, kind, s.task_id);
  notifyHuman(c, { projectId: s.project_id, kind: "orchestrator_failed", question: "O Orquestrador parou. Nenhuma task nova começa neste projeto até ele voltar." });
  for (const task of holdsBaton(c, s.id)) blockTask(c, task, "orchestrator_failed", `O Orquestrador parou enquanto recuperava a ${task.id}. Como devemos continuar?`);
}

function pauseAccount(c: Core, s: Session, status: "limit_reached" | "auth_expired"): void {
  const accountId = agentOf(c, s).account_id;
  // A baton already delivered stands. Otherwise the session waits for the account with its turn still to finish.
  closeTurn(c, s, s.after_turn ?? status);
  const account = getAccount(c, accountId);
  if (account.status === status) return;
  c.db.run("UPDATE account SET status = ? WHERE id = ?", status, accountId);
  notifyHuman(c, { accountId, kind: status, question: status === "limit_reached"
    ? `A conta ${account.name} atingiu o limite de uso. As tasks dela estão pausadas.` : `A conta ${account.name} precisa de um novo login. As tasks dela estão pausadas.` });
}

/** The limit was reset, or the user logged in again. Never switches accounts. */
export function restoreAccount(c: Core, accountId: string): void {
  c.db.tx(() => {
    c.db.run("UPDATE account SET status = 'ok' WHERE id = ?", accountId);
    c.db.run("UPDATE human_request SET answered_at = ? WHERE account_id = ? AND answered_at IS NULL", c.now(), accountId);
    const paused = c.db.all<{ id: string }>(
      "SELECT s.id FROM session s JOIN agent a ON a.id = s.agent_id WHERE a.account_id = ? AND s.activity IN ('limit_reached','auth_expired')", accountId);
    for (const { id } of paused) enqueue(c, id, RESUMABLE_PROMPT);
  });
}

/** Periodic check. Silence alone is not proof: a model may be thinking, and a command has its own, longer limit. */
export function tick(c: Core, probe?: Probe): void {
  c.db.tx(() => {
    const active = c.db.all<Session & Pick<Project, "stalled_after_ms" | "command_timeout_ms">>(
      "SELECT s.*, p.stalled_after_ms, p.command_timeout_ms FROM session s JOIN project p ON p.id = s.project_id WHERE s.turn_active = 1 AND s.launched = 1");
    for (const s of active) {
      const seen = probe?.(s.id);
      if (seen && !seen.alive) { crash(c, s); continue; }
      const last = Math.max(s.last_signal_at ?? 0, seen?.changedAt ?? 0);
      const quiet = s.command_since !== null ? c.now() - s.command_since > s.command_timeout_ms : c.now() - last > s.stalled_after_ms;
      if (quiet && s.activity !== "stalled") {
        c.db.run("UPDATE session SET activity = 'stalled' WHERE id = ?", s.id);
        note(c, s, "stalled");
        if (s.after_turn) continue;
        // Nobody recovers the Orchestrator itself, so the user is told.
        if (agentOf(c, s).role === "orchestrator") notifyHuman(c, { projectId: s.project_id, kind: "orchestrator_stalled", question: "O Orquestrador está sem atividade há algum tempo." });
        else emit(c, s.project_id, "session_stalled", s.task_id);
      } else if (!quiet && s.activity === "stalled") {
        note(c, s, "stalled_false");
        c.db.run("UPDATE session SET activity = ? WHERE id = ?", s.command_since !== null ? "running_command" : "working", s.id);
      }
    }
  });
}

/** The app was closed with turns running. They are treated as crashed, never started twice. */
export function recoverAfterRestart(c: Core): void {
  c.db.tx(() => {
    for (const s of c.db.all<Session>("SELECT * FROM session WHERE turn_active = 1")) {
      if (s.launched) crash(c, s);
      else c.db.run("UPDATE session SET turn_active = 0, activity = 'queued', queued_at = ? WHERE id = ?", c.now(), s.id); // had only reserved a slot
    }
  });
}
