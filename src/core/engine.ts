import { activeTurns, PAUSED, pauseTask, projectTurns, resumeTask, setHalted, TAKEN } from "./controls.ts";
import { cancelTask, checkRecoverable, type Delivery, takeBaton } from "./baton.ts";
import { inWaitCycle, reportCycles } from "./claims.ts";
import { CoreError } from "./errors.ts";
import { crash, endTurn, handleEvent, restoreAccount, tick } from "./monitor.ts";
import type { AgentEvent, AgentRuntime, Probe, TurnAccess, TurnInput } from "./ports.ts";
import { getAccount, getProject, getSession } from "./projects.ts";
import { announceEligible, dispatch } from "./scheduling.ts";
import { agentOf, createSession, enqueue, markLaunched } from "./sessions.ts";
import type { Core, Session } from "./types.ts";

export interface EngineOptions {
  /** How long an agent may keep its turn after delivering the baton, or after an interruption. */
  graceMs?: number;
  probe?: Probe;
  /** Completes the message of a turn, such as with the documents of the agent. */
  prepare?: (session: Session, message: string) => { prompt: string; mcp?: { url: string; token: string }; access?: TurnAccess };
  /** Runs after each round of launches, such as for the steps of the app itself. */
  afterPump?: () => void;
  onError?: (error: unknown) => void;
}

/**
 * Connects the rules (pure database code) to the CLIs. After anything that may free a slot or
 * hand over a baton, call `pump`, which launches every turn that can start.
 */
export class Engine {
  readonly #core: Core;
  readonly #runtimes: ReadonlyMap<string, AgentRuntime>;
  readonly #graceMs: number;
  readonly #options: EngineOptions;
  readonly #unsubscribe: (() => void)[];
  readonly #turnWaiters = new Map<string, Set<() => void>>();

  constructor(core: Core, runtimes: Record<string, AgentRuntime>, options: EngineOptions = {}) {
    this.#core = core;
    this.#runtimes = new Map(Object.entries(runtimes));
    this.#graceMs = options.graceMs ?? 30_000;
    this.#options = options;
    this.#unsubscribe = [...this.#runtimes.values()].map((r) => r.onEvent((e) => {
      try { this.#onEvent(e); } catch (error) { this.#report(error); }
    }));
  }

  dispose(): void {
    for (const off of this.#unsubscribe) off();
  }

  /** Launches every turn that can start now. */
  pump(): void {
    reportCycles(this.#core);
    for (const id of dispatch(this.#core)) this.#launch(id);
    announceEligible(this.#core);
    this.#options.afterPump?.();
  }

  /** Call it every few seconds. */
  async tick(): Promise<void> {
    tick(this.#core, this.#options.probe);
    const late = this.#core.db.all<Session>(
      "SELECT * FROM session WHERE turn_active = 1 AND launched = 1 AND delivered = 1 AND delivered_at < ?", this.#core.now() - this.#graceMs);
    await Promise.all(late.map((s) => this.#kill(s)));
    this.#notifyTurns();
    this.pump();
  }

  /** Opens a session outside of any task, for the Orchestrator, the Curator or the Interlocutor. */
  openSession(projectId: string, agentId: string, prompt: string, cwd?: string): string {
    const id = this.#core.db.tx(() => {
      const sessionId = createSession(this.#core, projectId, null, agentId);
      if (cwd) this.#core.db.run("UPDATE session SET cwd = ? WHERE id = ?", cwd, sessionId);
      enqueue(this.#core, sessionId, prompt);
      return sessionId;
    });
    this.pump();
    return id;
  }

  /** Takes the baton of a stuck task. A turn that is still active is ended before the transfer, never after. */
  async takeBaton(orchestratorSession: string, taskId: string): Promise<Delivery> {
    const inCycle = (t: Parameters<typeof inWaitCycle>[1]) => inWaitCycle(this.#core, t);
    const { holder } = checkRecoverable(this.#core, orchestratorSession, taskId, inCycle);
    if (holder.turn_active) await this.#endTurns([holder]);
    // Checked again inside the transaction: the agent may have delivered the baton in the meantime.
    const result = takeBaton(this.#core, orchestratorSession, taskId, inCycle);
    this.pump();
    return result;
  }

  /**
   * Asks each turn to end, keeping its session, and ends the process of any that does not in time.
   * With `then`, an agent left holding a baton gets it as its next message, which waits until it may start again.
   */
  async #endTurns(sessions: Session[], then?: string): Promise<void> {
    await Promise.all(sessions.map(async (s) => {
      this.#core.db.run("UPDATE session SET interrupting = 1 WHERE id = ? AND turn_active = 1", s.id);
      const ended = this.#turnEnd(s);
      await this.#runtimeOf(s).interrupt(s.id).catch(this.#report);
      if (!(await ended)) await this.#kill(s);
      if (then && getSession(this.#core, s.id).activity === "idle") enqueue(this.#core, s.id, then);
    }));
  }

  /** The user stops a task, or takes it to work on it. Its agents stop; the one with the baton continues when it is resumed. */
  async pauseTask(projectId: string, taskId: string, take = false): Promise<void> {
    await this.#endTurns(pauseTask(this.#core, projectId, taskId, take ? TAKEN : PAUSED));
    this.pump();
  }

  resumeTask(projectId: string, taskId: string, note?: string): void {
    resumeTask(this.#core, projectId, taskId, note);
    this.pump();
  }

  /** A paused project gets no new task, and the turns of its tasks end. */
  async pauseProject(projectId: string): Promise<void> {
    await this.#endTurns(projectTurns(this.#core, projectId), "The user had paused this project and resumed it now. Continue where you stopped.");
  }

  /** Stops every agent. Nothing starts again until `resumeAll`. */
  async stopAll(): Promise<void> {
    setHalted(this.#core, true);
    await this.#endTurns(activeTurns(this.#core, "1 = 1"), "The user had stopped all agents and resumed them now. Continue where you stopped.");
  }

  resumeAll(): void {
    setHalted(this.#core, false);
    this.pump();
  }

  async cancel(projectId: string, taskId: string): Promise<void> {
    const running = cancelTask(this.#core, projectId, taskId).map((id) => getSession(this.#core, id));
    await Promise.all(running.map((s) => this.#kill(s)));
    this.pump();
  }

  restoreAccount(accountId: string): void {
    restoreAccount(this.#core, accountId);
    this.pump();
  }

  #runtimeOf(s: Session): AgentRuntime {
    const cli = getAccount(this.#core, agentOf(this.#core, s).account_id).cli;
    const runtime = this.#runtimes.get(cli);
    if (!runtime) throw new CoreError("NOT_FOUND", `No adapter for ${cli}`);
    return runtime;
  }

  #launch(sessionId: string): void {
    const c = this.#core;
    const message = markLaunched(c, sessionId);
    const s = getSession(c, sessionId);
    const failed = (error: unknown) => {
      this.#report(error);
      this.#onEvent({ sessionId, turn: s.turn_no, type: "exited" });
    };
    try {
      const agent = agentOf(c, s);
      const extra: Pick<TurnInput, "prompt" | "mcp" | "access"> = this.#options.prepare?.(s, message) ?? { prompt: message };
      const worktree = s.task_id ? c.db.get<{ worktree: string | null }>("SELECT worktree FROM task WHERE id = ?", s.task_id)?.worktree : null;
      this.#runtimeOf(s).runTurn({
        sessionId, turn: s.turn_no, cliSessionId: s.cli_session_id, agent, account: getAccount(c, agent.account_id),
        cwd: worktree ?? s.cwd ?? getProject(c, s.project_id).path, ...extra,
      }).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  #onEvent(e: AgentEvent): void {
    handleEvent(this.#core, e);
    this.#notifyTurns();
    if (e.type === "turn_ended" || e.type === "exited" || e.type === "limit_reached" || e.type === "auth_expired") this.pump();
  }

  /** Ends the process and closes the turn, whatever the CLI reports. */
  async #kill(s: Session): Promise<void> {
    await this.#runtimeOf(s).stop(s.id).catch(this.#report);
    this.#core.db.tx(() => {
      const now = getSession(this.#core, s.id);
      if (!now.turn_active || now.turn_no !== s.turn_no) return;
      if (now.interrupting) endTurn(this.#core, now);
      else crash(this.#core, now);
    });
  }

  #turnEnd(s: Session): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ended: boolean) => {
        clearTimeout(timer);
        this.#turnWaiters.get(s.id)?.delete(check);
        resolve(ended);
      };
      const check = () => { if (!getSession(this.#core, s.id).turn_active) done(true); };
      const timer = setTimeout(() => done(false), this.#graceMs);
      this.#turnWaiters.set(s.id, (this.#turnWaiters.get(s.id) ?? new Set()).add(check));
    });
  }

  #notifyTurns(): void {
    for (const checks of this.#turnWaiters.values()) for (const check of [...checks]) check();
  }

  readonly #report = (error: unknown): void => this.#options.onError?.(error);
}
