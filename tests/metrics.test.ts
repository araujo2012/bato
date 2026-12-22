import { expect, test } from "vitest";
import { graph } from "../src/coordinator.ts";
import { metrics } from "../src/core/metrics.ts";
import { getProject } from "../src/core/projects.ts";
import { world } from "./app-world.ts";

test("the results come from what happened, and the Orchestrator reads them", async () => {
  const w = await world();
  expect(metrics(w.c, "p").routes.all.tasks).toBe(0);
  expect(graph(w.c, getProject(w.c, "p"))).not.toContain("Resultados até agora");
  const id = w.task("Exportar CSV", ["src/export/**"]);
  const orch = w.last("orchestrator").sessionId;
  await w.start(orch, id);
  w.fake.emit(orch, { type: "turn_ended", usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 7, cost: 0.25 } });
  w.settle();
  const executor = w.holder(id);
  // A quiet agent is marked as stopped, and then shows it was only thinking.
  await w.advance(11 * 60_000);
  expect(w.c.db.get<{ activity: string }>("SELECT activity FROM session WHERE id = ?", executor)!.activity).toBe("stalled");
  w.fake.emit(executor, { type: "output" });
  w.settle();
  await w.finish(id);

  const m = metrics(w.c, "p");
  expect(m.routes.all).toMatchObject({ tasks: 1, firstProof: null, passes: 1, recoveries: 0, humans: 0 });
  expect(m.routes.direct.tasks).toBe(1);
  expect(m.routes.proven.tasks).toBe(0);
  expect(m).toMatchObject({ stalled: 1, falseAlarms: 1, crashes: 0 });
  expect(m.executors).toEqual([{ agent: "executor", tasks: 1, firstProof: null, recoveries: 0 }]);
  expect(m.usage.find((u) => u.role === "orchestrator")).toMatchObject({ input: 150, output: 7, cost: 0.25 });
  expect(graph(w.c, getProject(w.c, "p"))).toMatch(/Resultados até agora:\n- Rota direta: 1 tasks[\s\S]*- executor: 1 tasks/);
});

test("a crash counts once, and an interruption the user asked for does not count", async () => {
  const w = await world();
  const id = w.task("a", ["src/a/**"]);
  await w.start(w.last("orchestrator").sessionId, id);
  w.settle();
  w.fake.crash(w.holder(id));
  w.settle();
  expect(metrics(w.c, "p").crashes).toBe(1);
  const other = w.task("b", ["src/b/**"]);
  await w.start(w.last("orchestrator").sessionId, other);
  w.settle();
  w.fake.ignoreInterrupt = true; // the process has to be ended
  await w.app.engine.pauseTask("p", other);
  expect(w.fake.calls).toContain(`stop:${w.holder(other)}`);
  expect(metrics(w.c, "p").crashes).toBe(1);
});
