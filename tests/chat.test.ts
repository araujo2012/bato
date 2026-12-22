import { expect, test } from "vitest";
import { createApi } from "../src/api.ts";
import { graph } from "../src/coordinator.ts";
import { addAgent, addProject, createTask, getProject, getTask } from "../src/core/projects.ts";
import { obstacles } from "../src/core/scheduling.ts";
import { world } from "./app-world.ts";

const contract = (objective: string) => ({ objective, why: "Os clientes pedem", criteria: ["O arquivo abre no Excel com acentos"], assumptions: ["Separador ;"] });

test("an idea in free text becomes confirmed tasks that reach the merge", async () => {
  const w = await world();
  const api = createApi(w.app, { read: () => [] } as never, async () => "ok");
  await api.say("p", "Quero exportar os relatórios em CSV");
  const first = w.last("interlocutor");
  expect(first.prompt).toMatch(/### O usuário disse\nQuero exportar os relatórios em CSV[\s\S]*### Grafo de p/);
  expect(api.chat("p")).toMatchObject({ working: true, messages: [{ author: "user" }] });
  const s = first.sessionId;

  const ids = JSON.parse(await w.ok(s, "create_tasks", { tasks: [
    { key: "export", title: "Gerar o CSV", areas: ["src/export/**"], contract: contract("Gerar o CSV") },
    { key: "button", title: "Botão de exportar", areas: ["src/ui/**"], depends_on: ["export"], contract: contract("Botão na tela") },
  ] })) as Record<string, string>;
  expect(ids).toEqual({ export: "T-1", button: "T-2" });
  await w.ok(s, "propose_doc", { type: "rule", summary: "CSV usa ponto e vírgula", content: "Use ; como separador.", evidence: "O usuário pediu", scope: ["src/export/**"], from_user: true });
  await w.ok(s, "reply_user", { text: "Plano: T-1 gera o CSV, T-2 põe o botão. Confirma?" });
  w.end(s);
  expect(w.turns("orchestrator")).toHaveLength(0); // drafts do not start
  expect(w.turns("curator")).toHaveLength(1); // the rule of the user goes at once
  expect(api.chat("p")).toMatchObject({ working: false, messages: [{ author: "user" }, { author: "agent", text: expect.stringContaining("Confirma?") }], plan: [{ id: "T-1", state: "draft" }, { id: "T-2", state: "draft" }] });

  await api.say("p", "Chame o botão de Baixar CSV");
  expect(w.last("interlocutor").sessionId).toBe(s); // the same conversation remembers
  expect(w.last("interlocutor").prompt).toContain("Chame o botão de Baixar CSV");
  await w.ok(s, "update_draft", { task_id: "T-2", title: "Botão Baixar CSV" });
  w.end(s);

  const conversation = api.chat("p").conversation!;
  expect(api.confirmPlan("p", conversation)).toEqual(["T-1", "T-2"]);
  expect((await w.call(s, "update_draft", { task_id: "T-2", title: "x" })).text).toMatch(/^WRONG_STATE/);
  const orch = w.last("orchestrator").sessionId;
  expect(w.last("orchestrator").prompt).toContain("T-1 pode começar");
  await w.start(orch, "T-1");
  w.settle();
  await w.finish("T-1");
  await w.start(w.last("orchestrator").sessionId, "T-2");
  w.settle();
  expect(w.app.store.readTaskFile("p", "T-2", "contract.md")).toMatch(/# T-2: Botão Baixar CSV[\s\S]*Depende de: T-1/);
  await w.finish("T-2");
  expect(api.tasks("p").map((t) => [t.id, t.state])).toEqual([["T-2", "done"], ["T-1", "done"]]);

  // What the user did meanwhile reaches the Interlocutor with the next message.
  await api.say("p", "Obrigado");
  expect(w.last("interlocutor").prompt).toMatch(/Confirmei o plano: T-1, T-2\.\n\nObrigado/);
});

test("only the Interlocutor talks and plans, and a new conversation starts clean", async () => {
  const w = await world();
  const api = createApi(w.app, { read: () => [] } as never, async () => "ok");
  await api.say("p", "oi");
  const s = w.last("interlocutor").sessionId;
  const id = w.task("other", ["src/x/**"]);
  for (const t of w.turns("orchestrator")) if (w.fake.isLive(t.sessionId)) { await w.start(t.sessionId, id); w.end(t.sessionId); }
  expect((await w.call(w.holder(id), "create_tasks", { tasks: [{ key: "a", title: "a", areas: ["a/**"], contract: contract("a") }] })).text).toMatch(/^NOT_ALLOWED/);
  expect((await w.call(w.holder(id), "reply_user", { text: "hi" })).text).toMatch(/^NOT_ALLOWED/);
  expect((await w.call(s, "update_draft", { task_id: id, title: "mine" })).text).toMatch(/^NOT_ALLOWED/); // not a draft of this conversation
  expect((await w.call(s, "create_tasks", { tasks: [{ key: "a", title: "a", areas: ["a/**"], depends_on: ["zzz"], contract: contract("a") }] })).text).toMatch(/^INVALID/);
  expect(api.chat("p").plan).toEqual([]); // nothing half created
  w.end(s);
  api.newConversation("p");
  expect(api.chat("p").conversation).toBeNull();
  await api.say("p", "outra ideia");
  expect(w.last("interlocutor").sessionId).not.toBe(s);
  expect(() => api.confirmPlan("p", api.chat("p").conversation!)).toThrow(/rascunhos/);
});

test("with the user's leave, one conversation plans tasks in two projects, and each project starts its own", async () => {
  const w = await world();
  const api = createApi(w.app, { read: () => [] } as never, async () => "ok");
  addProject(w.c, { id: "app", name: "Aplicativo", path: w.app.dataDir });
  addProject(w.c, { id: "z", name: "z", path: w.app.dataDir });
  for (const role of ["orchestrator", "executor", "guardian"]) addAgent(w.c, { id: `app-${role}`, name: role, role, accountId: "acc", projects: ["app"] });
  const foreign = createTask(w.c, { projectId: "z", title: "z", areas: ["z/**"] });
  await api.say("p", "A API nova e a tela do aplicativo que a usa");
  const s = w.last("interlocutor").sessionId;
  const draft = (key: string, project?: string, depends_on?: string[]) => ({ key, ...(project ? { project } : {}), title: key, areas: [`src/${key}/**`], ...(depends_on ? { depends_on } : {}), contract: contract(`GET /pedidos para ${key}`) });
  expect((await w.call(s, "create_tasks", { tasks: [draft("screen", "app")] })).text).toMatch(/^NOT_ALLOWED/);
  w.end(s);

  api.allowProject("p", "app");
  expect(api.chat("p").allowed).toEqual(["app"]);
  await api.say("p", "Pode criar no aplicativo");
  expect(w.last("interlocutor").prompt).toMatch(/Autorizei esta conversa a criar tasks também no projeto Aplicativo[\s\S]*### Outros projetos desta conversa\n### Grafo de Aplicativo/);
  expect((await w.call(s, "create_tasks", { tasks: [draft("x", undefined, [foreign])] })).text).toMatch(/^NOT_FOUND/); // a project it was not given
  const ids = JSON.parse(await w.ok(s, "create_tasks", { tasks: [draft("api"), draft("screen", "app", ["api"])] })) as Record<string, string>;
  await w.ok(s, "update_draft", { task_id: ids["screen"], title: "Tela de pedidos" });
  w.end(s);
  expect(w.app.store.readTaskFile("app", ids["screen"]!, "contract.md")).toMatch(/Tela de pedidos[\s\S]*GET \/pedidos/);
  expect(api.chat("p").plan.map((t) => [t.id, t.project_id])).toEqual([[ids["api"], "p"], [ids["screen"], "app"]]);

  expect(api.confirmPlan("p", api.chat("p").conversation!)).toEqual([ids["api"], ids["screen"]]);
  w.settle();
  expect(getTask(w.c, "app", ids["screen"]!).state).toBe("ready");
  expect(obstacles(w.c, "app", ids["screen"]!)).toContain("dependency_pending");
  expect(graph(w.c, getProject(w.c, "app"))).toContain(`depende de ${ids["api"]} (ready, no projeto p)`);
  await w.start(w.last("orchestrator").sessionId, ids["api"]!);
  w.settle();
  await w.finish(ids["api"]!);
  expect(w.turns("orchestrator").filter((t) => t.agent.id === "app-orchestrator").at(-1)!.prompt).toContain(`${ids["screen"]} pode começar`);
});
