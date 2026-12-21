import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { answerHuman, askHuman, callAgent, completeMerge, passBaton, returnBaton, submitProof } from "../src/core/baton.ts";
import { Db } from "../src/storage/db.ts";
import { baton, code, world } from "./helpers.ts";

test("proven route, from the first test to the merge", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  const prover = w.start("p", t, "proven");
  expect(code(() => passBaton(w.core, prover, t, "p-guardian", baton))).toBe("NOT_ALLOWED");
  passBaton(w.core, prover, t, "p-executor", baton);
  w.fake.endTurn(prover);
  const executor = w.holder("p", t);
  expect(code(() => passBaton(w.core, executor, t, "p-guardian", baton))).toBe("NOT_ALLOWED"); // cannot skip the proof
  passBaton(w.core, executor, t, "p-prover", baton);
  w.fake.endTurn(executor);

  expect(w.holder("p", t)).toBe(prover); // same session, so it knows its own tests
  expect(code(() => passBaton(w.core, prover, t, "p-guardian", baton))).toBe("PROOF_REQUIRED");
  submitProof(w.core, prover, t, { commit: "aaaaaaa", approved: false, evidence: "fails with an empty e-mail" });
  expect(code(() => passBaton(w.core, prover, t, "p-guardian", baton))).toBe("NOT_ALLOWED");
  passBaton(w.core, prover, t, "p-executor", baton);
  w.fake.endTurn(prover);
  passBaton(w.core, executor, t, "p-prover", baton);
  w.fake.endTurn(executor);

  expect(code(() => passBaton(w.core, prover, t, "p-executor", baton))).toBe("PROOF_REQUIRED"); // the old proof does not count twice
  submitProof(w.core, prover, t, { commit: "bbbbbbb", approved: true, evidence: "12 cases" });
  passBaton(w.core, prover, t, "p-guardian", baton);
  w.fake.endTurn(prover);
  const guardian = w.holder("p", t);
  expect(w.t("p", t).state).toBe("awaiting_merge");
  expect(code(() => completeMerge(w.core, guardian, t, "ccccccc"))).toBe("PROOF_REQUIRED"); // not the commit that was proved
  completeMerge(w.core, guardian, t, "bbbbbbb");
  expect(w.t("p", t)).toMatchObject({ state: "done", holder_session: null });
});

test("only the holder acts, and it loses the right as soon as it delivers", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  const executor = w.start("p", t);
  expect(code(() => passBaton(w.core, w.orch("p"), t, "p-guardian", baton))).toBe("NOT_BATON_HOLDER");
  passBaton(w.core, executor, t, "p-guardian", baton);
  expect(code(() => passBaton(w.core, executor, t, "p-guardian", baton))).toBe("NOT_BATON_HOLDER");
  expect(code(() => askHuman(w.core, executor, t, "?"))).toBe("NOT_BATON_HOLDER");
});

test("the next agent starts only after the previous turn ended", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  const executor = w.start("p", t);
  passBaton(w.core, executor, t, "p-guardian", baton);
  w.engine.pump();
  const guardian = w.holder("p", t);
  expect(w.s(guardian).activity).toBe("queued");
  expect(w.fake.isLive(guardian)).toBe(false);
  w.fake.endTurn(executor);
  expect(w.fake.isLive(guardian)).toBe(true);
});

test("an agent that does not end its turn after delivering is stopped", async () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  const executor = w.start("p", t);
  passBaton(w.core, executor, t, "p-guardian", baton);
  w.advance(1000);
  await w.engine.tick();
  expect(w.fake.calls).toContain(`stop:${executor}`);
  expect(w.s(executor).activity).toBe("finished"); // the delivery stands
  expect(w.fake.isLive(w.holder("p", t))).toBe(true);
});

test("simultaneous deliveries: two connections, one winner", () => {
  const dir = mkdtempSync(join(tmpdir(), "bato-"));
  const db = new Db(join(dir, "bato.db"));
  const other = new Db(join(dir, "bato.db"));
  try {
    const w = world({ db });
    w.project("p");
    const t = w.task("p", ["src/**"]);
    const executor = w.start("p", t);
    const second = { db: other, now: w.core.now };
    const results = [w.core, second].map((c) => code(() => passBaton(c, executor, t, "p-guardian", baton)));
    expect(results).toEqual([undefined, "NOT_BATON_HOLDER"]);
    expect(other.all("SELECT * FROM baton_event WHERE type = 'pass'")).toHaveLength(1);
  } finally {
    db.close(); other.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("the database itself refuses two active turns in one task, and changes to the baton history", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  w.start("p", t);
  expect(() => w.core.db.run("INSERT INTO session (id, project_id, task_id, agent_id, activity, turn_active, started_at) VALUES ('x','p',?,'p-prover','working',1,0)", t)).toThrow(/UNIQUE/);
  expect(() => w.core.db.run("DELETE FROM baton_event")).toThrow(/append-only/);
});

test("nested calls return in order, each to the same session", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  const executor = w.start("p", t, "proven");
  passBaton(w.core, executor, t, "p-executor", baton); // the prover starts this route
  w.fake.endTurn(executor);
  const a = w.holder("p", t);
  callAgent(w.core, a, t, "p-guardian", baton);
  w.fake.endTurn(a);
  expect(w.s(a).activity).toBe("waiting_baton");
  const b = w.holder("p", t);
  expect(code(() => callAgent(w.core, b, t, "p-executor", baton))).toBe("AGENT_ALREADY_WAITING");
  expect(code(() => passBaton(w.core, b, t, "p-executor", baton))).toBe("MUST_RETURN");
  callAgent(w.core, b, t, "p-prover", baton);
  w.fake.endTurn(b);
  const c = w.holder("p", t);
  returnBaton(w.core, c, t, { ...baton, reason: "answer from C" });
  w.fake.endTurn(c);
  expect(w.holder("p", t)).toBe(b);
  returnBaton(w.core, b, t, { ...baton, reason: "answer from B" });
  w.fake.endTurn(b);
  expect(w.holder("p", t)).toBe(a);
  const last = w.fake.turns.at(-1)!;
  expect(last).toMatchObject({ sessionId: a, cliSessionId: `cli-${a}` });
  expect(last.prompt).toContain("answer from B");
  expect(code(() => returnBaton(w.core, a, t, baton))).toBe("NOT_CALLED");
});

test("too many exchanges hand the baton to the user, who can let it continue", () => {
  const w = world();
  w.project("p");
  w.core.db.run("UPDATE project SET max_handoffs = 2");
  const t = w.task("p", ["src/**"]);
  const a = w.start("p", t);
  callAgent(w.core, a, t, "p-guardian", baton);
  w.fake.endTurn(a);
  const g = w.holder("p", t);
  returnBaton(w.core, g, t, baton);
  w.fake.endTurn(g);
  expect(callAgent(w.core, a, t, "p-guardian", baton).status).toBe("escalated");
  w.fake.endTurn(a);
  expect(w.t("p", t)).toMatchObject({ state: "blocked", holder_kind: "human" });
  expect(w.s(a).activity).toBe("waiting_human");
  answerHuman(w.core, w.requests()[0]!.id, "go on");
  w.engine.pump();
  expect(w.t("p", t)).toMatchObject({ state: "active", holder_session: a, handoffs: 0 });
  expect(w.prompts(a).at(-1)).toContain("go on");
});

test("too deep a stack of calls hands the baton to the user", () => {
  const w = world();
  w.project("p");
  w.core.db.run("UPDATE project SET max_depth = 1");
  const t = w.task("p", ["src/**"]);
  const a = w.start("p", t);
  callAgent(w.core, a, t, "p-guardian", baton);
  w.fake.endTurn(a);
  expect(callAgent(w.core, w.holder("p", t), t, "p-prover", baton).status).toBe("escalated");
  expect(w.requests()[0]!.kind).toBe("depth_limit");
});

test("an answer that arrives before the turn ends is not lost", () => {
  const w = world();
  w.project("p");
  const t = w.task("p", ["src/**"]);
  const a = w.start("p", t);
  const id = askHuman(w.core, a, t, "blue or green?");
  answerHuman(w.core, id, "blue");
  w.engine.pump();
  expect(w.prompts(a)).toHaveLength(1);
  w.fake.endTurn(a);
  expect(w.prompts(a).at(-1)).toContain("blue");
  expect(code(() => answerHuman(w.core, id, "green"))).toBe("WRONG_STATE");
});
