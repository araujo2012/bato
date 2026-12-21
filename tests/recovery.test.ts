import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { answerHuman, assignTask, callAgent, passBaton, returnBaton } from "../src/core/baton.ts";
import { NUDGE, recoverAfterRestart } from "../src/core/monitor.ts";
import { addAgent } from "../src/core/projects.ts";
import { Db } from "../src/storage/db.ts";
import { baton, code, world } from "./helpers.ts";

function stuck(options = {}) {
  const w = world(options);
  w.project("p");
  const t = w.task("p", ["src/**"]);
  return { w, t, s: w.start("p", t), o: w.orch("p") };
}

test("a turn that ends without a delivery is asked once, then goes to the Orchestrator", () => {
  const { w, t, s } = stuck();
  w.fake.endTurn(s);
  expect(w.prompts(s).at(-1)).toBe(NUDGE);
  expect(w.events("session_idle")).toHaveLength(0);
  w.fake.endTurn(s);
  expect(w.s(s).activity).toBe("idle");
  expect(w.prompts(s)).toHaveLength(2);
  expect(w.events("session_idle").map((e) => e.task_id)).toEqual([t]);
});

test("silence becomes stalled only past the limit, and a long command is not silence", async () => {
  const { w, s } = stuck();
  w.advance(9 * 60_000); await w.engine.tick();
  expect(w.s(s).activity).toBe("working");
  w.fake.emit(s, { type: "command_started" });
  w.advance(25 * 60_000); await w.engine.tick();
  expect(w.s(s).activity).toBe("running_command");
  w.advance(6 * 60_000); await w.engine.tick();
  expect(w.s(s).activity).toBe("stalled");
  await w.engine.tick();
  expect(w.events("session_stalled")).toHaveLength(1);
  expect(w.requests().map((r) => r.kind)).toEqual(["orchestrator_stalled"]); // it was silent too, and only the user can help it
  w.fake.emit(s, { type: "command_ended" });
  expect(w.s(s).activity).toBe("working"); // a false alarm clears itself
});

test("changes in the worktree count as a signal, and a dead process as a crash", async () => {
  let probe = { alive: true, changedAt: 0 };
  const { w, s } = stuck({ probe: (id: string) => (id === s ? probe : { alive: true }) });
  w.advance(20 * 60_000);
  probe = { alive: true, changedAt: w.core.now() - 1000 };
  await w.engine.tick();
  expect(w.s(s).activity).toBe("working");
  probe = { alive: false, changedAt: 0 };
  await w.engine.tick();
  expect(w.s(s).activity).toBe("crashed");
});

test("the Orchestrator cannot take the baton of a working agent", async () => {
  const { w, t, s, o } = stuck();
  w.fake.emit(s, { type: "command_started" });
  await expect(w.engine.takeBaton(o, t)).rejects.toMatchObject({ code: "NOT_RECOVERABLE" });
  expect(w.fake.isLive(s)).toBe(true);
  expect(w.fake.calls).toEqual([]);
});

test("recovery: interrupt, ask in the same session, give the task back", async () => {
  const { w, t, s, o } = stuck();
  w.advance(11 * 60_000); await w.engine.tick();
  await w.engine.takeBaton(o, t);
  expect(w.fake.calls).toEqual([`interrupt:${s}`]);
  expect(w.s(s).turn_active).toBe(0);
  expect(w.prompts(s)).toHaveLength(1); // no automatic reminder for a turn we interrupted
  callAgent(w.core, o, t, "p-executor", { ...baton, reason: "what happened?" });
  expect(w.holder("p", t)).toBe(s);
  w.engine.pump();
  expect(w.fake.isLive(s)).toBe(false); // the Orchestrator's own turn must end first
  w.fake.endTurn(o);
  expect(w.prompts(s).at(-1)).toContain("what happened?");
  expect(code(() => passBaton(w.core, s, t, "p-guardian", baton))).toBe("MUST_RETURN");
  returnBaton(w.core, s, t, { ...baton, reason: "a prompt was blocking me" });
  w.fake.endTurn(s);
  expect(w.prompts(o).at(-1)).toContain("a prompt was blocking me");
  assignTask(w.core, o, t, "p-executor", baton);
  w.engine.pump();
  expect(w.holder("p", t)).toBe(s);
  expect(w.fake.isLive(s)).toBe(true);
  passBaton(w.core, s, t, "p-guardian", baton); // the route continues where it was
  expect(w.t("p", t).state).toBe("awaiting_merge");
});

test("an agent that ignores the interruption is stopped before the transfer", async () => {
  const { w, t, s, o } = stuck();
  w.fake.ignoreInterrupt = true;
  w.advance(11 * 60_000); await w.engine.tick();
  await w.engine.takeBaton(o, t);
  expect(w.fake.calls).toEqual([`interrupt:${s}`, `stop:${s}`]);
  expect(w.fake.isLive(s)).toBe(false);
  expect(w.holder("p", t)).toBe(o);
});

test("an agent that delivers while being interrupted keeps its delivery", async () => {
  const { w, t, s, o } = stuck();
  w.fake.ignoreInterrupt = true;
  w.advance(11 * 60_000); await w.engine.tick();
  const taking = w.engine.takeBaton(o, t);
  passBaton(w.core, s, t, "p-guardian", baton);
  w.fake.endTurn(s);
  await expect(taking).rejects.toMatchObject({ code: "NOT_RECOVERABLE" });
  expect(w.s(w.holder("p", t)).agent_id).toBe("p-guardian");
});

test("whoever takes over answers the agent that had called", async () => {
  const { w, t, s, o } = stuck();
  addAgent(w.core, { id: "p-guardian2", name: "g2", role: "guardian", accountId: "p-acc", projects: ["p"] });
  callAgent(w.core, s, t, "p-guardian", baton);
  w.fake.endTurn(s);
  w.fake.crash(w.holder("p", t));
  await w.engine.takeBaton(o, t);
  expect(code(() => assignTask(w.core, o, t, "p-executor", baton))).toBe("NOT_ALLOWED");
  assignTask(w.core, o, t, "p-guardian2", baton);
  w.engine.pump();
  const g2 = w.holder("p", t);
  expect(w.s(g2).agent_id).toBe("p-guardian2");
  returnBaton(w.core, g2, t, baton);
  w.fake.endTurn(g2);
  expect(w.holder("p", t)).toBe(s);
  expect(w.fake.isLive(s)).toBe(true);
});

test("an agent that crashes while answering can be recovered again, up to the limit", async () => {
  const { w, t, s, o } = stuck();
  w.fake.crash(s);
  await w.engine.takeBaton(o, t);
  callAgent(w.core, o, t, "p-executor", baton);
  w.fake.endTurn(o);
  w.fake.crash(s);
  const o2 = w.engine.openSession("p", "p-orchestrator", "again");
  await w.engine.takeBaton(o2, t);
  expect(w.fake.isLive(o)).toBe(true); // told that it no longer has to wait
  assignTask(w.core, o2, t, "p-executor", baton, true);
  w.engine.pump();
  const fresh = w.holder("p", t);
  expect(fresh).not.toBe(s);
  expect(w.fake.turns.at(-1)).toMatchObject({ sessionId: fresh, cliSessionId: null });
  w.fake.crash(fresh);
  expect((await w.engine.takeBaton(o2, t)).status).toBe("escalated");
  expect(w.t("p", t).state).toBe("blocked");
  answerHuman(w.core, w.requests().find((r) => r.kind === "recovery_limit")!.id, "try again");
  w.engine.pump();
  expect(w.fake.isLive(fresh)).toBe(true);
});

test("if the Orchestrator dies with a baton, the user decides who continues", async () => {
  const { w, t, s, o } = stuck();
  w.fake.crash(s);
  await w.engine.takeBaton(o, t);
  w.fake.crash(o);
  expect(w.t("p", t).state).toBe("blocked");
  const request = w.requests().find((r) => r.kind === "orchestrator_failed" && r.question.includes(t))!;
  answerHuman(w.core, request.id, "continue", "p-executor");
  w.engine.pump();
  expect(w.fake.isLive(s)).toBe(true);
});

test("a CLI that fails to start is a crash, not a loop", async () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["a"]);
  w.fake.failNext = true;
  const s = w.start("p", t);
  await new Promise((r) => setTimeout(r));
  expect(w.s(s).activity).toBe("crashed");
  expect(w.fake.turns.filter((x) => x.sessionId === s)).toHaveLength(0);
});

test("late events of an old turn are ignored", () => {
  const { w, s } = stuck();
  w.fake.crash(s);
  w.fake.emit(s, { type: "output" }, 1);
  w.fake.emit(s, { type: "turn_ended" }, 1);
  expect(w.s(s).activity).toBe("crashed");
});

test("a usage limit pauses only that account and warns the user once, without switching accounts", () => {
  const w = world();
  w.project("a"); w.project("b");
  const [a1, a2, b1] = [w.task("a", ["1"]), w.task("a", ["2"]), w.task("b", ["1"])];
  const s1 = w.start("a", a1), s2 = w.start("a", a2), sb = w.start("b", b1);
  w.fake.emit(s1, { type: "limit_reached" });
  w.fake.emit(s2, { type: "limit_reached" });
  expect(w.requests().map((r) => r.kind)).toEqual(["limit_reached"]);
  expect(w.fake.isLive(sb)).toBe(true);
  const before = w.fake.turns.length;
  w.engine.pump();
  expect(w.fake.turns).toHaveLength(before);
  w.engine.restoreAccount("a-acc");
  expect(w.fake.turns.slice(before).map((x) => x.sessionId).sort()).toEqual([s1, s2].sort());
  expect(w.t("a", a1).holder_session).toBe(s1);
});

test("after a restart, interrupted turns are crashed and nothing starts twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "bato-"));
  const path = join(dir, "bato.db");
  const db = new Db(path);
  let again: Db | undefined;
  try {
    const { w, t, s } = stuck({ db });
    const t2 = w.task("p", ["lib/**"]);
    const s2 = w.start("p", t2);
    passBaton(w.core, s2, t2, "p-guardian", baton); // delivered, but its turn had not ended
    again = new Db(path);
    const core = { db: again, now: w.core.now };
    recoverAfterRestart(core);
    const activity = (id: string) => again!.get<{ activity: string }>("SELECT activity FROM session WHERE id = ?", id)!.activity;
    expect(activity(s)).toBe("crashed");
    expect(activity(s2)).toBe("finished");
    expect(activity(w.holder("p", t2))).toBe("queued");
    expect(w.events("session_crashed").map((e) => e.task_id)).toEqual([t]);
  } finally {
    db.close(); again?.close(); rmSync(dir, { recursive: true, force: true });
  }
});
