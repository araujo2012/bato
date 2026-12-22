import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { FakeRuntime } from "../src/adapters/fake.ts";
import { BatoApp } from "../src/app.ts";
import { completeMerge } from "../src/core/baton.ts";
import { addAccount, addAgent, addProject, confirmTask, createTask, getTask } from "../src/core/projects.ts";
import { runTool } from "../src/mcp/tools.ts";
import { baton } from "./helpers.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

/** The whole app without git or models: tests play every agent through its tools. */
export async function world(o: { maxParallel?: number } = {}) {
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
  for (const role of ["executor", "prover", "guardian", "orchestrator", "curator", "interlocutor"]) addAgent(c, { id: `p-${role}`, name: role, role, accountId: "acc", projects: ["p"] });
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
export type AppWorld = Awaited<ReturnType<typeof world>>;
