import { type ChildProcessWithoutNullStreams, execFile } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentEvent, AgentRuntime, TurnInput } from "../core/ports.ts";
import { PACKAGE_DOMAINS, SECRET_FOLDERS } from "../platform/commands.ts";
import { cliEnv, endTree, identity, launch, locate } from "../platform/processes.ts";

export interface CodexOptions {
  /** Path of the program. By default it is searched. */
  bin?: string;
  /** Extra arguments before the others. Used by the tests. */
  binArgs?: string[];
  /** Folders the agents may not read, such as the data of the app and of other accounts. */
  deny?: string[];
  /** Everything the CLI reports, for the live view. */
  onMessage?: (sessionId: string, message: Record<string, unknown>) => void;
}

/** Roles that only read the code. */
const READ_ONLY = ["interlocutor", "orchestrator", "curator"];
/** The subscription, never an API key, and the login kept in the account's own folder. */
const ACCOUNT = { forced_login_method: "chatgpt", cli_auth_credentials_store: "file" };

const found = (): string => {
  const bin = locate("codex");
  if (!bin) throw new Error("O Codex não foi encontrado neste computador");
  return bin;
};

/** Writes a value as TOML, which is how Codex reads the settings given on the command line. */
export function toml(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(", ")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${toml(v)}`).join(", ")}}`;
  throw new Error(`Cannot write ${String(value)} as TOML`);
}

const settings = (values: Record<string, unknown>): string[] => Object.entries(values).flatMap(([k, v]) => ["-c", `${k}=${toml(v)}`]);

/** The terminal of the login. The user finishes it in the official flow, and the app never sees the credentials. */
export function codexLogin(dir: string): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  return { file: found(), args: ["login", ...settings(ACCOUNT)], env: cliEnv({ CODEX_HOME: dir }) };
}

/** Asks the CLI itself. A login by API key would be charged by use, so it does not count. */
export function checkCodexAuth(dir: string): Promise<"ok" | "expired" | "unknown"> {
  return new Promise((resolve) => {
    try {
      execFile(found(), ["login", "status", ...settings(ACCOUNT)], { env: cliEnv({ CODEX_HOME: dir }), timeout: 15_000 }, (error, stdout, stderr) => {
        const text = `${stdout}\n${stderr}`;
        if (/not logged in/i.test(text)) resolve("expired");
        else if (!error && /chatgpt/i.test(text)) resolve("ok");
        else resolve("unknown");
      });
    } catch { resolve("unknown"); }
  });
}

/**
 * What a turn may do, in Codex's own permission profile. Its sandbox covers the shell commands and the edits.
 * Agents that only read get no writing and no network. The others write in the working folder and reach only package registries.
 */
export function permissionSettings(role: string, deny: string[], write: string[] = []): Record<string, unknown> {
  const readOnly = READ_ONLY.includes(role);
  const filesystem: Record<string, string> = {};
  for (const d of [...SECRET_FOLDERS, ...deny]) filesystem[d] = "deny";
  if (!readOnly) for (const w of write) filesystem[w] = "write";
  const profile: Record<string, unknown> = { extends: readOnly ? ":read-only" : ":workspace", filesystem };
  if (!readOnly) {
    const domains: Record<string, string> = Object.fromEntries(PACKAGE_DOMAINS.map((d) => [d, "allow"]));
    domains["**.github.com"] = "deny";
    profile["network"] = { enabled: true, allow_local_binding: true, domains };
  }
  return {
    // Nobody is there to answer a question, so what is not allowed is refused.
    approval_policy: "never",
    default_permissions: "bato",
    permissions: { bato: profile },
    ...(readOnly ? {} : { "features.network_proxy": true }),
    web_search: "disabled",
    ...ACCOUNT,
  };
}

interface Live { child: ChildProcessWithoutNullStreams; input: TurnInput; over: boolean; end?: Body; interrupted: boolean; commands: Set<string>; errors: string }
type Body = AgentEvent extends infer E ? (E extends unknown ? Omit<E, "sessionId" | "turn"> : never) : never;

/** Reads why a turn failed. Without a clear sign, it is a plain failure. */
export function failure(message: string): "limit_reached" | "auth_expired" | undefined {
  if (/usage limit|rate limit|too many requests|\b429\b|quota/i.test(message)) return "limit_reached";
  if (/not logged in|log ?in again|unauthori[sz]ed|\b401\b|expired.*(token|session)|(token|session).*expired|codex login/i.test(message)) return "auth_expired";
  return undefined;
}

/** Runs the official Codex, one process per turn, through `codex exec --json`. */
export class CodexRuntime implements AgentRuntime {
  readonly #options: CodexOptions;
  readonly #live = new Map<string, Live>();
  readonly #listeners = new Set<(e: AgentEvent) => void>();

  constructor(options: CodexOptions = {}) {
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
    const deny = [...new Set([...(this.#options.deny ?? []), ...(input.access?.deny ?? [])])];
    const values: Record<string, unknown> = {
      ...permissionSettings(input.agent.role, deny, input.access?.write),
      // The variable keeps the token out of the list of processes.
      ...(input.mcp ? { "mcp_servers.bato": { url: input.mcp.url, bearer_token_env_var: "BATO_TOKEN", default_tools_approval_mode: "approve", required: true } } : {}),
    };
    const args = [...(this.#options.binArgs ?? []), "exec", "--json",
      // Only what the app gives: no settings, rules or hooks of the user, and the repository is not trusted.
      "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
      // Chosen once: a resumed session keeps it.
      ...(input.cliSessionId ? [] : ["--no-subagents"]),
      "-C", input.cwd, ...settings(values),
      ...(input.agent.model ? ["--model", input.agent.model] : []),
      ...(input.cliSessionId ? ["resume", input.cliSessionId] : []), "-"];
    const child = launch(bin, args, { cwd: input.cwd, env: cliEnv({ ...input.access?.env, CODEX_HOME: input.account.dir, ...(input.mcp ? { BATO_TOKEN: input.mcp.token } : {}) }) });
    const live: Live = { child, input, over: false, interrupted: false, commands: new Set(), errors: "" };
    this.#live.set(input.sessionId, live);
    child.stdin.on("error", () => {}); // the exit event tells the story
    // Some failures, such as being logged out, come only as text, before any event.
    child.stderr.setEncoding("utf8").on("data", (d: string) => { if (live.errors.length < 4000) live.errors += d; });
    createInterface({ input: child.stdout }).on("line", (line) => this.#read(live, line));
    // The end is reported only after the process is gone, so the next agent never shares the folder with it.
    child.once("close", () => {
      const reason = failure(live.errors);
      this.#over(live, live.end ?? (live.interrupted ? { type: "turn_ended" } : reason ? { type: reason } : { type: "exited" }));
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => {
        void identity(child.pid).then((since) => { if (since && !live.over) this.#emit(live, { type: "process", pid: child.pid!, since }); });
        resolve();
      });
      child.once("error", (e) => { this.#live.delete(input.sessionId); live.over = true; reject(e); });
    });
    child.stdin.end(input.prompt);
  }

  /** `codex exec` has no message to end a turn, so the process ends. The session stays saved and is resumed later. */
  async interrupt(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (!live) return;
    live.interrupted = true;
    await endTree(live.child);
  }

  async stop(sessionId: string): Promise<void> {
    const live = this.#live.get(sessionId);
    if (live) await endTree(live.child);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.#live.keys()].map((id) => this.stop(id)));
  }

  #emit(live: Live, body: Body): void {
    for (const l of this.#listeners) l({ sessionId: live.input.sessionId, turn: live.input.turn, ...body } as AgentEvent);
  }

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
    const type = String(m["type"]);
    if (type === "thread.started") return this.#emit(live, { type: "started", cliSessionId: String(m["thread_id"]) });
    if (type === "item.started" || type === "item.updated" || type === "item.completed") return this.#item(live, type, m["item"] ?? {});
    if (type === "turn.completed") return this.#ending(live, { type: "turn_ended", usage: m["usage"] });
    if (type === "turn.failed" || type === "error") {
      const reason = failure(String(m["error"]?.message ?? m["message"] ?? ""));
      if (reason) return this.#ending(live, { type: reason });
      if (type === "turn.failed") return this.#ending(live, { type: "exited" });
      return; // an error that the CLI may still recover from, such as a retry
    }
    this.#emit(live, { type: "output" });
  }

  #item(live: Live, type: string, item: Record<string, any>): void {
    const id = String(item["id"]);
    if (item["type"] === "command_execution") {
      if (type === "item.started" && !live.commands.has(id)) { live.commands.add(id); return this.#emit(live, { type: "command_started" }); }
      if (type === "item.completed" && live.commands.delete(id) && live.commands.size === 0) return this.#emit(live, { type: "command_ended" });
      return this.#emit(live, { type: "output" });
    }
    if (type === "item.started" && live.commands.size === 0 && (item["type"] === "mcp_tool_call" || item["type"] === "file_change")) {
      return this.#emit(live, { type: "tool_used", tool: item["type"] === "mcp_tool_call" ? String(item["tool"] ?? "mcp") : "edit" });
    }
    this.#emit(live, { type: "output" });
  }

  /** The turn is over. The process should leave by itself, and is ended if it does not. */
  #ending(live: Live, body: Body): void {
    live.end ??= body;
    const timer = setTimeout(() => void endTree(live.child), 5000);
    live.child.once("close", () => clearTimeout(timer));
  }
}
