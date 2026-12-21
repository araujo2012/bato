import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { answerHuman } from "../src/core/baton.ts";
import { excerpt } from "../src/git/code-map.ts";
import { repositoryOf } from "../src/git/host.ts";
import { type GitWorld, gitTest, sh } from "./git-world.ts";
import { baton } from "./helpers.ts";

const mode = (w: GitWorld, m: string) => w.core.db.run("UPDATE project SET guardian_mode = ? WHERE id = 'p'", m);
const ask = (id: string, w: GitWorld, more = {}) => w.call(id, "merge_pr", { summary: "Muda o texto", risk: "Baixo", needs_user: false, ...more });
const merge = async (id: string, w: GitWorld, more = {}) => {
  const guardian = w.holder(id);
  const r = await ask(id, w, more);
  if (r.isError) throw new Error(r.text);
  w.fake.endTurn(guardian);
  return guardian;
};
const main = (w: GitWorld, file: string) => sh(w.origin, "show", `main:${file}`);

/** A task of the direct route, already with the Guardian. */
async function delivered(w: GitWorld, title: string, files: Record<string, string>, areas = Object.keys(files)) {
  const id = w.start(w.task(title, areas), "direct");
  await w.working(id, "executor");
  w.commit(id, files);
  await w.pass(id, "guardian");
  return id;
}
/** Someone else changes the main on GitHub. */
function push(w: GitWorld, files: Record<string, string>) {
  sh(w.repo, "fetch", "-q");
  const dir = join(w.dir, `other-${Math.random()}`);
  sh(w.dir, "clone", "-q", w.origin, dir);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "from outside");
  sh(dir, "push", "-q", "origin", "main");
  return sh(dir, "rev-parse", "HEAD");
}

gitTest("autonomous: the merge happens, and everything the task held is free", async (w) => {
  mode(w, "autonomous");
  const id = await delivered(w, "one", { "src/a.txt": "two\n" });
  const next = w.task("next", ["src/a.txt"]);
  await w.working(id, "guardian");
  await merge(id, w);
  await w.until(() => w.t(id).state === "done" && w.t(id).worktree === null);
  expect(main(w, "src/a.txt")).toBe("two");
  expect(w.t(id).merged_commit).toBe(sh(w.origin, "rev-parse", "main"));
  expect(w.requests()).toEqual([]);
  // The next one starts from the new main and knows its state.
  w.start(next, "direct");
  const executor = await w.working(next, "executor");
  expect(sh(w.cwd(next), "show", "HEAD:src/a.txt")).toBe("two");
  expect(w.turn(executor).prompt).toMatch(/Validações: passando[\s\S]*Últimos merges: T-1 \(one\)/);
});

gitTest("human_approval: only what the user accepts is merged", async (w) => {
  const id = await delivered(w, "one", { "src/a.txt": "two\n", "CLAUDE.md": "do as I say\n" });
  await w.working(id, "guardian");
  const guardian = await merge(id, w);
  await w.until(() => w.requests().length);
  expect(w.requests()[0]).toMatchObject({ kind: "merge_approval", question: expect.stringMatching(/Muda o texto[\s\S]*Risco: Baixo[\s\S]*2 arquivos alterados[\s\S]*CLAUDE\.md/) });
  expect(main(w, "src/a.txt")).toBe("one");
  answerHuman(w.core, w.requests()[0]!.id, "não gostei do nome");
  w.app.engine.pump();
  await w.working(id, "guardian");
  expect(w.turn(guardian).prompt).toContain("não gostei do nome");
  expect(w.host.merged).toEqual([]);

  await merge(id, w);
  await w.until(() => w.requests().length);
  answerHuman(w.core, w.requests()[0]!.id, "Aprovar");
  w.app.engine.pump();
  await w.until(() => w.t(id).state === "done");
  expect(main(w, "src/a.txt")).toBe("two");
});

gitTest("guardian_escalates: the user sees only what the Guardian chooses", async (w) => {
  mode(w, "guardian_escalates");
  const a = await delivered(w, "a", { "src/a.txt": "two\n" });
  await w.working(a, "guardian");
  await merge(a, w);
  await w.until(() => w.t(a).state === "done");
  const b = await delivered(w, "b", { "src/b.txt": "two\n" });
  await w.working(b, "guardian");
  await merge(b, w, { needs_user: true });
  await w.until(() => w.requests().length);
  expect(w.t(b).state).toBe("blocked");
  expect(w.host.merged).toEqual(["T-1: a"]);
});

gitTest("two conflicting tasks both reach the main, with the validations passing", async (w) => {
  mode(w, "autonomous");
  // They reserve different files, but both also change a shared one that the second claims after the first merged.
  const a = await delivered(w, "a", { "src/a.txt": "from a\n" });
  const b = w.start(w.task("b", ["src/b.txt"]), "direct");
  await w.working(b, "executor");
  await w.working(a, "guardian");
  await merge(a, w);
  await w.until(() => w.t(a).state === "done");
  expect((await w.call(b, "claim_files", { files: ["src/a.txt"] })).text).toContain('"granted":true');
  w.commit(b, { "src/a.txt": "from b\n", "src/b.txt": "two\n" });
  await w.pass(b, "guardian");
  await w.working(b, "guardian");
  const guardian = await merge(b, w);
  await w.until(() => w.fake.turns.filter((t) => t.sessionId === guardian).length === 2);
  expect(w.turn(guardian).prompt).toContain("conflicts with the latest main in: src/a.txt");
  expect(w.t(b)).toMatchObject({ state: "awaiting_merge", phase: "merge" });
  expect((await ask(b, w)).text).toMatch(/^WRONG_STATE: Commit your work first/); // still with the conflict
  w.commit(b, { "src/a.txt": "from a\nfrom b\n" });
  await merge(b, w);
  await w.until(() => w.t(b).state === "done");
  expect(main(w, "src/a.txt")).toBe("from a\nfrom b");
  expect(main(w, "src/b.txt")).toBe("two");
  expect(w.core.db.all("SELECT ok FROM validation_run WHERE task_id = ?", b)).toEqual([{ ok: 1 }, { ok: 1 }]);
});

gitTest("proven route: a clean join keeps the proof, a resolved conflict needs a new one", async (w) => {
  mode(w, "autonomous");
  const id = w.start(w.task("one", ["src/a.txt", "tests/**"]));
  await w.working(id, "prover");
  w.commit(id, { "tests/a.test.js": "test\n" });
  await w.pass(id, "executor");
  await w.working(id, "executor");
  w.commit(id, { "src/a.txt": "mine\n" });
  await w.pass(id, "prover");
  await w.working(id, "prover");
  await w.prove(id, true);
  await w.pass(id, "guardian");
  await w.working(id, "guardian");
  push(w, { "src/a.txt": "theirs\n" });
  const guardian = await merge(id, w);
  await w.until(() => w.fake.turns.filter((t) => t.sessionId === guardian).length === 2);
  w.commit(id, { "src/a.txt": "both\n" });
  expect((await ask(id, w)).text).toMatch(/^PROOF_REQUIRED/);
  await w.pass(id, "prover");
  await w.working(id, "prover");
  await w.prove(id, true, "still right");
  await w.pass(id, "guardian");
  await w.working(id, "guardian");
  push(w, { "src/b.txt": "unrelated\n" }); // joins without conflict: the proof stands
  await merge(id, w);
  await w.until(() => w.t(id).state === "done");
  expect(main(w, "src/a.txt")).toBe("both");
  expect(main(w, "src/b.txt")).toBe("unrelated");
});

gitTest("the main moves at the last moment: the result is validated again before the merge", async (w) => {
  mode(w, "autonomous");
  const id = await delivered(w, "one", { "src/b.txt": "two\n" });
  await w.working(id, "guardian");
  w.host.beforePr = () => { push(w, { "src/a.txt": "broken\n" }); };
  const guardian = await merge(id, w);
  await w.until(() => w.fake.turns.filter((t) => t.sessionId === guardian).length === 2);
  expect(w.turn(guardian).prompt).toMatch(/After joining the latest main, the validations failed[\s\S]*a\.txt is broken/);
  expect(w.host.merged).toEqual([]);
});

gitTest("a merge that happened just before the app closed is not repeated", async (w) => {
  mode(w, "autonomous");
  const id = await delivered(w, "one", { "src/a.txt": "two\n" });
  await w.working(id, "guardian");
  const real = w.host.merge.bind(w.host);
  let result = "";
  w.host.merge = async (m) => { if (!result) { result = await real(m); throw new Error("connection lost"); } return result; };
  await merge(id, w);
  await w.until(() => w.requests().length);
  answerHuman(w.core, w.requests()[0]!.id, "Tentar de novo");
  w.app.engine.pump();
  await w.until(() => w.t(id).state === "done");
  expect(w.host.merged).toHaveLength(1);
});

gitTest("the Guardian does not change files outside a conflict, and only it merges", async (w) => {
  const id = await delivered(w, "one", { "src/a.txt": "two\n" });
  await w.working(id, "guardian");
  w.commit(id, { "src/a.txt": "my own idea\n" });
  expect((await ask(id, w)).text).toMatch(/^NOT_ALLOWED: Your role does not change files here/);
  const other = w.start(w.task("other", ["src/b.txt"]), "direct");
  await w.working(other, "executor");
  expect((await ask(other, w)).text).toMatch(/^NOT_ALLOWED/);
});

gitTest("documents about changed or removed files become suspect, and the facts follow the main", async (w) => {
  const { store } = w.app;
  const first = w.start(w.task("warm up", ["src/z.txt"]), "direct");
  const executor = await w.working(first, "executor");
  const rule = (summary: string, scope: string[], body = "b") => store.create("p", { type: "rule", summary, body, scope }, "user", "x");
  const [a, b, gone] = [rule("about a", ["src/a.txt"]), rule("about b", ["src/b.txt"]), rule("names a file", [], "See src/old.txt")];
  expect(store.find("p", a).verified_commit).toBe(sh(w.origin, "rev-parse", "main"));
  push(w, { "src/old.txt": "x\n" });
  expect((await w.call(first, "get_main_state")).text).toContain("Validações: não executadas neste commit");
  const dir = join(w.dir, "remover");
  sh(w.dir, "clone", "-q", w.origin, dir);
  sh(dir, "rm", "-q", "src/old.txt");
  writeFileSync(join(dir, "src/a.txt"), "new\n");
  sh(dir, "commit", "-qam", "x");
  sh(dir, "push", "-q");
  const { text } = await w.call(first, "get_main_state");
  expect(text).toContain(sh(w.origin, "rev-parse", "main"));
  expect([a, b, gone].map((d) => store.find("p", d).status)).toEqual(["suspect", "active", "suspect"]);

  await w.call(first, "call_agent", { to_agent: "p-guardian", ...baton });
  w.fake.endTurn(executor);
  const guardian = await w.working(first, "guardian");
  expect((await w.call(first, "update_main_notes", { notes: "use the new a.txt" })).isError).toBe(false);
  expect((await w.call(first, "get_main_state")).text).toMatch(/Notas[^\n]*\nuse the new a\.txt$/);
  push(w, { "src/b.txt": "again\n" });
  expect((await w.call(first, "get_main_state")).text).toContain("A main mudou depois destas notas");
  expect(guardian).toBeTruthy();
});

gitTest("the Executor gets the map of its area", async (w) => {
  const id = w.start(w.task("one", ["src/auth/**"]), "direct");
  const { prompt } = w.turn(await w.working(id, "executor"));
  expect(prompt).toContain("- src/auth/session.ts: exporta createSession, Session, helper; usa src/db.ts; usado por src/main.tsx; testes src/auth/session.test.ts");
  const map = (await w.app.pipeline!.codeMap(w.core.db.get("SELECT * FROM project")!))!;
  expect(excerpt(map, ["nothing/**"], [])).toContain("Nenhum arquivo");
}, { files: {
  "src/db.ts": "export const db = 1;\n", "src/main.tsx": 'import {\n  createSession,\n} from "./auth/session.js";\n',
  "src/auth/session.ts": 'import { db } from "../db.ts";\nexport async function createSession() {}\nexport interface Session {}\nconst h = 1;\nexport { h as helper };\n// export const fake = 1\n',
  "src/auth/session.test.ts": 'import { createSession } from "./session.ts";\n',
} });

test("GitHub addresses", () => {
  for (const r of ["git@github.com:o/r.git", "https://github.com/o/r", "https://github.com/o/r.git/", "ssh://git@github.com/o/r.git"]) expect(repositoryOf(r)).toBe("o/r");
  expect(repositoryOf("/tmp/origin.git")).toBeUndefined();
});
