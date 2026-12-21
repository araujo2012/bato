import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { answerHuman } from "../src/core/baton.ts";
import { parseCommand, runCommand } from "../src/platform/commands.ts";
import { type GitWorld, gitTest, gitWorld, sh } from "./git-world.ts";
import { baton } from "./helpers.ts";


/** Up to the Executor working on a task whose tests are written. */
async function implementing(w: GitWorld, title = "one") {
  const id = w.start(w.task(title, ["src/**", "tests/**"]));
  await w.working(id, "prover");
  w.commit(id, { "tests/a.test.js": "test one\n" });
  await w.pass(id, "executor");
  await w.working(id, "executor");
  return id;
}

gitTest("proven route: worktree, tests, implementation, validations, pull request, proof", async (w) => {
  const id = await implementing(w, "Login com Google");
  const t = w.t(id);
  expect(t.branch).toBe(`task/${id}-login-com-google`);
  expect(w.turn(w.holder(id)).cwd).toBe(t.worktree);
  w.commit(id, { "src/a.txt": "two\n" });
  await w.pass(id, "prover", { reason: "MY-SECRET-REASON", done_so_far: "MY-SECRET-SUMMARY" });
  const prover = await w.working(id, "prover");

  // The Prover continues in its session, with the job of verifying and without the opinion of the Executor.
  const { prompt } = w.turn(prover);
  expect(prompt).toContain("Suponha que existe uma falha");
  expect(prompt).toContain(w.t(id).last_commit!);
  expect(prompt).not.toMatch(/MY-SECRET/);
  expect(w.host.prs).toMatchObject([{ branch: t.branch, title: `${id}: Login com Google`, body: expect.stringContaining("it works") }]);
  expect(w.t(id).pr).toMatch(/pr\/1$/);
  expect(sh(w.origin, "rev-parse", t.branch!)).toBe(w.t(id).last_commit);

  await w.prove(id, true);
  await w.pass(id, "guardian");
  await w.working(id, "guardian");
  expect(w.t(id)).toMatchObject({ state: "awaiting_merge", gate: null });
  expect(sh(w.origin, "show", "main:src/a.txt")).toBe("one");
  expect(sh(w.repo, "status", "--porcelain")).toBe(""); // the folder of the user is not touched
});

gitTest("two tasks run at the same time, each in its own folder", async (w) => {
  const a = w.start(w.task("a", ["src/a.txt"]), "direct"), b = w.start(w.task("b", ["src/b.txt"]), "direct");
  await Promise.all([w.working(a), w.working(b)]);
  expect(w.cwd(a)).not.toBe(w.cwd(b));
  w.commit(a, { "src/a.txt": "from a\n" });
  w.commit(b, { "src/b.txt": "from b\n" });
  expect(readFileSync(join(w.cwd(a), "src/b.txt"), "utf8")).toBe("one\n");
  await Promise.all([w.pass(a, "guardian"), w.pass(b, "guardian")]);
  await w.until(() => w.host.prs.length === 2 && !w.t(a).gate && !w.t(b).gate);
  // What one agent may read leaves out the folder of the other task.
  const access = w.app.pipeline!.access(w.s(w.holder(a)));
  expect(access.deny).toContain(w.cwd(b));
  expect(access.deny).not.toContain(w.cwd(a));
  expect(access.write.join()).not.toMatch(/hooks|config/);
});

gitTest("a planted error is found by the Prover and goes back with the evidence", async (w) => {
  const id = await implementing(w);
  const executor = w.holder(id);
  w.commit(id, { "src/a.txt": "two, with an error\n" });
  await w.pass(id, "prover");
  await w.working(id, "prover");
  w.commit(id, { "tests/edge.test.js": "test the edge\n" });
  await w.prove(id, false, "expected 2, got 3");
  await w.pass(id, "executor", { evidence: "expected 2, got 3" });
  expect(await w.working(id, "executor")).toBe(executor);
  expect(w.turn(executor).prompt).toContain("expected 2, got 3");
  expect(readFileSync(join(w.cwd(id), "tests/edge.test.js"), "utf8")).toContain("edge");
});

gitTest("failed validations bring the baton back, and nothing is published", async (w) => {
  const id = await implementing(w);
  const executor = w.holder(id);
  w.commit(id, { "src/a.txt": "broken\n" });
  await w.pass(id, "prover");
  await w.until(() => w.fake.turns.filter((t) => t.sessionId === executor).length === 2);
  expect(w.holder(id)).toBe(executor);
  expect(w.turn(executor).prompt).toContain("a.txt is broken");
  expect(w.t(id)).toMatchObject({ phase: "implement", state: "active", gate: null });
  expect(w.host.prs).toEqual([]);
  expect(w.fake.turns.filter((t) => t.agent.role === "prover")).toHaveLength(1);

  w.commit(id, { "src/a.txt": "fixed\n" });
  await w.pass(id, "prover");
  await w.working(id, "prover");
  expect(w.core.db.all("SELECT ok FROM validation_run ORDER BY id")).toEqual([{ ok: 0 }, { ok: 1 }]);
});

gitTest("each role changes only what it may", async (w) => {
  const id = w.start(w.task("one", ["src/a.txt", "tests/**"]));
  await w.working(id, "prover");
  const pass = (to: string) => w.call(id, "pass_baton", { to_agent: `p-${to}`, ...baton });
  w.commit(id, { "tests/a.test.js": "test\n", "src/a.txt": "sneaky\n" });
  expect((await pass("executor")).text).toMatch(/^NOT_ALLOWED: The Prover changes only tests.*src\/a\.txt/);
  w.commit(id, { "src/a.txt": "one\n" });
  await w.pass(id, "executor");
  await w.working(id, "executor");

  w.put(id, { "src/a.txt": "two\n" });
  expect((await pass("prover")).text).toMatch(/^WRONG_STATE: Commit your work first.*src\/a\.txt/);
  w.commit(id, { "tests/a.test.js": "made easier\n" });
  expect((await pass("prover")).text).toMatch(/^NOT_ALLOWED: These tests belong to the Prover.*tests\/a\.test\.js/);
  w.commit(id, { "tests/a.test.js": "test\n", "src/b.txt": "two\n" });
  expect((await pass("prover")).text).toMatch(/^NOT_ALLOWED: Files outside your reservation.*src\/b\.txt/);
  expect((await w.call(id, "claim_files", { files: ["src/b.txt"] })).text).toContain('"granted":true');
  const delivered = w.t(id).last_commit!;
  sh(w.cwd(id), "checkout", "-q", "--orphan", "other");
  sh(w.cwd(id), "commit", "-qm", "no history");
  expect((await pass("prover")).text).toMatch(/^WRONG_STATE: Go back to the branch/);
  sh(w.cwd(id), "checkout", "-q", w.t(id).branch!);
  const mine = sh(w.cwd(id), "rev-parse", "HEAD");
  sh(w.cwd(id), "reset", "-q", "--hard", `${delivered}~1`);
  expect((await pass("prover")).text).toMatch(/^NOT_ALLOWED: Do not rewrite commits/);
  sh(w.cwd(id), "reset", "-q", "--hard", mine);
  expect((await pass("prover")).isError).toBe(false);
});

gitTest("a proof is for the commit at the top, and does not survive a change", async (w) => {
  const id = await implementing(w);
  const before = sh(w.cwd(id), "rev-parse", "HEAD");
  w.commit(id, { "src/a.txt": "two\n" });
  await w.pass(id, "prover");
  await w.working(id, "prover");
  expect((await w.call(id, "submit_proof", { commit: before, approved: true, evidence: "e" })).text).toMatch(/^INVALID: The branch is at/);
  await w.prove(id, true);
  w.commit(id, { "tests/more.test.js": "more\n" });
  expect((await w.call(id, "pass_baton", { to_agent: "p-guardian", ...baton })).text).toMatch(/^PROOF_REQUIRED/);
  await w.prove(id, true);
  await w.pass(id, "guardian");
  await w.working(id, "guardian");
});

gitTest("what an agent does after handing over does not reach the next one, but is kept", async (w) => {
  const id = await implementing(w);
  const executor = w.holder(id);
  const delivered = w.commit(id, { "src/a.txt": "two\n" });
  expect((await w.call(id, "pass_baton", { to_agent: "p-prover", ...baton })).isError).toBe(false);
  const late = w.commit(id, { "src/a.txt": "late\n" });
  w.put(id, { "src/later.txt": "later\n", "ignored/x": "stays\n" });
  w.fake.endTurn(executor);
  await w.working(id, "prover");
  expect(sh(w.cwd(id), "rev-parse", "HEAD")).toBe(delivered);
  expect(readFileSync(join(w.cwd(id), "src/a.txt"), "utf8")).toBe("two\n");
  expect(existsSync(join(w.cwd(id), "src/later.txt"))).toBe(false);
  expect(existsSync(join(w.cwd(id), "ignored/x"))).toBe(true);
  const kept = sh(w.repo, "for-each-ref", "--format=%(refname)", `refs/bato/${id}`);
  expect(sh(w.repo, "show", `${kept}:src/later.txt`)).toBe("later");
  expect(sh(w.repo, "rev-parse", `${kept}~1`)).toBe(late);
});

gitTest("after two rejections a clean session starts, and after two more someone else decides", async (w) => {
  const id = await implementing(w);
  const first = w.holder(id);
  let n = 0;
  const reject = async () => {
    w.commit(id, { "src/a.txt": `try ${++n}\n` });
    await w.pass(id, "prover");
    await w.working(id, "prover");
    await w.prove(id, false, `failure ${n}`);
    await w.pass(id, "executor");
  };
  await reject();
  expect(await w.working(id, "executor")).toBe(first);
  await reject();
  const second = await w.working(id, "executor");
  expect(second).not.toBe(first);
  const { prompt, cliSessionId } = w.turn(second);
  expect(cliSessionId).toBeNull();
  expect(prompt).toContain("## Contrato");
  expect(prompt).toMatch(/failure 1[\s\S]*failure 2/);
  await reject();
  expect(await w.working(id, "executor")).toBe(second);
  await reject();
  expect(w.s(second).activity).toBe("idle");
  expect(w.core.db.all("SELECT task_id FROM orchestrator_event WHERE kind = 'task_failing'")).toEqual([{ task_id: id }]);
});

gitTest("a problem only the user can solve waits for them, and the step is tried again", async (w) => {
  w.host.fail = "gh is not logged in";
  const id = w.start(w.task("one", ["src/**"]), "direct");
  await w.working(id);
  w.commit(id, { "src/a.txt": "two\n" });
  await w.pass(id, "guardian");
  await w.until(() => w.requests().length);
  expect(w.requests()).toMatchObject([{ kind: "app_step_failed", question: expect.stringContaining("gh is not logged in"), options: '["Tentar de novo"]' }]);
  expect(w.t(id).state).toBe("blocked");
  w.host.fail = undefined;
  answerHuman(w.core, w.requests()[0]!.id, "Tentar de novo");
  w.app.engine.pump();
  const guardian = await w.working(id, "guardian");
  expect(w.turn(guardian).prompt).not.toContain("Tentar de novo");
  expect(w.t(id)).toMatchObject({ state: "awaiting_merge", pr: expect.stringContaining("pr/1") });
});

gitTest("a preparation that fails tells the user, and works after being fixed", async (w) => {
  w.core.db.run("UPDATE project SET prepare_command = 'node missing.mjs' WHERE id = 'p'");
  const id = w.start(w.task("one", ["src/**"]), "direct");
  await w.until(() => w.requests().length);
  expect(w.fake.turns).toHaveLength(0);
  w.core.db.run("UPDATE project SET prepare_command = 'node check.mjs' WHERE id = 'p'");
  answerHuman(w.core, w.requests()[0]!.id, "ok");
  w.app.engine.pump();
  await w.working(id, "executor");
});

gitTest("closing the app in the middle of a step loses nothing", async (w) => {
  const id = await implementing(w);
  w.commit(id, { "src/a.txt": "two\n" });
  const executor = w.holder(id);
  await w.call(id, "pass_baton", { to_agent: "p-prover", ...baton });
  await w.restart(); // the Executor had delivered, but its turn was still running
  await w.working(id, "prover");
  expect(w.s(executor).activity).toBe("finished");
  expect(w.host.prs).toHaveLength(1);
});

gitTest("a cancelled task leaves no folder, and its work is kept", async (w) => {
  const id = await implementing(w);
  w.put(id, { "src/unsaved.txt": "unsaved\n" });
  const folder = w.cwd(id);
  await w.app.engine.cancel("p", id);
  await w.until(() => w.t(id).worktree === null);
  expect(existsSync(folder)).toBe(false);
  const kept = sh(w.repo, "for-each-ref", "--format=%(refname)", `refs/bato/${id}`);
  expect(sh(w.repo, "show", `${kept}:src/unsaved.txt`)).toBe("unsaved");
});

gitTest("an agent cannot redirect the git of the app, nor run code with it", async (w) => {
  const id = await implementing(w);
  const trap = join(w.cwd(id), "ignored", "trap");
  mkdirSync(trap, { recursive: true });
  sh(trap, "init", "-q", "--bare");
  const mark = join(w.dir, "ran");
  writeFileSync(join(trap, "config"), `[core]\n\tfsmonitor = "touch '${mark}'"\n\trepositoryformatversion = 0\n`);
  w.commit(id, { "src/a.txt": "two\n" });
  rmSync(join(w.cwd(id), ".git")); // hidden on Windows, where a hidden file cannot be overwritten
  writeFileSync(join(w.cwd(id), ".git"), `gitdir: ${trap}\n`);
  await w.pass(id, "prover");
  await w.working(id, "prover");
  expect(existsSync(mark)).toBe(false);
  expect(sh(w.origin, "rev-parse", w.t(id).branch!)).toBe(w.t(id).last_commit);
});

test("commands are read without a shell", () => {
  expect(parseCommand(`npm run "my test" -- --x='a b'`)).toEqual(["npm", "run", "my test", "--", "--x=a b"]);
  for (const bad of ["a && b", "a | b", "a > b", "$(a)", "`a`", '"a', " "]) expect(() => parseCommand(bad), bad).toThrow();
});

test.skipIf(process.platform === "win32")("commands of a project write only in its folder, and end at the time limit", async () => {
  const w = await gitWorld();
  const o = { cwd: w.repo, timeoutMs: 20_000, write: [], deny: [join(w.dir, "data")] };
  writeFileSync(join(w.repo, "try.mjs"), `import { writeFileSync, readdirSync } from "node:fs"; import { homedir } from "node:os";
    const t = (f) => { try { f(); return "yes"; } catch (e) { return e.code; } };
    console.log(t(() => writeFileSync("ok.txt", "x")), t(() => writeFileSync(homedir() + "/bato-should-not-exist", "x")), t(() => readdirSync(process.argv[2])));`);
  const r = await runCommand(`node try.mjs ${join(w.dir, "data")}`, o);
  expect(r).toEqual({ ok: true, output: "yes EPERM EPERM" });
  writeFileSync(join(w.repo, "slow.mjs"), "setTimeout(() => {}, 60000)");
  expect(await runCommand("node slow.mjs", { ...o, timeoutMs: 300 })).toMatchObject({ ok: false, output: expect.stringContaining("Passou do limite") });
  await w.close();
});
