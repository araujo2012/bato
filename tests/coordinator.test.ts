import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { FakeRuntime } from "../src/adapters/fake.ts";
import { BatoApp } from "../src/app.ts";
import { completeMerge } from "../src/core/baton.ts";
import { addAccount, addAgent, addProject, confirmTask, createTask, getSession, getTask } from "../src/core/projects.ts";
import { runTool } from "../src/mcp/tools.ts";
import { baton } from "./helpers.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

async function world(o: { maxParallel?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bato-coord-"));
  let time = 1_000_000;
  const fake = new FakeRuntime();
  const errors: unknown[] = [];
  const app = new BatoApp({ dataDir: join(dir, "data"), promptsDir: join(import.meta.dirname, "../prompts"), runtimes: { fake }, graceMs: 50, now: () => time, groupMs: 0, onError: (e) => errors.push(e) });
  await app.start(3_600_000);
  closers.push(async () => { await app.close(); expect(errors).toEqual([]); rmSync(dir, { recursive: true, force: true }); });
  const c = app.core;
  addProject(c, { id: "p", name: "p", path: dir, maxParallel: o.maxParallel ?? 3 });
  addAccount(c, { id: "acc", name: "acc", cli: "fake", dir: "/acc", maxSessions: 20 });
  for (const role of ["executor", "prover", "guardian", "orchestrator", "curator"]) addAgent(c, { id: `p-${role}`, name: role, role, accountId: "acc", projects: ["p"] });
  const w = {
    app, c, fake,
    advance: async (ms: number) => { time += ms; await app.engine.tick(); },
    task: (title: string, areas: string[], dependsOn: string[] = []) => {
      const id = createTask(c, { projectId: "p", title, areas, dependsOn });
      app.store.writeContract("p", id, { objective: "o", why: "w", criteria: ["c"] });
      confirmTask(c, "p", id);
      app.engine.pump();
      return id;
    },
    /** Turns of a role, in order, with the session of each. */
    turns: (role: string) => fake.turns.filter((t) => t.agent.role === role),
    last: (role: string) => w.turns(role).at(-1)!,
    call: (session: string, name: string, args: object) => runTool({ core: c, engine: app.engine, store: app.store }, session, name, args),
    ok: async (session: string, name: string, args: object) => {
      const r = await w.call(session, name, args);
      if (r.isError) throw new Error(r.text);
      return r.text;
    },
    /** Ends the turns of the Orchestrator, as one that has nothing to do. */
    settle: () => { for (let live = w.turns("orchestrator").filter((t) => fake.isLive(t.sessionId)); live.length; live = w.turns("orchestrator").filter((t) => fake.isLive(t.sessionId))) for (const t of live) w.end(t.sessionId); },
    holder: (id: string) => getTask(c, "p", id).holder_session!,
    end: (session: string) => { fake.endTurn(session); app.engine.pump(); },
    start: (orch: string, id: string) => w.ok(orch, "start_task", { task_id: id, route: "direct", covered_by: "existing_tests", reason: "simple", executor: "p-executor", guardian: "p-guardian" }),
    /** Executor to Guardian to the merge, without git. */
    finish: async (id: string) => {
      const executor = w.holder(id);
      await w.ok(executor, "pass_baton", { task_id: id, to_agent: "p-guardian", ...baton });
      w.end(executor);
      const guardian = w.holder(id);
      completeMerge(c, guardian, id, "abcdef0");
      w.end(guardian);
    },
  };
  return w;
}

test("the Orchestrator wakes for events, together, respects dependencies and limits, and never runs for nothing", async () => {
  const w = await world({ maxParallel: 1 });
  const [a, b, c] = [w.task("a", ["src/a/**"]), "", ""];
  const b2 = w.task("b", ["src/b/**"], [a]);
  const c2 = w.task("c", ["src/c/**"]);
  void b; void c;
  // The three tasks came together: only the first wake happened before the others existed.
  const first = w.turns("orchestrator");
  expect(first.length).toBeGreaterThanOrEqual(1);
  const orch = first.at(-1)!.sessionId;
  expect(first.map((t) => t.prompt).join("\n")).toContain(`${a} pode começar`);
  await w.ok(orch, "start_task", { task_id: a, route: "direct", covered_by: "existing_tests", reason: "first", executor: "p-executor", guardian: "p-guardian" });
  expect((await w.call(orch, "start_task", { task_id: b2, route: "direct", covered_by: "existing_tests", reason: "x", executor: "p-executor", guardian: "p-guardian" })).text).toMatch(/dependency_pending/);
  expect((await w.call(orch, "start_task", { task_id: c2, route: "direct", covered_by: "existing_tests", reason: "x", executor: "p-executor", guardian: "p-guardian" })).text).toMatch(/no_project_slot/);
  w.settle(); // b and c arrived during the first turn, so there was one more wake, which does nothing
  const before = w.turns("orchestrator").length;
  expect(before).toBeLessThanOrEqual(3);
  await w.advance(1000);
  expect(w.turns("orchestrator")).toHaveLength(before);

  await w.finish(a);
  const wake = w.last("orchestrator");
  expect(w.turns("orchestrator")).toHaveLength(before + 1);
  expect(wake.prompt).toMatch(new RegExp(`${a} foi concluída[\\s\\S]*${b2} pode começar|${b2} pode começar[\\s\\S]*${a} foi concluída`));
  expect(wake.prompt).toContain(`- ${b2} "b": ready, áreas src/b/**, impedimentos: nenhum`);
  expect(wake.prompt).toMatch(/Concluídas por último: T-1 "a"/);
  expect(wake.prompt).toContain("- p-executor: executor");
  await w.start(wake.sessionId, b2);
  w.end(wake.sessionId);
  expect(w.c.db.all("SELECT task_id, decision FROM orchestrator_decision ORDER BY id")).toEqual([{ task_id: a, decision: "start:direct" }, { task_id: b2, decision: "start:direct" }]);
});

test("a long command is not a stuck agent; a silent one is recovered by the Orchestrator", async () => {
  const w = await world();
  const id = w.task("a", ["src/**"]);
  const orch = w.last("orchestrator").sessionId;
  await w.start(orch, id);
  w.end(orch);
  const executor = w.holder(id);
  const wakes = w.turns("orchestrator").length;
  w.fake.emit(executor, { type: "command_started" });
  await w.advance(25 * 60_000);
  expect(w.turns("orchestrator")).toHaveLength(wakes);
  w.fake.emit(executor, { type: "command_ended" });
  await w.advance(11 * 60_000);
  expect(w.turns("orchestrator")).toHaveLength(wakes + 1);
  const rescuer = w.last("orchestrator");
  expect(rescuer.prompt).toContain(`O agente da ${id} está sem sinais`);
  await w.ok(rescuer.sessionId, "take_baton", { task_id: id, reason: "no signals for 11 minutes" });
  await w.ok(rescuer.sessionId, "call_agent", { task_id: id, to_agent: "p-executor", ...baton, expected: "What stopped you?" });
  w.end(rescuer.sessionId);
  expect(w.last("executor").sessionId).toBe(executor); // the same session that got stuck
  await w.ok(executor, "return_baton", { task_id: id, ...baton, reason: "a hanging test" });
  w.end(executor);
  expect(w.last("orchestrator").sessionId).toBe(rescuer.sessionId);
  expect(w.last("orchestrator").prompt).toContain("a hanging test");
  await w.ok(rescuer.sessionId, "assign_task", { task_id: id, to_agent: "p-executor", ...baton, reason: "knows the work, skip that test" });
  w.end(rescuer.sessionId);
  expect(w.holder(id)).toBe(executor);
  expect(getSession(w.c, executor).activity).toBe("working");
  expect(w.c.db.all("SELECT decision FROM orchestrator_decision WHERE task_id = ? ORDER BY id", id).map((d) => (d as { decision: string }).decision)).toEqual(["start:direct", "take", "assign:p-executor"]);
});

test("the Curator runs after the merge, accepts, merges a duplicate and refuses, without stopping any task", async () => {
  const w = await world();
  const { store } = w.app;
  const rule = store.create("p", { type: "rule", summary: "Dates are stored in UTC", body: "Store dates in UTC.", scope: ["src/**"] }, "curator:x", "old");
  const [a, b] = [w.task("a", ["src/a/**"]), w.task("b", ["src/b/**"])];
  for (const t of w.turns("orchestrator")) if (w.fake.isLive(t.sessionId)) { await w.start(t.sessionId, a); await w.start(t.sessionId, b); w.end(t.sessionId); }
  const executor = w.holder(a);
  const propose = (summary: string, type = "lesson") => w.ok(executor, "propose_doc", { type, summary, content: `${summary}.`, evidence: "seen in the test", scope: ["src/a/**"] });
  await propose("The cache must be cleared after a migration");
  await propose("Dates in UTC, also in the export", "rule");
  await propose("The app has no tests");
  expect(w.turns("curator")).toHaveLength(0); // the code they talk about is not in the main yet
  await w.finish(a);
  expect(w.turns("curator")).toHaveLength(1);
  const curator = w.last("curator");
  expect(curator.prompt).toMatch(/Proposta 1: The cache[\s\S]*Proposta 2: Dates in UTC[\s\S]*Proposta 3[\s\S]*R-001 \(rule\): Dates are stored in UTC/);
  expect(getSession(w.c, w.holder(b)).activity).toBe("working"); // b goes on

  const s = curator.sessionId;
  expect(await w.ok(s, "resolve_proposal", { proposal_id: 1, decision: "create", reason: "Not visible in the code" })).toBe("L-001");
  await w.ok(s, "resolve_proposal", { proposal_id: 2, decision: "merge", doc_id: rule, body: "Store dates in UTC, also in the export.", reason: "Same rule" });
  await w.ok(s, "resolve_proposal", { proposal_id: 3, decision: "reject", reason: "False: tests exist" });
  expect((await w.call(s, "resolve_proposal", { proposal_id: 3, decision: "reject", reason: "again" })).text).toMatch(/^WRONG_STATE/);
  w.end(s);
  expect(store.read("p", rule).body).toBe("Store dates in UTC, also in the export.");
  expect(store.find("p", "L-001").summary).toBe("The cache must be cleared after a migration");
  expect(w.c.db.all("SELECT decision, reason FROM doc_proposal ORDER BY id")).toEqual([
    { decision: "create", reason: "Not visible in the code" }, { decision: "merge", reason: "Same rule" }, { decision: "reject", reason: "False: tests exist" }]);
  expect(w.turns("curator")).toHaveLength(1);
  // Other roles do not decide.
  expect((await w.call(w.holder(b), "resolve_proposal", { proposal_id: 1, decision: "reject", reason: "x" })).text).toMatch(/^NOT_ALLOWED/);
});

test("the Curator never refuses the user, never rewrites what the user wrote, and gives up after two tries", async () => {
  const w = await world();
  const { store } = w.app;
  const mine = store.create("p", { type: "decision", summary: "We use SQLite", body: "SQLite.", scope: [] }, "user", "Written by the user");
  w.c.db.run("INSERT INTO doc_proposal (project_id, agent_id, type, summary, content, evidence, scope, from_user, at) VALUES ('p', 'p-orchestrator', 'rule', 'No tabs', 'Use spaces.', 'The user said so', '[]', 1, 0)");
  w.app.engine.pump();
  const s = w.last("curator").sessionId;
  expect(w.last("curator").prompt).toContain("Dita pelo usuário: organize, mas não recuse.");
  expect((await w.call(s, "resolve_proposal", { proposal_id: 1, decision: "reject", reason: "I disagree" })).text).toMatch(/^NOT_ALLOWED/);
  expect((await w.call(s, "write_doc", { action: "update", id: mine, body: "Postgres.", reason: "better" })).text).toMatch(/^NOT_ALLOWED/);
  expect((await w.call(s, "write_doc", { action: "remove", id: mine, reason: "old" })).text).toMatch(/^NOT_ALLOWED/);
  w.end(s); // without deciding
  expect(w.turns("curator")).toHaveLength(2);
  w.end(w.last("curator").sessionId);
  expect(w.turns("curator")).toHaveLength(2);
  expect(w.c.db.all("SELECT kind FROM human_request")).toEqual([{ kind: "curator_stuck" }]);
});

test("suspect documents are reviewed once; proposals about a cancelled task are dropped, but not its lessons", async () => {
  const w = await world();
  const { store } = w.app;
  const doc = store.create("p", { type: "module", summary: "Auth", body: "Uses sessions.", scope: ["src/auth/**"] }, "curator:x", "x");
  store.update("p", doc, { status: "suspect" }, "app", "src/auth/session.ts mudou");
  w.app.engine.pump();
  const review = w.last("curator");
  expect(review.prompt).toMatch(/Documentos suspeitos[\s\S]*M-001: Auth\nMotivo: src\/auth\/session\.ts mudou\nUses sessions\./);
  await w.ok(review.sessionId, "write_doc", { action: "confirm", id: doc, reason: "Still true in the main" });
  w.end(review.sessionId);
  expect(store.find("p", doc).status).toBe("active");
  expect(w.turns("curator")).toHaveLength(1);

  const id = w.task("x", ["src/x/**"]);
  for (const t of w.turns("orchestrator")) if (w.fake.isLive(t.sessionId)) { await w.start(t.sessionId, id); w.end(t.sessionId); }
  const executor = w.holder(id);
  for (const type of ["rule", "lesson"]) await w.ok(executor, "propose_doc", { type, summary: `a ${type}`, content: "c", evidence: "e", scope: ["src/x/**"] });
  await w.app.engine.cancel("p", id);
  const after = w.last("curator");
  expect(w.turns("curator")).toHaveLength(2);
  expect(after.prompt).toContain("a lesson");
  expect(after.prompt).not.toContain("a rule");
  expect(w.c.db.get("SELECT decision FROM doc_proposal WHERE type = 'rule'")).toEqual({ decision: "discard" });
});

test("the Curator may suggest a global document; only the user makes it global", async () => {
  const w = await world();
  w.c.db.run("INSERT INTO doc_proposal (project_id, agent_id, type, summary, content, evidence, scope, from_user, at) VALUES ('p', 'p-orchestrator', 'lesson', 'Retry flaky network once', 'In p, src/net retries.', 'e', '[]', 1, 0)");
  w.app.engine.pump();
  const s = w.last("curator").sessionId;
  await w.ok(s, "resolve_proposal", { proposal_id: 1, decision: "promote", summary: "Retry a flaky network call once", body: "Retry once before failing.", reason: "Useful anywhere" });
  expect(w.app.store.list("")).toEqual([]);
  const { createApi } = await import("../src/api.ts");
  const api = createApi(w.app, { read: () => [] } as never, async () => "ok");
  expect(api.proposals("p")).toMatchObject([{ decision: "promote_pending", summary: "Retry a flaky network call once" }]);
  api.resolveProposal("p", 1, { decision: "promote", summary: "Retry a flaky network call once", body: "Retry once before failing." }, "ok");
  expect(w.app.store.list("").map((d) => d.id)).toEqual(["G-L-001"]);
});

test("an event that no longer holds does not wake the Orchestrator", async () => {
  const w = await world();
  const a = w.task("a", ["src/a/**"]);
  const orch = w.last("orchestrator").sessionId;
  const b = w.task("b", ["src/b/**"]); // while the Orchestrator works
  const { startTask } = await import("../src/core/scheduling.ts");
  startTask(w.c, { userIn: "p" }, { taskId: b, route: "direct", coveredBy: "existing_tests", reason: "by hand", agents: { executor: "p-executor", guardian: "p-guardian" } });
  await w.start(orch, a);
  w.end(orch);
  expect(w.turns("orchestrator")).toHaveLength(1);
});
