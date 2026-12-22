import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ClaudeCodeRuntime, permissionArgs, sandboxSettings } from "../src/adapters/claude-code.ts";
import { CodexRuntime, failure, permissionSettings, toml } from "../src/adapters/codex.ts";
import { FakeRuntime } from "../src/adapters/fake.ts";
import { BatoApp } from "../src/app.ts";
import type { AgentEvent, TurnInput } from "../src/core/ports.ts";
import { addAccount, addAgent, addProject, confirmTask, createTask, getSession, getTask } from "../src/core/projects.ts";
import { startTask } from "../src/core/scheduling.ts";
import { cliEnv, endOrphan, identity } from "../src/platform/processes.ts";
import { baton } from "./helpers.ts";

let dir: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bato-app-")); });
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const promptsDir = join(import.meta.dirname, "../prompts");
const fakeClaude = join(import.meta.dirname, "fake-claude.mjs");
const fakeCodex = join(import.meta.dirname, "fake-codex.mjs");
const until = async (what: () => unknown, ms = 8000) => {
  const end = Date.now() + ms;
  while (!what()) { if (Date.now() > end) throw new Error("Timed out"); await new Promise((r) => setTimeout(r, 10)); }
};

async function open(cli: "fake" | "claude" | "codex") {
  const fake = new FakeRuntime();
  const messages: Record<string, any>[] = [];
  const claude = new ClaudeCodeRuntime({ bin: process.execPath, binArgs: [fakeClaude], onMessage: (_, m) => messages.push(m) });
  const codex = new CodexRuntime({ bin: process.execPath, binArgs: [fakeCodex], onMessage: (_, m) => messages.push(m) });
  const app = new BatoApp({ dataDir: join(dir, "data"), promptsDir, runtimes: { fake, claude, codex }, graceMs: 2000 });
  closers.push(() => app.close());
  await app.start(60_000);
  const c = app.core;
  addProject(c, { id: "p", name: "p", path: dir });
  addAccount(c, { id: "fake", name: "fake", cli: "fake", dir: "/fake" });
  addAccount(c, { id: "acc", name: "acc", cli, dir: join(dir, "acc") });
  for (const role of ["executor", "guardian", "prover"]) addAgent(c, { id: `p-${role}`, name: role, role, accountId: role === "executor" ? "acc" : "fake", projects: ["p"] });
  addAgent(c, { id: "p-orchestrator", name: "o", role: "orchestrator", accountId: "fake", projects: ["p"] });
  const orchestrator = app.engine.openSession("p", "p-orchestrator", "wake");
  const start = (title: string) => {
    const id = createTask(c, { projectId: "p", title, areas: [`src/${title.length}/**`] });
    app.store.writeContract("p", id, { objective: "o", why: "w", criteria: ["c"] });
    confirmTask(c, "p", id);
    const session = startTask(c, orchestrator, { taskId: id, route: "direct", coveredBy: "text_only", reason: "r", agents: { executor: "p-executor", guardian: "p-guardian" } });
    app.engine.pump();
    return { id, session };
  };
  return { app, c, fake, claude, messages, orchestrator, start, s: (id: string) => getSession(c, id) };
}

async function connect(url: string, token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }) as Transport);
  closers.push(() => client.close());
  return {
    tools: async () => (await client.listTools()).tools.map((t) => t.name),
    call: async (name: string, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { error: r.isError === true, text: (r.content as { text: string }[])[0]!.text }; },
  };
}

test("each role sees only its tools, and refusals come back as answers", async () => {
  const { fake, orchestrator, start } = await open("fake");
  const { id, session } = start("one");
  const of = (s: string) => fake.turns.find((t) => t.sessionId === s)!.mcp!;
  const executor = await connect(of(session).url, of(session).token);
  const orch = await connect(of(orchestrator).url, of(orchestrator).token);
  expect(await executor.tools()).toEqual(expect.arrayContaining(["claim_files", "update_journal", "pass_baton"]));
  expect(await executor.tools()).not.toContain("start_task");
  expect(await orch.tools()).toEqual(expect.arrayContaining(["start_task", "take_baton", "get_graph"]));
  expect(JSON.parse((await executor.call("get_task")).text)).toMatchObject({ id, contract: expect.stringContaining("Objetivo") });
  expect(await executor.call("return_baton", { task_id: id, ...baton })).toMatchObject({ error: true, text: expect.stringMatching(/^NOT_CALLED/) });
  expect((await orch.call("take_baton", { task_id: id, reason: "quiet" })).text).toMatch(/^NOT_RECOVERABLE/);
});

test("an agent calls another through the tools and continues in the same session", async () => {
  const { fake, start } = await open("fake");
  const { id, session } = start("one");
  const token = () => fake.turns.at(-1)!.mcp!;
  const first = token();
  await (await connect(first.url, first.token)).call("call_agent", { task_id: id, to_agent: "p-guardian", ...baton, reason: "is main ok?" });
  fake.endTurn(session);
  const asked = fake.turns.at(-1)!;
  expect(asked.prompt).toContain("is main ok?");
  await (await connect(asked.mcp!.url, asked.mcp!.token)).call("return_baton", { task_id: id, ...baton, reason: "yes, it is" });
  fake.endTurn(asked.sessionId);
  expect(fake.turns.at(-1)).toMatchObject({ sessionId: session, cliSessionId: `cli-${session}`, prompt: expect.stringContaining("yes, it is") });
  const status = async (t: string) => (await fetch(first.url, { method: "POST", headers: { Authorization: `Bearer ${t}` } })).status;
  expect(await status(first.token)).toBe(401); // the token of the previous turn is dead
  expect(await status("nope")).toBe(401);
});

test("the server refuses web pages", async () => {
  const { app, fake } = await open("fake");
  const r = await fetch(app.mcp.url, { method: "POST", headers: { Authorization: `Bearer ${fake.turns[0]!.mcp!.token}`, Origin: "https://evil.example" } });
  expect(r.status).toBe(403);
});

test("reserving a new area brings its required documents", async () => {
  const { app, fake, start } = await open("fake");
  app.store.create("p", { type: "rule", summary: "billing rule", body: "round to cents", scope: ["src/billing/**"] }, "user", "x");
  const { id } = start("one");
  const turn = fake.turns.at(-1)!;
  expect(turn.prompt).not.toContain("round to cents");
  const r = await (await connect(turn.mcp!.url, turn.mcp!.token)).call("claim_files", { task_id: id, files: ["src/billing/a.ts"] });
  expect(r.text).toContain("round to cents");
});

test("another session continues from the journal", async () => {
  const { app, c, fake, orchestrator, start } = await open("fake");
  const { id, session } = start("one");
  const t = fake.turns.at(-1)!.mcp!;
  await (await connect(t.url, t.token)).call("update_journal", { task_id: id, content: "## Próximo passo\nnormalizar o e-mail" });
  fake.crash(session);
  await app.engine.takeBaton(orchestrator, id);
  const o = fake.turns.find((x) => x.sessionId === orchestrator)!.mcp!;
  await (await connect(o.url, o.token)).call("assign_task", { task_id: id, to_agent: "p-executor", fresh: true, ...baton });
  const next = fake.turns.at(-1)!;
  expect(next.sessionId).toBe(getTask(c, "p", id).holder_session);
  expect(next.sessionId).not.toBe(session);
  expect(next.prompt).toContain("normalizar o e-mail");
});

// Claude Code adapter, against a program that speaks the same protocol.

test("Claude Code: runs a turn, delivers through the tools and hands over", async () => {
  const { c, fake, messages, start } = await open("claude");
  process.env["ANTHROPIC_API_KEY"] = "must-not-pass";
  closers.push(() => { delete process.env["ANTHROPIC_API_KEY"]; });
  const { id, session } = start("FAKE:deliver");
  await until(() => fake.turns.some((t) => t.agent.role === "guardian"));
  expect(getTask(c, "p", id).state).toBe("awaiting_merge");
  const init = messages.find((m) => m["subtype"] === "init")!;
  expect(init["env"]).not.toContain("ANTHROPIC_API_KEY");
  expect(init["dir"]).toBe(join(dir, "acc"));
  expect(JSON.stringify(init["args"])).not.toContain(fake.turns.at(-1)!.mcp!.token);
  expect(getSession(c, session)).toMatchObject({ activity: "finished", cli_session_id: init["session_id"] });
});

test("Claude Code: a command shows as running, and an interruption keeps the session", async () => {
  const { app, c, messages, orchestrator, start, s } = await open("claude");
  const { id, session } = start("FAKE:command");
  await until(() => messages.some((m) => m["subtype"] === "child"));
  expect(s(session).activity).toBe("running_command");
  c.db.run("UPDATE session SET activity = 'stalled' WHERE id = ?", session);
  await app.engine.takeBaton(orchestrator, id);
  expect(s(session)).toMatchObject({ activity: "idle", turn_active: 0 });
  expect(getTask(c, "p", id).holder_session).toBe(orchestrator);
});

test("Claude Code: stopping ends the commands it had started", async () => {
  const { app, messages, start } = await open("claude");
  const { id } = start("FAKE:command");
  await until(() => messages.some((m) => m["subtype"] === "child"));
  const pid = messages.find((m) => m["subtype"] === "child")!["pid"] as number;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  expect(alive()).toBe(true);
  await app.engine.cancel("p", id);
  await until(() => !alive());
});

test.each([["logged_out", "auth_expired"], ["limit", "limit_reached"], ["crash", "crashed"]])("Claude Code: %s is recognized as %s", async (mode, activity) => {
  const { c, start, s } = await open("claude");
  const { session } = start(`FAKE:${mode}`);
  await until(() => s(session).activity === activity);
  expect(c.db.get<{ status: string }>("SELECT status FROM account WHERE id = 'acc'")!.status).toBe(activity === "crashed" ? "ok" : activity);
});

test("Claude Code: a second turn resumes the same session", async () => {
  const messages: Record<string, any>[] = [];
  const claude = new ClaudeCodeRuntime({ bin: process.execPath, binArgs: [fakeClaude], onMessage: (_, m) => messages.push(m) });
  const events: AgentEvent[] = [];
  claude.onEvent((e) => events.push(e));
  const input = { sessionId: "x", turn: 1, cliSessionId: null, agent: { role: "executor", model: null }, account: { dir }, cwd: dir, prompt: "hi" } as unknown as TurnInput;
  await claude.runTurn(input);
  await until(() => events.some((e) => e.type === "turn_ended"));
  expect(claude.isAlive("x")).toBe(false); // the end is reported only after the process is gone
  const id = (events.find((e) => e.type === "started") as { cliSessionId: string }).cliSessionId;
  await claude.runTurn({ ...input, turn: 2, cliSessionId: id });
  await until(() => events.filter((e) => e.type === "turn_ended").length === 2);
  expect(messages.filter((m) => m["subtype"] === "init").map((m) => m["session_id"])).toEqual([id, id]);
});

test("permissions follow the role, and remote Git is never allowed", () => {
  const executor = permissionArgs("executor", ["/data"]).join(" ");
  expect(executor).toContain("Bash(git push:*)");
  expect(executor).toContain("Read(//data/**)");
  expect(sandboxSettings(["/data"], ["/repo/.git/objects"], "darwin")).toMatchObject({ sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyRead: expect.arrayContaining(["/data", "~/.ssh"]), allowWrite: ["/repo/.git/objects"] } } });
  expect(executor).toContain("Edit(*)");
  const curator = permissionArgs("curator", []);
  expect(curator[curator.indexOf("--allowedTools") + 1]).not.toMatch(/Bash|Edit|Write/);
  expect(cliEnv({ A: "1" }, { OPENAI_API_KEY: "k", CLAUDECODE: "1", PATH: "/bin" })).toEqual({ PATH: "/bin", A: "1" });
});

// Codex adapter, against a program that speaks the same events.

test("Codex: runs a turn, delivers through the tools and hands over", async () => {
  const { c, fake, messages, start } = await open("codex");
  process.env["OPENAI_API_KEY"] = "must-not-pass";
  closers.push(() => { delete process.env["OPENAI_API_KEY"]; });
  const { id, session } = start("FAKE:deliver");
  await until(() => fake.turns.some((t) => t.agent.role === "guardian"));
  expect(getTask(c, "p", id).state).toBe("awaiting_merge");
  const init = messages.find((m) => m["type"] === "thread.started")!;
  expect(init["env"]).not.toContain("OPENAI_API_KEY");
  expect(init["dir"]).toBe(join(dir, "acc"));
  expect(init["prompt"]).toContain(id); // the prompt goes by stdin, not in the arguments
  expect(JSON.stringify(init["args"])).not.toContain(fake.turns.at(-1)!.mcp!.token);
  expect(init["args"]).toEqual(expect.arrayContaining(["--ignore-user-config", "--ignore-rules", "--no-subagents"]));
  expect(getSession(c, session)).toMatchObject({ activity: "finished", cli_session_id: init["thread_id"] });
});

test("Codex: a command shows as running, an interruption keeps the session, and stopping ends the commands", async () => {
  const { app, c, messages, orchestrator, start, s } = await open("codex");
  const { id, session } = start("FAKE:command");
  await until(() => messages.some((m) => m["item"]?.type === "fake_child"));
  expect(s(session).activity).toBe("running_command");
  const pid = messages.find((m) => m["item"]?.type === "fake_child")!["item"].pid as number;
  c.db.run("UPDATE session SET activity = 'stalled' WHERE id = ?", session);
  await app.engine.takeBaton(orchestrator, id);
  expect(s(session)).toMatchObject({ activity: "idle", turn_active: 0 });
  expect(getTask(c, "p", id).holder_session).toBe(orchestrator);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await until(() => !alive());
});

test.each([["logged_out", "auth_expired"], ["limit", "limit_reached"], ["crash", "crashed"]])("Codex: %s is recognized as %s", async (mode, activity) => {
  const { c, start, s } = await open("codex");
  const { session } = start(`FAKE:${mode}`);
  await until(() => s(session).activity === activity);
  expect(c.db.get<{ status: string }>("SELECT status FROM account WHERE id = 'acc'")!.status).toBe(activity === "crashed" ? "ok" : activity);
});

test("Codex: a second turn resumes the same session", async () => {
  const messages: Record<string, any>[] = [];
  const codex = new CodexRuntime({ bin: process.execPath, binArgs: [fakeCodex], onMessage: (_, m) => messages.push(m) });
  const events: AgentEvent[] = [];
  codex.onEvent((e) => events.push(e));
  const input = { sessionId: "x", turn: 1, cliSessionId: null, agent: { role: "executor", model: "gpt-x" }, account: { dir }, cwd: dir, prompt: "hi" } as unknown as TurnInput;
  await codex.runTurn(input);
  await until(() => events.some((e) => e.type === "turn_ended"));
  expect(codex.isAlive("x")).toBe(false);
  const id = (events.find((e) => e.type === "started") as { cliSessionId: string }).cliSessionId;
  await codex.runTurn({ ...input, turn: 2, cliSessionId: id });
  await until(() => events.filter((e) => e.type === "turn_ended").length === 2);
  const starts = messages.filter((m) => m["type"] === "thread.started");
  expect(starts.map((m) => m["thread_id"])).toEqual([id, id]);
  expect(starts[1]!["args"]).not.toContain("--no-subagents"); // the CLI refuses it on a resumed session
  expect(starts[1]!["args"]).toEqual(expect.arrayContaining(["--model", "gpt-x"]));
});

test("Codex: permissions follow the role, the network reaches only package registries, and the login is the subscription", () => {
  const executor = permissionSettings("executor", ["/data"], ["/repo/.git/objects"]);
  expect(executor).toMatchObject({ approval_policy: "never", default_permissions: "bato", forced_login_method: "chatgpt", web_search: "disabled", "features.network_proxy": true });
  const profile = (executor["permissions"] as any).bato;
  expect(profile).toMatchObject({ extends: ":workspace", filesystem: { "/data": "deny", "~/.ssh": "deny", "/repo/.git/objects": "write" } });
  expect(profile.network.domains).toMatchObject({ "registry.npmjs.org": "allow", "**.github.com": "deny" });
  const curator = (permissionSettings("curator", [], ["/x"])["permissions"] as any).bato;
  expect(curator.extends).toBe(":read-only");
  expect(curator.network).toBeUndefined();
  expect(curator.filesystem["/x"]).toBeUndefined();
  expect(toml({ a: "x\"y", b: [1, true], "c.d": { e: "f" } })).toBe('{"a" = "x\\"y", "b" = [1, true], "c.d" = {"e" = "f"}}');
  expect(failure("Error: Not logged in. Run `codex login`")).toBe("auth_expired");
  expect(failure("You've hit your usage limit")).toBe("limit_reached");
  expect(failure("stream disconnected")).toBeUndefined();
});

test.skipIf(process.platform === "win32")("a program that outlives the app is ended when it starts again, and its turn counts as crashed", async () => {
  const { app, messages, start } = await open("claude");
  const { session } = start("FAKE:command");
  await until(() => messages.some((m) => m["subtype"] === "child") && app.core.db.get("SELECT 1 FROM session WHERE id = ? AND pid IS NOT NULL", session));
  const pid = messages.find((m) => m["subtype"] === "child")!["pid"] as number;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await app.close(); // as if the app had died: nobody ended the agent
  expect(alive()).toBe(true);
  const again = new BatoApp({ dataDir: join(dir, "data"), promptsDir, runtimes: { claude: new ClaudeCodeRuntime({ bin: process.execPath, binArgs: [fakeClaude] }) }, graceMs: 2000 });
  closers.push(() => again.close());
  await again.start(60_000);
  await until(() => !alive());
  expect(getSession(again.core, session)).toMatchObject({ activity: "crashed", pid: null });
});

test.skipIf(process.platform === "win32")("only the same program, started at the same time, is ended after a restart", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { detached: true, stdio: "ignore" });
  closers.push(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } });
  await new Promise((r) => child.once("spawn", r));
  const since = (await identity(child.pid))!;
  expect(since).toMatch(/\d{4}/);
  expect(await endOrphan(child.pid!, "Mon Jan  1 00:00:00 2001")).toBe(false); // another program that got the same number
  expect(await endOrphan(process.pid, since)).toBe(false); // not a group the app started
  expect(await endOrphan(child.pid!, since)).toBe(true);
  await until(() => child.exitCode !== null || child.signalCode !== null);
});
