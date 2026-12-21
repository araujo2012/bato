import type { AgentEvent, AgentRuntime, TurnInput } from "../core/ports.ts";

type Body = AgentEvent extends infer E ? (E extends unknown ? Omit<E, "sessionId" | "turn"> : never) : never;

/** An agent without a model. Tests decide what each turn does. */
export class FakeRuntime implements AgentRuntime {
  /** Every turn ever started, in order. */
  readonly turns: TurnInput[] = [];
  readonly calls: string[] = [];
  ignoreInterrupt = false;
  failNext = false;
  readonly #live = new Map<string, TurnInput>();
  readonly #listeners = new Set<(e: AgentEvent) => void>();

  onEvent(listener: (e: AgentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async runTurn(input: TurnInput): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("The CLI did not start");
    }
    this.turns.push(input);
    this.#live.set(input.sessionId, input);
    this.emit(input.sessionId, { type: "started", cliSessionId: input.cliSessionId ?? `cli-${input.sessionId}` });
  }

  async interrupt(sessionId: string): Promise<void> {
    this.calls.push(`interrupt:${sessionId}`);
    if (!this.ignoreInterrupt) this.endTurn(sessionId);
  }

  async stop(sessionId: string): Promise<void> {
    this.calls.push(`stop:${sessionId}`);
    if (this.#live.has(sessionId)) this.crash(sessionId);
  }

  isLive(sessionId: string): boolean {
    return this.#live.has(sessionId);
  }

  emit(sessionId: string, body: Body, turn = this.#live.get(sessionId)?.turn ?? 0): void {
    for (const listener of this.#listeners) listener({ sessionId, turn, ...body } as AgentEvent);
  }

  endTurn(sessionId: string): void {
    this.#end(sessionId, { type: "turn_ended" });
  }

  crash(sessionId: string): void {
    this.#end(sessionId, { type: "exited" });
  }

  #end(sessionId: string, body: Body): void {
    const input = this.#live.get(sessionId);
    if (!input) throw new Error(`No live turn in ${sessionId}`);
    this.#live.delete(sessionId);
    this.emit(sessionId, body, input.turn);
  }
}
