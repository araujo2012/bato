import { expect, test } from "vitest";
import { askHuman, answerHuman, callAgent, completeMerge, passBaton, returnBaton, submitProof } from "../src/core/baton.ts";
import { claimFiles } from "../src/core/claims.ts";
import { CoreError } from "../src/core/errors.ts";
import { setGlobalMax } from "../src/core/projects.ts";
import type { Session, Task } from "../src/core/types.ts";
import { baton, world } from "./helpers.ts";

/** Small seeded generator, so that a failure can be repeated. */
function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

test.each(Array.from({ length: 60 }, (_, i) => i + 1))("random agents never break the rules (seed %i)", async (seed) => {
  const rnd = random(seed);
  const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)]!;
  const w = world({ graceMs: 1 });
  const projects = [w.project("a", { maxParallel: 2 }), w.project("b", { maxParallel: 3, accountMax: 2 })];
  setGlobalMax(w.core, 4);
  for (const p of projects) for (let i = 0; i < 4; i++) w.task(p, [`${pick(["x", "y", "z"])}/${i}/**`]);
  const roles = ["executor", "prover", "guardian"];

  for (let step = 0; step < 150; step++) {
    const tasks = w.core.db.all<Task>("SELECT * FROM task");
    const task = pick(tasks);
    const p = task.project_id;
    const holder = task.holder_session;
    w.advance(rnd(120_000));
    try {
      switch (rnd(12)) {
        case 0: case 1: w.start(p, task.id, pick(["direct", "proven"] as const)); break;
        case 2: case 3: if (holder) passBaton(w.core, holder, task.id, `${p}-${pick(roles)}`, baton); break;
        case 4: if (holder) callAgent(w.core, holder, task.id, `${p}-${pick(roles)}`, baton); break;
        case 5: if (holder) returnBaton(w.core, holder, task.id, baton); break;
        case 6: if (holder) claimFiles(w.core, holder, task.id, [`${pick(["x", "y", "z"])}/${rnd(4)}/f.ts`]); break;
        case 7: if (holder) submitProof(w.core, holder, task.id, { commit: "abcdef0", approved: rnd(3) > 0, evidence: "e" }); break;
        case 8: if (holder) completeMerge(w.core, holder, task.id, "abcdef0"); break;
        case 9: {
          const live = w.core.db.all<Session>("SELECT * FROM session WHERE turn_active = 1").filter((s) => w.fake.isLive(s.id));
          if (live.length) (rnd(8) === 0 ? w.fake.crash : w.fake.endTurn).call(w.fake, pick(live).id);
          break;
        }
        case 10: if (holder && rnd(3) === 0) askHuman(w.core, holder, task.id, "?"); else for (const r of w.requests()) answerHuman(w.core, r.id, "ok"); break;
        case 11: if (rnd(4) === 0) await w.engine.cancel(p, task.id); else await w.engine.takeBaton(w.orch(p), task.id); break;
      }
    } catch (e) {
      if (!(e instanceof CoreError)) throw e; // a refusal is fine, anything else is a bug
    }
    w.engine.pump();
    check(w);
  }
});

function check(w: ReturnType<typeof world>) {
  const n = (sql: string) => w.core.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`)!.n;
  const slot = "session s JOIN agent a ON a.id = s.agent_id WHERE s.turn_active = 1 AND a.role <> 'orchestrator'";
  expect(n(slot)).toBeLessThanOrEqual(4);
  expect(n(`${slot} AND s.project_id = 'a'`)).toBeLessThanOrEqual(2);
  expect(n(`${slot} AND a.account_id = 'b-acc'`)).toBeLessThanOrEqual(2);
  for (const p of ["a", "b"]) expect(n(`${slot} AND a.role = 'guardian' AND s.project_id = '${p}'`)).toBeLessThanOrEqual(1);
  // Ended tasks keep nothing. Running ones always have an owner in the same project.
  expect(n("file_claim k JOIN task t ON t.id = k.task_id WHERE k.status <> 'released' AND t.state IN ('done','cancelled')")).toBe(0);
  expect(n("task WHERE state IN ('active','awaiting_merge') AND (holder_kind IS NOT 'session' OR holder_session IS NULL)")).toBe(0);
  expect(n("task WHERE state = 'blocked' AND holder_kind IS NOT 'human'")).toBe(0);
  expect(n("task t JOIN session s ON s.id = t.holder_session WHERE s.project_id <> t.project_id")).toBe(0);
  // What the database believes is running is what is really running.
  for (const s of w.core.db.all<Session>("SELECT * FROM session")) expect(w.fake.isLive(s.id)).toBe(s.turn_active === 1);
  // No task is forgotten: its owner is running, queued, waiting for something known, or was reported.
  const lost = w.core.db.all<{ id: string; activity: string }>(
    `SELECT t.id, s.activity FROM task t JOIN session s ON s.id = t.holder_session JOIN agent a ON a.id = s.agent_id
     WHERE t.state IN ('active','awaiting_merge') AND s.turn_active = 0 AND a.role <> 'orchestrator'
       AND s.activity NOT IN ('queued','waiting_files')
       AND NOT (s.activity IN ('idle','crashed') AND EXISTS (SELECT 1 FROM orchestrator_event e WHERE e.task_id = t.id AND e.kind IN ('session_idle','session_crashed')))`);
  expect(lost).toEqual([]);
}
