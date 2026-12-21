import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { claimFiles } from "../src/core/claims.ts";
import { addAgent } from "../src/core/projects.ts";
import { readDoc, readerOf, searchDocs, updateJournal, viewTask, visible } from "../src/docs/access.ts";
import { buildContext, changesSince } from "../src/docs/context.ts";
import { pendingProposals, proposeDoc, resolveProposal } from "../src/docs/proposals.ts";
import { DocStore, GLOBAL } from "../src/docs/store.ts";
import { code, world } from "./helpers.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bato-docs-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const prompts = { promptsDir: join(import.meta.dirname, "../prompts") };
const contract = { objective: "Login com Google", why: "Reduzir desistências", criteria: ["usuário novo cria conta"] };

function setup() {
  const w = world();
  w.project("p"); w.project("q");
  w.core.db.run("UPDATE project SET stack = '[\"typescript\"]' WHERE id = 'p'");
  const store = new DocStore(w.core, dir);
  const t = w.task("p", ["src/auth/**"]);
  store.writeContract("p", t, contract, true);
  const executor = w.start("p", t);
  const add = (id: string, type: "rule" | "decision" | "module" | "lesson" | "project" | "playbook" | "preferences", summary: string, more = {}) =>
    store.create(id, { type, summary, body: `body of ${summary}`, ...more }, "user", "test");
  const ids = (session: string) => visible(w.core, store, readerOf(w.core, session)).map((v) => v.doc.id);
  return { w, store, t, executor, add, ids };
}

test("documents survive a round trip, with accents, quotes and strange summaries", () => {
  const { store } = setup();
  const id = store.create("p", { type: "rule", summary: 'Erros: use "AppError" # nunca\nError', body: "---\nnot a header\n---", scope: ["src\\api\\"], audience: ["executor"] }, "user", "x");
  expect(store.read("p", id)).toMatchObject({ id: "R-001", summary: 'Erros: use "AppError" # nunca Error', scope: ["src/api/**"], audience: ["executor"], body: "---\nnot a header\n---" });
  expect(store.find("p", id).path).toMatch(/rules.R-001-erros-use-apperror-nunca-error\.md$/);
});

test("each change keeps the previous revision, and undo brings it back", () => {
  const { store } = setup();
  const id = store.create("p", { type: "lesson", summary: "one", body: "first" }, "user", "new");
  store.update("p", id, { body: "second" }, "curator", "corrected");
  expect(store.read("p", id).body).toBe("second");
  store.undo("p", id, "user");
  expect(store.read("p", id).body).toBe("first");
  store.remove("p", id, "user", "wrong");
  expect(code(() => store.read("p", id))).toBe("NOT_FOUND");
  store.undo("p", id, "user");
  expect(store.read("p", id).body).toBe("first");
  expect(store.revisions("p", id).map((r) => r.reason)).toEqual(["Undo", "wrong", "Undo", "corrected", "new"]);
  store.remove("p", id, "user", "again");
  expect(store.create("p", { type: "lesson", summary: "two", body: "x" }, "user", "new")).toBe("L-002"); // ids are not reused
});

test("the index can be rebuilt from the files, and reports the broken ones", () => {
  const { w, store, add } = setup();
  add("p", "rule", "r"); add("p", "project", "about");
  const before = w.core.db.all("SELECT * FROM doc_index ORDER BY id");
  writeFileSync(join(dir, "projects/p/docs/rules/broken.md"), "no header");
  w.core.db.run("DELETE FROM doc_index");
  const bad = store.reindex("p");
  expect(bad).toHaveLength(1);
  expect(w.core.db.all("SELECT * FROM doc_index ORDER BY id")).toEqual(before);
});

test("an agent gets both layers, never another project, and only its scope and technology", () => {
  const { add, ids, executor } = setup();
  add("p", "rule", "auth rule", { scope: ["src/auth/**"] });
  add("p", "rule", "billing rule", { scope: ["src/billing/**"] });
  add("q", "rule", "other project");
  add(GLOBAL, "rule", "ts rule", { stack: ["typescript"] });
  add(GLOBAL, "rule", "python rule", { stack: ["python"] });
  add(GLOBAL, "rule", "replaced by the project");
  add("p", "rule", "exception", { overrides: "G-R-003" });
  add(GLOBAL, "playbook", "for executors", { role: "executor" });
  add(GLOBAL, "playbook", "for provers", { role: "prover" });
  expect(ids(executor)).toEqual(["G-P-executor", "G-R-001", "R-001", "R-003"]);
});

test("the matrix refuses what a role may not read, and audience only takes away", () => {
  const { w, store, t, executor, add } = setup();
  const lesson = add("p", "lesson", "time zones");
  const hidden = add("p", "rule", "only for provers", { audience: ["prover"] });
  const playbook = add("p", "playbook", "prover tips", { role: "prover" });
  const orchestrator = w.orch("p");
  expect(code(() => readDoc(w.core, store, executor, hidden))).toBe("NO_ACCESS");
  expect(code(() => readDoc(w.core, store, executor, playbook))).toBe("NO_ACCESS");
  expect(code(() => readDoc(w.core, store, orchestrator, lesson))).toBe("NO_ACCESS");
  expect(readDoc(w.core, store, executor, lesson).body).toContain("time zones");
  expect(searchDocs(w.core, store, executor, "provers")).toEqual([]); // does not even appear
  expect(searchDocs(w.core, store, executor, "zones").map((d) => d.id)).toEqual([lesson]);
  updateJournal(w.core, store, executor, t, "## Situação\nmeio caminho");
  expect(viewTask(w.core, store, executor).journal).toContain("meio caminho");
  const prover = w.core.db.get<{ id: string }>("INSERT INTO session (id, project_id, task_id, agent_id, activity, started_at) VALUES ('pv','p',?,'p-prover','finished',0) RETURNING id", t)!.id;
  expect(viewTask(w.core, store, prover)).not.toHaveProperty("journal");
  expect(viewTask(w.core, store, prover).contract).toContain("C1: usuário novo");
  expect(code(() => viewTask(w.core, store, w.orch("q"), t))).toBe("NOT_FOUND");
});

test("a role created by the user starts with the minimum, and can be adjusted", () => {
  const { w, store, t, add, ids } = setup();
  add("p", "project", "about"); add("p", "rule", "r"); add("p", "lesson", "l");
  addAgent(w.core, { id: "p-designer", name: "d", role: "designer", accountId: "p-acc", projects: ["p"] });
  w.core.db.run("INSERT INTO session (id, project_id, task_id, agent_id, activity, started_at) VALUES ('ds','p',?,'p-designer','finished',0)", t);
  expect(ids("ds")).toEqual(["R-001", "project"]);
  w.core.db.run("UPDATE agent SET reads = '{\"lesson\":\"optional\"}' WHERE id = 'p-designer'");
  expect(ids("ds")).toEqual(["L-001", "R-001", "project"]);
  expect(buildContext(w.core, store, "ds", prompts).text).toContain("com a função designer");
});

test("the context has the instructions, the contract, the required documents and an index of the rest", () => {
  const { w, store, executor, add } = setup();
  add("p", "rule", "auth rule"); add("p", "decision", "cookies"); add(GLOBAL, "preferences", "short answers");
  add(GLOBAL, "playbook", "global tips", { role: "executor" }); add("p", "playbook", "project tips", { role: "executor" });
  const { text } = buildContext(w.core, store, executor, prompts);
  const at = (s: string) => { const i = text.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
  const order = ["Você é p-executor, com a função executor", "BASTÃO", "body of global tips", "body of project tips", "Login com Google", "body of auth rule", "body of short answers", "- D-001: cookies"].map(at);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(text).not.toContain("body of cookies");
  expect(w.core.db.all("SELECT doc_id FROM doc_access WHERE session_id = ? AND mode = 'required'", executor)).toHaveLength(4);
  const orchestrator = buildContext(w.core, store, w.orch("p"), prompts).text;
  expect(orchestrator).not.toContain("BASTÃO");
  expect(orchestrator).not.toContain("auth rule");
});

test("over the budget, lessons become summaries but the contract and the rules stay whole", () => {
  const { w, store, executor, add } = setup();
  const rule = add("p", "rule", "long rule", { body: "R".repeat(3000) });
  add("p", "lesson", "long lesson", { body: "L".repeat(5000) });
  const { text, shortened, tooBig } = buildContext(w.core, store, executor, { ...prompts, budget: 9000 });
  expect(shortened).toEqual(["- L-001: long lesson"]);
  expect(text).toContain("R".repeat(3000));
  expect(text).toContain("Login com Google");
  expect(tooBig).toBe(false);
  store.update("p", rule, { body: "R".repeat(9000) }, "user", "bigger");
  expect(buildContext(w.core, store, executor, { ...prompts, budget: 9000 }).tooBig).toBe(true);
  expect(w.events("scope_too_big")).toHaveLength(1);
});

test("a required document that changes during the task is sent again, once", () => {
  const { w, store, executor, add } = setup();
  const rule = add("p", "rule", "r");
  buildContext(w.core, store, executor, prompts);
  expect(changesSince(w.core, store, executor)).toBeUndefined();
  store.update("p", rule, { body: "new text" }, "user", "changed");
  expect(changesSince(w.core, store, executor)).toContain("new text");
  expect(changesSince(w.core, store, executor)).toBeUndefined();
  store.remove("p", rule, "user", "wrong");
  expect(changesSince(w.core, store, executor)).toContain("Não valem mais: R-001");
  expect(changesSince(w.core, store, executor)).toBeUndefined();
});

test("proposals wait for a decision without stopping the task, and other tasks see them as not reviewed", () => {
  const { w, store, executor } = setup();
  const p = { type: "lesson" as const, summary: "e-mails", content: "normalize first", evidence: "test X", scope: ["src/auth/**"] };
  const id = proposeDoc(w.core, executor, p);
  expect(w.t("p", w.s(executor).task_id!).holder_session).toBe(executor);
  expect(buildContext(w.core, store, executor, prompts).text).toMatch(/Propostas não avaliadas\n- e-mails: normalize first/);
  expect(pendingProposals(w.core, "p", ["src/billing/**"])).toEqual([]);
  expect(code(() => resolveProposal(w.core, store, "q", id, { decision: "reject" }, "x", "user"))).toBe("NOT_FOUND");
  const doc = resolveProposal(w.core, store, "p", id, { decision: "create" }, "useful", "user")!;
  expect(store.read("p", doc)).toMatchObject({ body: "normalize first", source: w.s(executor).task_id });
  expect(code(() => resolveProposal(w.core, store, "p", id, { decision: "reject" }, "x", "user"))).toBe("WRONG_STATE");
  const again = proposeDoc(w.core, executor, p);
  expect(code(() => resolveProposal(w.core, store, "p", again, { decision: "promote", summary: "s", body: "b" }, "x", "curator"))).toBe("NOT_ALLOWED");
  expect(resolveProposal(w.core, store, "p", again, { decision: "promote", summary: "s", body: "b" }, "x", "user")).toBe("G-L-001");
  expect(code(() => proposeDoc(w.core, executor, { ...p, fromUser: true }))).toBe("NOT_ALLOWED");
});

test("the contract only changes with the user, and paths cannot escape the data folder", () => {
  const { store, t } = setup();
  expect(code(() => store.writeContract("p", t, contract))).toBe("WRONG_STATE");
  expect(code(() => store.readTaskFile("p", "../../x", "journal.md"))).toBe("NOT_FOUND");
  expect(code(() => store.create("p", { type: "playbook", summary: "x", body: "x", role: "../../x" }, "user", "x"))).toBe("INVALID");
  expect(readFileSync(join(dir, `projects/p/tasks/${t}/contract.md`), "utf8")).toContain("## Critérios de aceite");
});

test("only the Executor that holds the baton writes the journal, in about one page", () => {
  const { w, store, t, executor } = setup();
  expect(code(() => updateJournal(w.core, store, executor, t, "x".repeat(7000)))).toBe("INVALID");
  expect(code(() => updateJournal(w.core, store, w.orch("p"), t, "x"))).toBe("NOT_BATON_HOLDER");
  claimFiles(w.core, executor, t, ["lib/**"]);
  updateJournal(w.core, store, executor, t, "ok");
});

test("the instructions work with the line endings of Windows", () => {
  const { w, store } = setup();
  for (const name of ["base", "orchestrator"]) writeFileSync(join(dir, `${name}.md`), readFileSync(join(prompts.promptsDir, `${name}.md`), "utf8").replace(/\r?\n/g, "\r\n"));
  const orchestrator = (promptsDir: string) => buildContext(w.core, store, w.orch("p"), { promptsDir }).text;
  expect(orchestrator(dir)).toBe(orchestrator(prompts.promptsDir));
});
