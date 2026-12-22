import { expect, test } from "vitest";
import { halted } from "../src/core/controls.ts";
import { enqueue } from "../src/core/sessions.ts";
import { code, world } from "./helpers.ts";

const setup = () => {
  const w = world();
  w.project("p");
  w.fake.endTurn(w.orch("p"));
  const task = w.task("p", ["src/a/**"]);
  const executor = w.start("p", task);
  return { w, task, executor };
};
const turns = (w: ReturnType<typeof world>, session: string) => w.fake.turns.filter((t) => t.sessionId === session).length;

test("pausing a task stops its agent, which keeps the baton and continues only when resumed", async () => {
  const { w, task, executor } = setup();
  expect(w.s(executor).turn_active).toBe(1);
  await w.engine.pauseTask("p", task);
  expect(w.s(executor)).toMatchObject({ turn_active: 0, activity: "idle" });
  expect(w.holder("p", task)).toBe(executor);
  expect(w.t("p", task).paused).toBe(1);
  // The Orchestrator may not take the baton, and nothing wakes the agent meanwhile.
  await expect(w.engine.takeBaton(w.orch("p"), task)).rejects.toMatchObject({ code: "NOT_RECOVERABLE" });
  enqueue(w.core, executor, "anything");
  w.engine.pump();
  expect(turns(w, executor)).toBe(1);
  expect(await w.engine.pauseTask("p", task).catch((e: { code: string }) => e.code)).toBe("WRONG_STATE");
  w.engine.resumeTask("p", task);
  expect(turns(w, executor)).toBe(2);
  expect(w.prompts(executor).at(-1)).toContain("resumed");
  expect(w.t("p", task).paused).toBe(0);
});

test("the user takes the baton, changes the files and gives it back with a note the agent reads", async () => {
  const { w, task, executor } = setup();
  expect(await w.engine.pauseTask("p", task, true).catch((e: { code: string }) => e.code)).toBe("WRONG_STATE"); // no folder of its own yet
  w.core.db.run("UPDATE task SET worktree = '/wt/p/T-1' WHERE id = ?", task);
  await w.engine.pauseTask("p", task, true);
  expect(w.t("p", task).paused).toBe(2);
  expect(w.s(executor).turn_active).toBe(0);
  w.engine.resumeTask("p", task, "Corrigi o nome da função");
  const prompt = w.prompts(executor).at(-1)!;
  expect(prompt).toContain("Corrigi o nome da função");
  expect(prompt).toContain("git diff");
  const history = w.core.db.all<{ type: string }>("SELECT type FROM baton_event WHERE task_id = ? ORDER BY id", task).map((e) => e.type);
  expect(history.slice(-2)).toEqual(["user_took", "user_resumed"]);
});

test("only a task with an agent at work can be paused", async () => {
  const w = world();
  w.project("p");
  const task = w.task("p", ["src/a/**"]);
  expect(await w.engine.pauseTask("p", task).catch((e: { code: string }) => e.code)).toBe("WRONG_STATE");
  expect(code(() => w.engine.resumeTask("p", task))).toBe("WRONG_STATE");
});

test("stopping all agents ends every turn, starts nothing, and each one continues after resuming", async () => {
  const w = world();
  w.project("p");
  w.project("q");
  w.fake.endTurn(w.orch("p"));
  const a = w.task("p", ["src/a/**"]);
  const b = w.task("q", ["src/b/**"]);
  const first = w.start("p", a);
  const second = w.start("q", b);
  await w.engine.stopAll();
  expect(halted(w.core)).toBe(true);
  for (const s of [first, second, w.orch("q")]) expect(w.s(s).turn_active).toBe(0);
  const c = w.task("p", ["src/c/**"]);
  expect(code(() => w.start("p", c))).toBe("WRONG_STATE");
  w.engine.pump();
  expect(w.fake.turns.length).toBe(4); // two Orchestrators and two Executors, none after the stop
  w.engine.resumeAll();
  expect(halted(w.core)).toBe(false);
  for (const s of [first, second]) expect(w.prompts(s).at(-1)).toContain("stopped all agents");
  expect(w.holder("p", a)).toBe(first);
});

test("pausing a project ends the turns of its tasks, leaves other projects alone, and resumes with it", async () => {
  const w = world();
  w.project("p");
  w.project("q");
  w.fake.endTurn(w.orch("p"));
  w.fake.endTurn(w.orch("q"));
  const a = w.task("p", ["src/a/**"]);
  const b = w.task("q", ["src/b/**"]);
  const mine = w.start("p", a);
  const other = w.start("q", b);
  w.core.db.run("UPDATE project SET priority = 'paused' WHERE id = 'p'");
  await w.engine.pauseProject("p");
  expect(w.s(mine).turn_active).toBe(0);
  expect(w.s(other).turn_active).toBe(1);
  w.engine.pump();
  expect(turns(w, mine)).toBe(1); // its next message waits
  w.core.db.run("UPDATE project SET priority = 'normal' WHERE id = 'p'");
  w.engine.pump();
  expect(turns(w, mine)).toBe(2);
  expect(w.prompts(mine).at(-1)).toContain("paused this project");
});
