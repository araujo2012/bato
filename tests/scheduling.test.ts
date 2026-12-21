import { expect, test } from "vitest";
import { callAgent, completeMerge, passBaton, returnBaton } from "../src/core/baton.ts";
import { claimFiles, unclaimedFiles } from "../src/core/claims.ts";
import { addAgent, createTask, setGlobalMax } from "../src/core/projects.ts";
import { obstacles, offers, starving, startTask } from "../src/core/scheduling.ts";
import { baton, code, world } from "./helpers.ts";

/** Takes a direct task all the way to the merge. */
function finish(w: ReturnType<typeof world>, p: string, t: string) {
  const e = w.holder(p, t);
  passBaton(w.core, e, t, `${p}-guardian`, baton);
  w.fake.endTurn(e);
  const g = w.holder(p, t);
  completeMerge(w.core, g, t, "abcdef0");
  w.fake.endTurn(g);
}

test("a task waits for its dependencies, even in another project", () => {
  const w = world();
  w.project("a"); w.project("b");
  const api = w.task("a", ["src/**"]);
  const app = w.task("b", ["src/**"], { dependsOn: [api] });
  w.engine.pump();
  expect(obstacles(w.core, "b", app)).toEqual(["dependency_pending"]);
  expect(code(() => w.start("b", app))).toBe("NOT_ELIGIBLE");
  w.start("a", api);
  finish(w, "a", api);
  expect(obstacles(w.core, "b", app)).toEqual([]);
  expect(w.events("task_eligible").map((e) => e.task_id)).toEqual([api, app]);
});

test("a cancelled dependency never makes a task eligible", async () => {
  const w = world();
  w.project("p");
  const a = w.task("p", ["a/**"]);
  const b = w.task("p", ["b/**"], { dependsOn: [a] });
  const s = w.start("p", a);
  await w.engine.cancel("p", a);
  expect(w.fake.calls).toContain(`stop:${s}`);
  expect(obstacles(w.core, "p", b)).toEqual(["dependency_cancelled"]);
});

test("overlapping areas never run together, and different projects do not interfere", () => {
  const w = world();
  w.project("a"); w.project("b");
  const one = w.task("a", ["src/auth/**"]);
  const two = w.task("a", ["src/auth/login.ts"]);
  const elsewhere = w.task("b", ["src/auth/**"]);
  w.start("a", one);
  expect(obstacles(w.core, "a", two)).toEqual(["files_reserved"]);
  w.start("b", elsewhere);
  finish(w, "a", one);
  expect(obstacles(w.core, "a", two)).toEqual([]);
});

test("limits: global, project and account", () => {
  const w = world();
  w.project("a", { maxParallel: 1 }); w.project("b", { accountMax: 1 }); w.project("c");
  const [a1, a2] = [w.task("a", ["1"]), w.task("a", ["2"])];
  const [b1, b2] = [w.task("b", ["1"]), w.task("b", ["2"])];
  const c1 = w.task("c", ["1"]);
  w.start("a", a1); w.start("b", b1);
  expect(obstacles(w.core, "a", a2)).toEqual(["no_project_slot"]);
  expect(obstacles(w.core, "b", b2)).toEqual(["no_account_slot"]);
  expect(obstacles(w.core, "c", c1)).toEqual([]);
  setGlobalMax(w.core, 2);
  expect(obstacles(w.core, "c", c1)).toEqual(["no_global_slot"]);
});

test("every slot taken by agents that call another: nobody deadlocks", () => {
  const w = world();
  w.project("p", { maxParallel: 2 });
  setGlobalMax(w.core, 2);
  const tasks = [w.task("p", ["1"]), w.task("p", ["2"])];
  const executors = tasks.map((t) => w.start("p", t));
  tasks.forEach((t, i) => callAgent(w.core, executors[i]!, t, "p-guardian", baton));
  executors.forEach((e) => w.fake.endTurn(e));
  const served: string[] = [];
  for (let i = 0; i < 2; i++) {
    const live = tasks.filter((t) => w.s(w.holder("p", t)).turn_active && w.s(w.holder("p", t)).agent_id === "p-guardian");
    expect(live).toHaveLength(1); // the Guardian serves one request at a time
    const g = w.holder("p", live[0]!);
    returnBaton(w.core, g, live[0]!, baton);
    w.fake.endTurn(g);
    served.push(live[0]!);
  }
  expect(served).toEqual(tasks); // in order of arrival
  for (const [i, t] of tasks.entries()) expect(w.holder("p", t)).toBe(executors[i]);
  expect(executors.every((e) => w.fake.isLive(e))).toBe(true);
});

test("a session waits for reserved files and continues by itself when they are free", () => {
  const w = world();
  w.project("p");
  const a = w.task("p", ["a/**"]), b = w.task("p", ["b/**"]);
  w.start("p", a);
  const sb = w.start("p", b);
  expect(claimFiles(w.core, sb, b, ["c.ts"])).toEqual({ granted: true, heldBy: [] });
  expect(claimFiles(w.core, sb, b, ["a/x.ts"])).toEqual({ granted: false, heldBy: [a] });
  expect(code(() => passBaton(w.core, sb, b, "p-guardian", baton))).toBe("NOT_BATON_HOLDER"); // it has to wait
  w.fake.endTurn(sb);
  expect(w.s(sb).activity).toBe("waiting_files");
  finish(w, "p", a);
  expect(w.fake.isLive(sb)).toBe(true);
  expect(w.prompts(sb).at(-1)).toContain("a/x.ts");
  expect(unclaimedFiles(w.core, w.t("p", b), ["a/x.ts", "b/1.ts", "z.ts"])).toEqual(["z.ts"]);
});

test("a cycle of waits is detected, and only then may the baton be taken", async () => {
  const w = world();
  w.project("p");
  const a = w.task("p", ["a/**"]), b = w.task("p", ["b/**"]);
  const sa = w.start("p", a), sb = w.start("p", b);
  claimFiles(w.core, sa, a, ["b/x.ts"]);
  w.fake.endTurn(sa);
  expect(w.events("wait_cycle")).toHaveLength(0);
  await expect(w.engine.takeBaton(w.orch("p"), a)).rejects.toMatchObject({ code: "NOT_RECOVERABLE" });
  claimFiles(w.core, sb, b, ["a/x.ts"]);
  w.fake.endTurn(sb);
  expect(w.events("wait_cycle").map((e) => e.task_id).sort()).toEqual([a, b]);
  expect((await w.engine.takeBaton(w.orch("p"), a)).status).toBe("delivered");
});

test("a cycle through the busy Guardian is detected too", () => {
  const w = world();
  w.project("p");
  const a = w.task("p", ["a/**"]), b = w.task("p", ["b/**"]);
  const sa = w.start("p", a), sb = w.start("p", b);
  // The Guardian serves A, and calls an Executor that needs a file of B. B, in turn, queues for the Guardian.
  addAgent(w.core, { id: "p-executor2", name: "e2", role: "executor", accountId: "p-acc", projects: ["p"] });
  callAgent(w.core, sa, a, "p-guardian", baton);
  w.fake.endTurn(sa);
  const g = w.holder("p", a);
  callAgent(w.core, g, a, "p-executor2", baton);
  w.fake.endTurn(g);
  const helper = w.holder("p", a);
  claimFiles(w.core, helper, a, ["b/x.ts"]);
  w.fake.endTurn(helper);
  expect(w.events("wait_cycle")).toHaveLength(0);
  callAgent(w.core, sb, b, "p-guardian", baton);
  w.fake.endTurn(sb);
  w.engine.pump();
  expect(w.s(w.holder("p", b)).activity).toBe("queued");
  expect(w.events("wait_cycle").map((e) => e.task_id)).toEqual([a]);
});

test("free slots go by priority and take turns between equals", () => {
  const w = world();
  w.project("low", { priority: "low" }); w.project("n1"); w.project("n2"); w.project("off", { priority: "paused" });
  for (const p of ["low", "n1", "n2", "off"]) for (let i = 0; i < 3; i++) w.task(p, [`${i}`]);
  setGlobalMax(w.core, 3);
  expect(offers(w.core)).toEqual([{ projectId: "n1", slots: 2 }, { projectId: "n2", slots: 1 }]);
  w.start("n1", "T-4");
  expect(offers(w.core)[0]).toEqual({ projectId: "n2", slots: 1 }); // n1 was served last
  w.advance(3_600_000);
  expect(starving(w.core, 1_800_000)).toEqual(["low"]);
});

test("a task cannot take the direct route without tests that cover it", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["a"]);
  const agents = { executor: "p-executor", guardian: "p-guardian" };
  expect(code(() => startTask(w.core, w.orch("p"), { taskId: t, route: "direct", reason: "x", agents }))).toBe("INVALID");
  expect(code(() => startTask(w.core, w.orch("p"), { taskId: t, route: "proven", reason: "x", agents }))).toBe("INVALID");
});

test("a draft does not start before the user confirms it", () => {
  const w = world();
  w.project("p");
  const id = createTask(w.core, { projectId: "p", title: "t", areas: ["a"] });
  expect(code(() => w.start("p", id))).toBe("NOT_ELIGIBLE");
});

test("two projects are isolated", async () => {
  const w = world();
  w.project("a"); w.project("b");
  const ta = w.task("a", ["src/**"]), tb = w.task("b", ["src/**"]);
  const sa = w.start("a", ta);
  const sb = w.start("b", tb);
  expect(code(() => passBaton(w.core, sa, tb, "b-guardian", baton))).toBe("NOT_FOUND");
  expect(code(() => passBaton(w.core, sa, ta, "b-guardian", baton))).toBe("NOT_FOUND");
  expect(code(() => callAgent(w.core, sa, ta, "b-guardian", baton))).toBe("NOT_FOUND");
  expect(code(() => startTask(w.core, w.orch("a"), { taskId: tb, route: "direct", coveredBy: "text_only", reason: "x", agents: { executor: "a-executor", guardian: "a-guardian" } }))).toBe("NOT_FOUND");
  expect(code(() => createTask(w.core, { projectId: "a", title: "t", areas: ["x"], parentId: tb }))).toBe("NOT_FOUND");
  w.fake.crash(sb);
  await expect(w.engine.takeBaton(w.orch("a"), tb)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(w.events("session_crashed").map((e) => e.project_id)).toEqual(["b"]);
  expect(w.fake.turns.find((t) => t.sessionId === sa)!.cwd).toBe("/repo/a");
});
