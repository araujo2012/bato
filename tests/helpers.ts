import { FakeRuntime } from "../src/adapters/fake.ts";
import { Engine, type EngineOptions } from "../src/core/engine.ts";
import { addAccount, addAgent, addProject, confirmTask, createTask, getSession, getTask, type NewTask } from "../src/core/projects.ts";
import { startTask } from "../src/core/scheduling.ts";
import type { Baton, Core, Priority, Route } from "../src/core/types.ts";
import { Db } from "../src/storage/db.ts";

export const baton: Baton = { reason: "r", done_so_far: "d", expected: "e" };

export function world(options: EngineOptions & { db?: Db } = {}) {
  let time = 1_000_000;
  const core: Core = { db: options.db ?? new Db(), now: () => time };
  const fake = new FakeRuntime();
  const engine = new Engine(core, { fake }, { graceMs: 20, ...options });
  const orch = new Map<string, string>();

  const w = {
    core, fake, engine,
    advance: (ms: number) => { time += ms; },
    /** A project with one agent per role, named `<project>-<role>`. */
    project(id: string, o: { priority?: Priority; maxParallel?: number; accountMax?: number } = {}) {
      addProject(core, { id, name: id, path: `/repo/${id}`, ...o });
      addAccount(core, { id: `${id}-acc`, name: `${id}-acc`, cli: "fake", dir: `/acc/${id}`, maxSessions: o.accountMax ?? 20 });
      for (const role of ["executor", "prover", "guardian", "orchestrator"]) addAgent(core, { id: `${id}-${role}`, name: `${id}-${role}`, role, accountId: `${id}-acc`, projects: [id] });
      orch.set(id, engine.openSession(id, `${id}-orchestrator`, "wake"));
      return id;
    },
    orch: (project: string) => orch.get(project)!,
    task(projectId: string, areas: string[], o: Partial<NewTask> = {}) {
      const id = createTask(core, { projectId, title: "t", areas, ...o });
      confirmTask(core, projectId, id);
      return id;
    },
    start(project: string, taskId: string, route: Route = "direct") {
      const session = startTask(core, orch.get(project)!, {
        taskId, route, reason: "because", coveredBy: "existing_tests",
        agents: { executor: `${project}-executor`, guardian: `${project}-guardian`, ...(route === "proven" ? { prover: `${project}-prover` } : {}) },
      });
      engine.pump();
      return session;
    },
    s: (id: string) => getSession(core, id),
    t: (project: string, id: string) => getTask(core, project, id),
    holder: (project: string, id: string) => getTask(core, project, id).holder_session!,
    prompts: (sessionId: string) => fake.turns.filter((t) => t.sessionId === sessionId).map((t) => t.prompt),
    events: (kind: string) => core.db.all<{ task_id: string; project_id: string }>("SELECT * FROM orchestrator_event WHERE kind = ? ORDER BY id", kind),
    requests: () => core.db.all<{ id: number; kind: string; question: string }>("SELECT * FROM human_request WHERE answered_at IS NULL ORDER BY id"),
  };
  return w;
}

export const code = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (e) { return (e as { code?: string }).code ?? String(e); }
  return undefined;
};
