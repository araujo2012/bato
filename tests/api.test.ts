import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeRuntime } from "../src/adapters/fake.ts";
import { createApi, READS } from "../src/api.ts";
import { BatoApp } from "../src/app.ts";
import { LiveLog, toEntries } from "../src/live.ts";

let dir: string, app: BatoApp, fake: FakeRuntime, live: LiveLog, auth: "ok" | "expired";
let api: ReturnType<typeof createApi>;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "bato-api-"));
  mkdirSync(join(dir, "repo"));
  execFileSync("git", ["init", "-q", "-b", "trunk", join(dir, "repo")]);
  fake = new FakeRuntime();
  auth = "expired";
  live = new LiveLog(join(dir, "live"), () => 1);
  app = new BatoApp({ dataDir: join(dir, "data"), promptsDir: join(import.meta.dirname, "../prompts"), runtimes: { claude: fake } });
  await app.start(60_000);
  api = createApi(app, live, async () => auth);
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const contract = { objective: "o", why: "w", criteria: ["c"] };
async function ready() {
  const project = await api.addProject({ name: "Minha Loja", path: join(dir, "repo") });
  const account = api.addAccount({ name: "Pessoal", cli: "claude" });
  api.addStandardAgents(project, account);
  const task = api.createTask(project, { title: "Um", areas: ["src/**"], dependsOn: [], contract });
  api.confirmTask(project, task);
  return { project, account, task };
}
const direct = (project: string) => ({ route: "direct" as const, coveredBy: "text_only" as const, executor: `${project}-executor`, guardian: `${project}-guardian` });

test("from an empty app to a task that runs, only with what the screens offer", async () => {
  const { project, account, task } = await ready();
  expect(project).toBe("minha-loja");
  expect(api.agents()).toHaveLength(6);
  expect(() => api.startTask(project, task, direct(project))).toThrow(); // the account is not logged in
  expect(await api.checkAccount(account)).toBe("expired");
  expect(fake.turns).toHaveLength(0);

  auth = "ok";
  expect(await api.checkAccount(account)).toBe("ok");
  api.startTask(project, task, direct(project));
  expect(fake.turns.at(-1)).toMatchObject({ agent: { role: "executor" }, account: { id: account } });
  const seen = api.task(project, task);
  expect(seen).toMatchObject({ task: { state: "active" }, sessions: [{ agent: "Executor" }] });
  expect(seen.contract).toContain("Objetivo");
  expect(api.tasks(project)[0]!.holder!.agent).toBe("Executor");
  await api.cancelTask(project, task);
  expect(api.task(project, task).task.state).toBe("cancelled");
});

test("standard agents are created once, and a repeated name gets its own id", async () => {
  const { project, account } = await ready();
  api.addStandardAgents(project, account);
  expect(api.agents()).toHaveLength(6);
  expect(api.addAccount({ name: "Pessoal", cli: "claude" })).toBe("pessoal-2");
});

test("refuses a folder that is not a repository, and empty names", async () => {
  await expect(api.addProject({ name: "x", path: dir })).rejects.toThrow(/Git/);
  expect(() => api.addAccount({ name: " ", cli: "claude" })).toThrow(/nome/);
  expect(api.overview()).toMatchObject({ projects: [], accounts: [] });
});

test("a refused contract leaves no task behind", async () => {
  const { project } = await ready();
  expect(() => api.createTask(project, { title: "Dois", areas: [], dependsOn: [], contract: { objective: "", why: "", criteria: [] } })).toThrow();
  expect(api.tasks(project)).toHaveLength(1);
});

test("the history of one project is not reachable from another", async () => {
  const { project, account, task } = await ready();
  auth = "ok";
  await api.checkAccount(account);
  api.startTask(project, task, direct(project));
  const session = api.task(project, task).sessions[0]!.id;
  execFileSync("git", ["init", "-q", join(dir, "other")]);
  const other = await api.addProject({ name: "Outro", path: join(dir, "other") });
  expect(() => api.live(other, session)).toThrow();
  expect(() => api.task(other, task)).toThrow();
});

test("the live view keeps text, commands and errors, and survives a broken line", () => {
  live.add("s", { type: "assistant", message: { content: [{ type: "text", text: "Vou testar" }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }] } });
  live.add("s", { type: "user", message: { content: [{ type: "tool_result", is_error: true, content: [{ type: "text", text: "1 failed" }] }] } });
  live.add("s", { type: "system", subtype: "init" });
  writeFileSync(join(dir, "live", "s.jsonl"), "{half", { flag: "a" });
  expect(live.read("s")).toEqual([{ at: 1, kind: "text", text: "Vou testar" }, { at: 1, kind: "tool", text: "Bash npm test" }, { at: 1, kind: "error", text: "1 failed" }]);
  expect(live.read("none")).toEqual([]);
  expect(toEntries({ type: "assistant" }, 1)).toEqual([]);
});

test("reads leave the data as it was", async () => {
  const { project, task } = await ready();
  const changes = () => app.core.db.get<{ n: number }>("SELECT total_changes() AS n")!.n;
  const before = changes();
  const args: Record<string, unknown[]> = { mainState: [project], decisions: [project], metrics: [project], chat: [project], tasks: [project], task: [project, task], docs: [project], proposals: [project] };
  for (const name of READS) if (!["live", "doc", "diff"].includes(name)) (api[name as "tasks"] as (...a: unknown[]) => unknown)(...(args[name] ?? []));
  expect(changes()).toBe(before);
});
