import { type ChildProcessWithoutNullStreams, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { AgentEvent, AgentRuntime, TurnInput } from "../core/ports.ts";
import { PACKAGE_DOMAINS, SECRET_FOLDERS } from "../platform/commands.ts";
import { cliEnv, endTree, identity, launch, locate } from "../platform/processes.ts";

export interface ClaudeOptions {
  /** Path of the program. By default it is searched. */
  bin?: string;
  /** Extra arguments before the others. Used by the tests. */
  binArgs?: string[];
  /** Folders the agents may not read, such as the data of the app and of other accounts. */
  deny?: string[];
  /** Everything the CLI reports, for the live view. */
  onMessage?: (sessionId: string, message: Record<string, unknown>) => void;
}

const REMOTE = ["Bash(git push:*)", "Bash(git remote:*)", "Bash(gh:*)"];
const EDIT = ["Edit", "Write", "NotebookEdit"];
/** Roles that only read the code. */
const READ_ONLY = ["interlocutor", "orchestrator", "curator"];

/** The terminal of the login. The user finishes it in the official flow, and the app never sees the credentials. */
export function claudeLogin(dir: string): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  return { file: found(), args: ["auth", "login", "--claudeai"], env: cliEnv({ CLAUDE_CONFIG_DIR: dir }) };
}

const found = (): string => {
  const bin = locate("claude");
  if (!bin) throw new Error("O Claude Code não foi encontrado neste computador");
  return bin;
};

/** Asks the CLI itself. Without a clear answer, says so instead of guessing. */
export function checkClaudeAuth(dir: string): Promise<"ok" | "expired" | "unknown"> {
  return new Promise((resolve) => {
    try {
      execFile(found(), ["auth", "status", "--json"], { env: cliEnv({ CLAUDE_CONFIG_DIR: dir }), timeout: 15_000 }, (_, stdout) => {
        try { resolve((JSON.parse(stdout) as { loggedIn: boolean }).loggedIn ? "ok" : "expired"); } catch { resolve("unknown"); }
      });
    } catch { resolve("unknown"); }
  });
}

export function permissionArgs(role: string, deny: string[]): string[] {
  const readOnly = READ_ONLY.includes(role);
  // With (*), only the working folder is allowed. The bare name would allow the whole disk.
  const allowed = ["mcp__bato", "Read(*)", "Glob", "Grep", ...(readOnly ? [] : ["Bash", ...EDIT.map((t) => `${t}(*)`), "Task"])];
  const denied = [...REMOTE, ...deny.map((d) => `Read(/${d.replaceAll("\\", "/")}/**)`), ...(readOnly ? ["Bash", ...EDIT] : [])];
  // dontAsk refuses what is not allowed, instead of waiting for someone to answer.
  // Leaves out the CLI's own ways to schedule work or reach other sessions, which would go around the baton.
  const tools = ["Read", "Glob", "Grep", "ToolSearch", ...(readOnly ? [] : ["Bash", ...EDIT, "Task"])];
  return ["--tools", tools.join(","), "--permission-mode", "dontAsk", "--allowedTools", allowed.join(","), "--disallowedTools", denied.join(",")];
}

/**
 * Rules on tools do not cover what a shell command does, so commands also run in the CLI's own sandbox.
 * It does not exist on native Windows, where only the rules above apply.
 */
export function sandboxSettings(deny: string[], write: string[] = [], platform = process.platform): Record<string, unknown> {
  if (platform === "win32") return {};
  return {
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
      filesystem: { denyRead: [...SECRET_FOLDERS, ...deny], denyWrite: deny, ...(write.length ? { allowWrite: write } : {}) },
      network: { allowLocalBinding: true, allowedDomains: PACKAGE_DOMAINS, deniedDomains: ["github.com", "*.github.com"] },
    },
  };
}

interface Live { child: ChildProcessWithoutNullStreams; input: TurnInput; over: boolean; reason?: "limit_reached" | "auth_expired"; commands: Set<string> }
type Body = AgentEvent extends infer E ? (E extends unknown ? Omit<E, "sessionId" | "turn"> : never) : never;

/** Runs the official Claude Code, one process per turn, through its structured mode. */
export class ClaudeCodeRuntime implements AgentRuntime {
  readonly #options: ClaudeOptions;
  readonly #live = new Map<string, Live>();
  readonly #listeners = new Set<(e: AgentEvent) => void>();

  constructor(options: ClaudeOptions = {}) {
    this.#options = options;
  }

  onEvent(listener: (e: AgentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  isAlive(sessionId: string): boolean {
    return this.#live.has(sessionId);
  }

  async runTurn(input: TurnInput): Promise<void> {
    const bin = this.#options.bin ?? found();
    if (this.#live.has(input.sessionId)) throw new Error("This session already has a process");
    const cliSessionId = input.cliSessionId ?? randomUUID();
    const deny = [...new Set([...(this.#options.deny ?? []), ...(input.access?.deny ?? [])])];
    const args = [...(this.#options.binArgs ?? []), "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      // Only what the app gives: no hooks, servers or settings of the user or the repository.
      "--setting-sources", "", "--strict-mcp-config",
      "--settings", JSON.stringify(sandboxSettings(deny, input.access?.write)),
      ...permissionArgs(input.agent.role, deny),
      ...(input.agent.model ? ["--model", input.agent.model] : []),
      ...(input.cliSessionId ? ["--resume", input.cliSessionId] : ["--session-id", cliSessionId]),
      // The variable keeps the token out of the list of processes.
      ...(input.mcp ? ["--mcp-config", JSON.stringify({ mcpServers: { bato: { type: "http", url: input.mcp.url, headers: { Authorization: "Bearer ${BATO_TOKEN}" } } } })] : [])];
    const child = launch(bin, args, { cwd: input.cwd, env: cliEnv({ ...input.access?.env, CLAUDE_CONFIG_DIR: input.account.dir, ...(input.mcp ? { BATO_TOKEN: input.mcp.token } : {}) }) });
    const live: Live = { child, input, over: false, commands: new Set() };
    this.#live.set(input.sessionId, live);
    child.stdin.on("error", () => {}); // the exit event tells the story
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", (line) => this.#read(live, line));
    child.once("close", () => this.#over(live, { type: "exited" }));
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => {
        void identity(child.pid).then((since) => { if (since && !live.over) this.#emit(live, { type: "process", pid: child.pid!, since }); });
        resolve();
      });
      child.once("error", (e) => { this.#live.delete(input.sessionId); live.over = true; reject(e); });
    });
    this.#send(live, { type: "user", message: { role: "user", content: [{ type: "text", text: input.prompt }] } });
  }

  async interrupt(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (live) this.#send(live, { type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" } });
  }

  async stop(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (live) await endTree(live.child);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#live.keys()].map((id) => this.stop(id)));
  }

  #send(live: Live, message: unknown): void {
    live.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #emit(live: Live, body: Body): void {
    for (const l of this.#listeners) l({ sessionId: live.input.sessionId, turn: live.input.turn, ...body } as AgentEvent);
  }

  /** Reports the end of the turn once, and only after the process is gone, so the next agent never shares the folder with it. */
  #over(live: Live, body: Body): void {
    if (live.over) return;
    live.over = true;
    this.#live.delete(live.input.sessionId);
    this.#emit(live, body);
  }

  #read(live: Live, line: string): void {
    let m: Record<string, any>;
    try { m = JSON.parse(line) as Record<string, any>; } catch { return; }
    if (live.over || typeof m !== "object" || m === null) return;
    this.#options.onMessage?.(live.input.sessionId, m);
    if (m["type"] === "system" && m["subtype"] === "init") return this.#emit(live, { type: "started", cliSessionId: String(m["session_id"]) });
    if (m["type"] === "assistant") {
      const error: unknown = m["error"];
      if (error === "rate_limit" || error === "billing_error") live.reason = "limit_reached";
      if (error === "authentication_failed" || error === "oauth_org_not_allowed") live.reason = "auth_expired";
      let used = false;
      for (const block of (m["message"]?.content ?? []) as { type: string; name: string; id: string }[]) {
        if (block.type !== "tool_use") continue;
        used = true;
        // Subagents and shell commands can be silent for long, so both follow the limit of commands.
        if (block.name === "Bash" || block.name === "Task") { live.commands.add(block.id); this.#emit(live, { type: "command_started" }); }
        else if (live.commands.size === 0) this.#emit(live, { type: "tool_used", tool: block.name });
      }
      if (!used) this.#emit(live, { type: "output" });
      return;
    }
    if (m["type"] === "user") {
      for (const block of (Array.isArray(m["message"]?.content) ? m["message"].content : []) as { type: string; tool_use_id: string }[]) {
        if (block.type === "tool_result" && live.commands.delete(block.tool_use_id) && live.commands.size === 0) this.#emit(live, { type: "command_ended" });
      }
      return;
    }
    if (m["type"] === "result") return void this.#finish(live, m);
    this.#emit(live, { type: "output" });
  }

  async #finish(live: Live, m: Record<string, any>): Promise<void> {
    // `subtype` can say success for a turn that failed, such as when logged out. `is_error` is what counts.
    if (m["is_error"] && !live.reason && /not logged in|\/login|authentication/i.test(String(m["result"] ?? ""))) live.reason = "auth_expired";
    live.child.stdin.end();
    const closed = new Promise<void>((resolve) => (live.child.exitCode !== null || live.child.signalCode !== null ? resolve() : live.child.once("exit", () => resolve())));
    // Set before waiting: the exit that follows a result is not a crash.
    const body: Body = m["is_error"] && live.reason ? { type: live.reason } : { type: "turn_ended", usage: { ...m["usage"], cost: m["total_cost_usd"] } };
    live.child.removeAllListeners("close");
    const timer = setTimeout(() => void endTree(live.child), 5000);
    await closed;
    clearTimeout(timer);
    this.#over(live, body);
  }
}
