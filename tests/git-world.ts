import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "vitest";
import { FakeRuntime } from "../src/adapters/fake.ts";
import { BatoApp } from "../src/app.ts";
import { addAccount, addAgent, addProject, confirmTask, createTask, getSession, getTask } from "../src/core/projects.ts";
import { startTask } from "../src/core/scheduling.ts";
import type { Route, Task } from "../src/core/types.ts";
import type { Host, PullRequest } from "../src/git/host.ts";
import { runTool } from "../src/mcp/tools.ts";
import { baton } from "./helpers.ts";

export const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Pull requests kept in memory, over a real repository in a local folder. */
export class FakeHost implements Host {
  readonly prs: PullRequest[] = [];
  fail: string | undefined;
  /** Runs right before a merge, to change the world at the worst moment. */
  beforePr: (() => void) | undefined;
  readonly merged: string[] = [];
  async ensurePr(pr: PullRequest): Promise<string> {
    if (this.fail) throw new Error(this.fail);
    const before = this.beforePr;
    this.beforePr = undefined;
    before?.();
    if (!this.prs.some((p) => p.branch === pr.branch)) this.prs.push(pr);
    return `https://example.test/pr/${this.prs.findIndex((p) => p.branch === pr.branch) + 1}`;
  }
  /** A squash merge in the remote itself, as GitHub does. */
  async merge({ project, pr, commit, title }: Parameters<Host["merge"]>[0]): Promise<string> {
    const { branch } = this.prs[Number(pr.split("/").at(-1)) - 1]!;
    const origin = project.remote!;
    if (sh(origin, "rev-parse", branch) !== commit) throw new Error("The branch moved");
    const main = sh(origin, "rev-parse", "main");
    const tree = sh(origin, "merge-tree", "--write-tree", main, commit);
    const merged = sh(origin, "commit-tree", tree, "-p", main, "-m", title);
    sh(origin, "update-ref", "refs/heads/main", merged, main);
    this.merged.push(title);
    return merged;
  }
}

/** Starting git takes several times longer on Windows. */
const SLOW = process.platform === "win32" ? 4 : 1;

const CHECK = `import { existsSync, readFileSync } from "node:fs";
if (existsSync("src/a.txt") && readFileSync("src/a.txt", "utf8").includes("broken")) { console.log("a.txt is broken"); process.exit(1); }
console.log("all good");
`;
export const ROLES = ["executor", "prover", "guardian", "orchestrator"];

/** A real repository with a remote, the whole app, and agents that the test moves by hand. */
export async function gitWorld(o: { roles?: string[]; files?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bato-git-"));
  const repo = join(dir, "repo"), origin = join(dir, "origin.git");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "core.autocrlf", "false");
  const put = (cwd: string, files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(cwd, f)), { recursive: true }); writeFileSync(join(cwd, f), text); } };
  put(repo, { "check.mjs": CHECK, "src/a.txt": "one\n", "src/b.txt": "one\n", ".gitignore": "ignored/\n", ...o.files });
  sh(repo, "add", "-A");
  sh(repo, "commit", "-qm", "start");
  sh(repo, "remote", "add", "origin", origin);
  sh(repo, "push", "-q", "-u", "origin", "main");

  const host = new FakeHost();
  const errors: unknown[] = [];
  let fake: FakeRuntime, app: BatoApp;
  const open = async () => {
    fake = new FakeRuntime();
    app = new BatoApp({
      dataDir: join(dir, "data"), promptsDir: join(import.meta.dirname, "../prompts"), runtimes: { fake }, graceMs: 200, onError: (e) => errors.push(e),
      git: { worktreesDir: join(dir, "worktrees"), cacheDir: join(dir, "cache"), host },
    });
    await app.start(60_000);
  };
  await open();
  addProject(app!.core, { id: "p", name: "p", path: repo });
  app!.core.db.run("UPDATE project SET remote = ?, validation_commands = ? WHERE id = 'p'", origin, JSON.stringify(["node check.mjs"]));
  addAccount(app!.core, { id: "acc", name: "acc", cli: "fake", dir: join(dir, "acc"), maxSessions: 20 });
  for (const role of o.roles ?? ROLES) addAgent(app!.core, { id: `p-${role}`, name: role, role, accountId: "acc", projects: ["p"] });

  const w = {
    dir, repo, origin, host, errors,
    get app() { return app; },
    get fake() { return fake; },
    get core() { return app.core; },
    t: (id: string): Task => getTask(app.core, "p", id),
    s: (id: string) => getSession(app.core, id),
    holder: (id: string) => w.t(id).holder_session!,
    until: async (what: () => unknown, ms = 8000 * SLOW) => {
      const end = Date.now() + ms;
      while (!what()) {
        if (Date.now() > end) throw new Error(`Timed out. ${JSON.stringify({ errors: errors.map(String), tasks: app.core.db.all("SELECT id, state, phase, gate FROM task"), requests: app.core.db.all("SELECT question FROM human_request") })}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    /** Waits until the holder of the task is working, and returns its session. */
    working: async (id: string, role?: string) => {
      await w.until(() => { const h = w.t(id).holder_session; return w.t(id).holder_kind === "session" && h && fake.isLive(h) && (!role || w.turn(h).agent.role === role); });
      return w.holder(id);
    },
    turn: (session: string) => fake.turns.filter((t) => t.sessionId === session).at(-1)!,
    cwd: (id: string) => w.t(id).worktree!,
    commit: (id: string, files: Record<string, string>, message = "work") => {
      put(w.cwd(id), files);
      sh(w.cwd(id), "add", "-A");
      sh(w.cwd(id), "commit", "-qm", message);
      return sh(w.cwd(id), "rev-parse", "HEAD");
    },
    put: (id: string, files: Record<string, string>) => put(w.cwd(id), files),
    call: (id: string, name: string, args: object = {}) => runTool({ core: app.core, engine: app.engine, store: app.store, pipeline: app.pipeline }, w.holder(id), name, { task_id: id, ...args }),
    /** Hands over and ends the turn, as an agent does. */
    pass: async (id: string, to: string, more: object = {}) => {
      const from = w.holder(id);
      const r = await w.call(id, "pass_baton", { to_agent: `p-${to}`, ...baton, ...more });
      if (r.isError) throw new Error(r.text);
      if (fake.isLive(from)) fake.endTurn(from);
    },
    prove: async (id: string, approved: boolean, evidence = "seen") => {
      const r = await w.call(id, "submit_proof", { commit: sh(w.cwd(id), "rev-parse", "HEAD"), approved, evidence });
      if (r.isError) throw new Error(r.text);
    },
    task: (title: string, areas: string[]) => {
      const id = createTask(app.core, { projectId: "p", title, areas });
      app.store.writeContract("p", id, { objective: `objective of ${title}`, why: "w", criteria: ["it works"] });
      confirmTask(app.core, "p", id);
      return id;
    },
    start: (id: string, route: Route = "proven") => {
      startTask(app.core, { userIn: "p" }, { taskId: id, route, reason: "r", ...(route === "direct" ? { coveredBy: "existing_tests" as const } : {}), agents: { executor: "p-executor", guardian: "p-guardian", ...(route === "proven" ? { prover: "p-prover" } : {}) } });
      app.engine.pump();
      return id;
    },
    requests: () => app.core.db.all<{ id: number; kind: string; question: string; options: string }>("SELECT * FROM human_request WHERE answered_at IS NULL ORDER BY id"),
    restart: async () => { await app.close(); await open(); },
    close: async () => { await app.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); },
  };
  return w;
}
/** A test with a world of its own, so that the tests of a file run at the same time. */
export const gitTest = (name: string, run: (w: GitWorld) => Promise<void>, options: Parameters<typeof gitWorld>[0] = {}): void =>
  test.concurrent(name, { timeout: 40_000 * SLOW }, async ({ expect }) => {
    const w = await gitWorld(options);
    try {
      await run(w);
      expect(w.errors).toEqual([]);
    } finally {
      await w.close();
    }
  });
export type GitWorld = Awaited<ReturnType<typeof gitWorld>>;
