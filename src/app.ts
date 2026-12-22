import { endOrphan } from "./platform/processes.ts";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Coordinator } from "./coordinator.ts";
import { Engine, type EngineOptions } from "./core/engine.ts";
import { recoverAfterRestart } from "./core/monitor.ts";
import type { AgentRuntime } from "./core/ports.ts";
import type { Core, Session } from "./core/types.ts";
import { buildContext, changesSince, newInstructions } from "./docs/context.ts";
import { DocStore } from "./docs/store.ts";
import type { Host } from "./git/host.ts";
import { Pipeline } from "./git/pipeline.ts";
import { BatoMcp } from "./mcp/server.ts";
import { issueToken } from "./mcp/tokens.ts";
import { type CommandRunner, runCommand } from "./platform/commands.ts";
import { Db } from "./storage/db.ts";

export interface AppOptions extends Omit<EngineOptions, "prepare" | "afterPump"> {
  dataDir: string;
  promptsDir: string;
  runtimes: Record<string, AgentRuntime>;
  now?: () => number;
  /** Without it, tasks run in the folder of the project, with no branches or validations. */
  git?: { worktreesDir: string; cacheDir: string; host: Host; run?: CommandRunner };
  contextBudget?: number;
  /** Events closer than this wake the Orchestrator only once. */
  groupMs?: number;
}

/** Everything Bato does, without a window. The interface and the tests use this same class. */
export class BatoApp {
  readonly core: Core;
  readonly store: DocStore;
  readonly engine: Engine;
  readonly mcp: BatoMcp;
  readonly pipeline: Pipeline | undefined;
  readonly coordinator: Coordinator;
  readonly dataDir: string;
  readonly #options: AppOptions;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: AppOptions) {
    this.#options = options;
    this.dataDir = resolve(options.dataDir);
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.core = { db: new Db(join(this.dataDir, "bato.db")), now: options.now ?? Date.now, gates: options.git !== undefined };
    this.store = new DocStore(this.core, this.dataDir);
    this.engine = new Engine(this.core, options.runtimes, { ...options, prepare: (s, m) => this.#prepare(s, m), afterPump: () => { this.pipeline?.run(); this.coordinator.run(); } });
    this.pipeline = options.git && new Pipeline({
      core: this.core, store: this.store, run: runCommand, ...options.git, deny: [this.dataDir],
      onChange: () => this.engine.pump(), ...(options.onError ? { onError: options.onError } : {}),
    });
    this.coordinator = new Coordinator({ core: this.core, store: this.store, engine: this.engine, pipeline: this.pipeline, groupMs: options.groupMs ?? 3000, ...(options.onError ? { onError: options.onError } : {}) });
    this.mcp = new BatoMcp({ core: this.core, engine: this.engine, store: this.store, pipeline: this.pipeline }, options.onError);
  }

  async start(tickMs = 5000): Promise<void> {
    await this.mcp.listen();
    // Programs of the last run that are still at work end first: their turns are taken as crashed below.
    for (const s of this.core.db.all<{ pid: number; pid_since: string }>("SELECT pid, pid_since FROM session WHERE turn_active = 1 AND pid IS NOT NULL")) {
      await endOrphan(s.pid, s.pid_since);
    }
    recoverAfterRestart(this.core);
    this.engine.pump();
    this.#timer = setInterval(() => void this.engine.tick().catch((e: unknown) => this.#options.onError?.(e)), tickMs);
  }

  #closed = false;

  /** Safe to call twice. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    await this.pipeline?.close();
    this.engine.dispose();
    await this.mcp.close();
    this.core.db.close();
  }

  /** The first turn gets the whole context. The following ones get only what changed. */
  #prepare(s: Session, message: string) {
    const prompt = s.cli_session_id
      ? [newInstructions(this.core, s.id, this.#options.promptsDir), message, changesSince(this.core, this.store, s.id)].filter(Boolean).join("\n\n")
      : `${buildContext(this.core, this.store, s.id, { promptsDir: this.#options.promptsDir, map: (p, areas) => this.pipeline?.mapExcerpt(p, areas), ...(this.#options.contextBudget ? { budget: this.#options.contextBudget } : {}) }).text}\n\n## Agora\n${message}`;
    return { prompt, mcp: { url: this.mcp.url, token: issueToken(this.core, s.id) }, ...(this.pipeline ? { access: this.pipeline.access(s) } : {}) };
  }
}
