import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { blockGate, openGate, rejectDelivery, requireHolder } from "../core/baton.ts";
import { unclaimedFiles } from "../core/claims.ts";
import { CoreError } from "../core/errors.ts";
import { overlaps } from "../core/paths.ts";
import type { TurnAccess } from "../core/ports.ts";
import { getProject, getTask } from "../core/projects.ts";
import type { Core, Project, Session, Task } from "../core/types.ts";
import { slug } from "../docs/format.ts";
import type { DocStore } from "../docs/store.ts";
import type { CommandRunner } from "../platform/commands.ts";
import { locate } from "../platform/processes.ts";
import { commitFolders, git, type TaskFolders, TaskRepo } from "./git.ts";
import type { Host } from "./host.ts";

export interface PipelineOptions {
  core: Core;
  store: DocStore;
  worktreesDir: string;
  /** Packages downloaded by the commands, shared by all tasks. */
  cacheDir: string;
  /** Folders no agent and no command may read. */
  deny: string[];
  host: Host;
  run: CommandRunner;
  /** Something finished: turns may start now. */
  onChange: () => void;
  onError?: (e: unknown) => void;
}

const short = (files: string[]): string => (files.length > 12 ? `${files.slice(0, 12).join(", ")} and ${files.length - 12} more` : files.join(", "));
const tail = (s: string, max = 6000): string => (s.length > max ? `…${s.slice(-max)}` : s);
const PARALLEL_VALIDATIONS = 2;

/**
 * The steps of the app between two agents: worktree, checks, validations and pull request.
 * They use no model. A task waits in its `gate` until its step is done, and each step can be repeated after a restart.
 */
export class Pipeline {
  readonly #o: PipelineOptions;
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void>; gate: string }>();
  #closed = false;

  constructor(options: PipelineOptions) {
    this.#o = options;
    for (const d of [options.worktreesDir, options.cacheDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  /** Starts every step that is waiting and whose previous turn is over. */
  run(): void {
    if (this.#closed) return;
    const { db } = this.#o.core;
    for (const [id, r] of this.#running) if (!db.get("SELECT 1 FROM task WHERE id = ? AND state NOT IN ('done','cancelled')", id) && r.gate !== "clean") r.abort.abort();
    const free = "NOT EXISTS (SELECT 1 FROM session s WHERE s.task_id = t.id AND s.turn_active = 1 AND s.launched = 1)";
    for (const t of db.all<Task>(`SELECT * FROM task t WHERE t.gate IS NOT NULL AND t.state IN ('active','awaiting_merge') AND ${free} ORDER BY t.seq`)) {
      if (t.gate === "deliver" && [...this.#running.values()].filter((r) => r.gate === "deliver").length >= PARALLEL_VALIDATIONS) continue;
      this.#start(t, t.gate!, (signal) => this.#step(t, signal));
    }
    for (const t of db.all<Task>(`SELECT * FROM task t WHERE t.state IN ('done','cancelled') AND t.worktree IS NOT NULL AND ${free}`)) this.#start(t, "clean", () => this.#clean(t));
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const r of this.#running.values()) r.abort.abort();
    await Promise.all([...this.#running.values()].map((r) => r.done));
  }

  #start(t: Task, gate: string, work: (signal: AbortSignal) => Promise<void>): void {
    if (this.#running.has(t.id)) return;
    const abort = new AbortController();
    const done = work(abort.signal).catch((e: unknown) => {
      if (abort.signal.aborted) return;
      if (gate === "clean") return this.#o.onError?.(e);
      blockGate(this.#o.core, t.project_id, t.id, e instanceof Error ? e.message : String(e));
    }).catch((e: unknown) => this.#o.onError?.(e)).finally(() => {
      this.#running.delete(t.id);
      if (!this.#closed && (gate !== "clean" || !this.#task(t).worktree)) this.#o.onChange();
    });
    this.#running.set(t.id, { abort, done, gate });
  }

  readonly #task = (t: Task): Task => getTask(this.#o.core, t.project_id, t.id);

  async #step(t: Task, signal: AbortSignal): Promise<void> {
    if (t.gate === "prepare") await this.#prepare(t, signal);
    else {
      const repo = await this.repo(t);
      await this.#settle(t, repo);
      if (t.gate === "deliver" && !(await this.#deliver(t, repo, signal))) return;
    }
    if (!signal.aborted) openGate(this.#o.core, t.project_id, t.id);
  }

  /** The folders come from the project and from the database, never from files that an agent can write. */
  async repo(t: Task): Promise<TaskRepo> {
    if (!t.worktree || !t.git_dir) throw new CoreError("WRONG_STATE", `${t.id} has no worktree`);
    const commonDir = (await git(getProject(this.#o.core, t.project_id).path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    return new TaskRepo({ worktree: t.worktree, gitDir: t.git_dir, commonDir: resolve(commonDir) });
  }

  async #prepare(t: Task, signal: AbortSignal): Promise<void> {
    const { core } = this.#o;
    const project = getProject(core, t.project_id);
    if (!project.remote) throw new Error("O projeto não tem um repositório remoto chamado origin. Configure um no GitHub e tente de novo.");
    const main = `refs/remotes/origin/${project.main_branch}`;
    await git(project.path, ["fetch", "--quiet", "origin", `+refs/heads/${project.main_branch}:${main}`], signal);
    const branch = t.branch ?? `task/${t.id}-${slug(t.title).slice(0, 40).replace(/-+$/, "")}`;
    const dir = t.worktree ?? join(this.#o.worktreesDir, project.id, t.id);
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dirname(dir), { recursive: true });
      await git(project.path, ["worktree", "prune"]);
      const exists = await git(project.path, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
      await git(project.path, ["worktree", "add", "--quiet", ...(exists ? [dir, branch] : ["--no-track", "-b", branch, dir, main])]);
    }
    if (!t.git_dir) {
      const gitDir = resolve((await git(dir, ["rev-parse", "--absolute-git-dir"])).trim());
      const base = (await git(project.path, ["merge-base", main, `refs/heads/${branch}`])).trim();
      const head = (await git(project.path, ["rev-parse", `refs/heads/${branch}`])).trim();
      core.db.run("UPDATE task SET branch = ?, worktree = ?, git_dir = ?, base_commit = ?, last_commit = ? WHERE id = ?", branch, dir, gitDir, base, head, t.id);
    }
    if (project.prepare_command) {
      const r = await this.#command(project, await this.repo(this.#task(t)), project.prepare_command, signal);
      if (!r.ok && !signal.aborted) throw new Error(`O comando de preparação falhou (${project.prepare_command}):\n${tail(r.output, 2000)}`);
    }
  }

  #command(project: Project, repo: TaskRepo, command: string, signal: AbortSignal) {
    return this.#o.run(command, {
      cwd: repo.folders.worktree, timeoutMs: project.command_timeout_ms, write: [this.#o.cacheDir], deny: this.#denied(project, repo.folders.worktree),
      env: this.#cacheEnv(), sandbox: project.sandbox_commands === 1, signal,
    });
  }
  readonly #cacheEnv = () => ({ npm_config_cache: join(this.#o.cacheDir, "npm"), PIP_CACHE_DIR: join(this.#o.cacheDir, "pip") });

  /** What an agent did after handing over is put aside, not lost: the next one starts from what was delivered. */
  async #settle(t: Task, repo: TaskRepo): Promise<void> {
    rmSync(join(repo.folders.gitDir, "index.lock"), { force: true }); // left by a git that was ended
    const clean = async () => (await repo.head().catch(() => "")) === t.last_commit && (await repo.branch()) === t.branch && (await repo.pending()).length === 0;
    if (await clean()) return;
    await this.#keepAside(t, repo);
    await repo.run("symbolic-ref", "HEAD", `refs/heads/${t.branch}`);
    await repo.restore(t.last_commit!);
  }
  async #keepAside(t: Task, repo: TaskRepo): Promise<void> {
    const head = await repo.head();
    await repo.run("add", "-A");
    const tree = await repo.line("write-tree");
    const commit = await repo.line("-c", "user.name=Bato", "-c", "user.email=bato@localhost", "commit-tree", tree, "-p", head, "-m", `Kept aside from ${t.id}`);
    await repo.run("update-ref", `refs/bato/${t.id}/${commit.slice(0, 12)}`, commit);
  }

  async #deliver(t: Task, repo: TaskRepo, signal: AbortSignal): Promise<boolean> {
    const { core, store, host } = this.#o;
    const project = getProject(core, t.project_id);
    const failure = await this.validate(t, repo, t.last_commit!, signal);
    if (signal.aborted) return false;
    if (failure) {
      rejectDelivery(core, t.project_id, t.id, `The validations failed, so nothing was handed over. Fix the cause, commit and pass the baton again.\n\n${failure}`);
      return false;
    }
    await git(project.path, ["push", "--quiet", "origin", `${t.last_commit}:refs/heads/${t.branch}`], signal);
    const contract = store.readTaskFile(t.project_id, t.id, "contract.md") ?? "";
    const part = (title: string) => new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m").exec(contract)?.[1]?.trim() ?? "";
    const pr = await host.ensurePr({ project, branch: t.branch!, title: `${t.id}: ${t.title}`, body: `${part("Objetivo")}\n\n**Critérios de aceite**\n${part("Critérios de aceite")}` });
    core.db.run("UPDATE task SET pr = ? WHERE id = ?", pr, t.id);
    return !signal.aborted;
  }

  /** Runs the commands of the project on a commit. Returns what failed. */
  async validate(t: Task, repo: TaskRepo, commit: string, signal: AbortSignal): Promise<string | undefined> {
    const { core } = this.#o;
    const project = getProject(core, t.project_id);
    let failure: string | undefined;
    const log: string[] = [];
    for (const command of JSON.parse(project.validation_commands) as string[]) {
      const r = await this.#command(project, repo, command, signal);
      if (signal.aborted) return "interrupted";
      log.push(`$ ${command}\n${r.output}`);
      if (!r.ok) { failure = `$ ${command}\n${tail(r.output)}`; break; }
    }
    core.db.run("INSERT INTO validation_run (task_id, commit_sha, ok, output, at) VALUES (?, ?, ?, ?, ?)", t.id, commit, failure ? 0 : 1, tail(log.join("\n\n"), 50_000) || "Nenhum comando configurado", core.now());
    await repo.restore(); // reports and other files that the commands left
    return failure;
  }

  async #clean(t: Task): Promise<void> {
    const { core } = this.#o;
    if (existsSync(t.worktree!)) {
      const repo = await this.repo(t);
      if ((await repo.pending()).length) await this.#keepAside(t, repo);
      await git(getProject(core, t.project_id).path, ["worktree", "remove", "--force", t.worktree!]);
    }
    core.db.run("UPDATE task SET worktree = NULL WHERE id = ?", t.id);
  }

  // Checks inside the turn of the agent, so a refusal reaches it while it can still act.

  /** Refuses the handover when something is not committed or when the role changed what it may not. */
  async beforeHandover(sessionId: string, taskId: string, kind: "pass" | "call" | "return"): Promise<void> {
    const { core } = this.#o;
    const { agent, task } = requireHolder(core, sessionId, taskId);
    if (agent.role === "orchestrator" || !task.worktree) return;
    const repo = await this.repo(task);
    const head = await this.#committed(task, repo);
    const changed = await repo.changed(task.last_commit!, head);
    await this.#mayChange(agent.role, task, repo, head, changed);
    if (kind === "pass" && task.phase === "verify") {
      const proof = core.db.get<{ commit_sha: string }>("SELECT commit_sha FROM proof WHERE task_id = ? AND session_id = ? AND used = 0 ORDER BY id DESC LIMIT 1", taskId, sessionId);
      if (proof && proof.commit_sha !== head) throw new CoreError("PROOF_REQUIRED", `Your proof is for ${proof.commit_sha}, but the branch is at ${head}. Verify it and submit a new proof`);
    }
    const blobs = agent.role === "prover" ? await Promise.all(changed.map(async (f) => [f, await repo.blob(head, f)] as const)) : [];
    core.db.tx(() => {
      requireHolder(core, sessionId, taskId);
      for (const [path, blob] of blobs) core.db.run("INSERT INTO protected_test (task_id, path, blob) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET blob = excluded.blob", taskId, path, blob);
      core.db.run("UPDATE task SET last_commit = ? WHERE id = ?", head, taskId);
    });
  }

  async #committed(task: Task, repo: TaskRepo): Promise<string> {
    const pending = await repo.pending();
    if (pending.length) throw new CoreError("WRONG_STATE", `Commit your work first, and remove what does not belong to the task. Not committed: ${short(pending)}`);
    if ((await repo.branch()) !== task.branch) throw new CoreError("WRONG_STATE", `Go back to the branch ${task.branch}`);
    const head = await repo.head();
    if (!(await repo.isAncestor(task.last_commit!, head))) throw new CoreError("NOT_ALLOWED", `Do not rewrite commits that were already delivered: ${task.last_commit} must stay in the history`);
    return head;
  }

  async #mayChange(role: string, task: Task, repo: TaskRepo, head: string, changed: string[]): Promise<void> {
    const { core } = this.#o;
    if (changed.length === 0) return;
    if (role === "guardian") throw new CoreError("NOT_ALLOWED", `Your role does not change files here. Undo it with new commits: ${short(changed)}`);
    if (role === "prover") {
      const tests = JSON.parse(getProject(core, task.project_id).test_patterns) as string[];
      const others = changed.filter((f) => !tests.some((p) => overlaps(f, p)));
      if (others.length) throw new CoreError("NOT_ALLOWED", `The Prover changes only tests. Undo it: ${short(others)}`);
    } else {
      const touched: string[] = [];
      for (const p of core.db.all<{ path: string; blob: string }>("SELECT path, blob FROM protected_test WHERE task_id = ?", task.id)) if ((await repo.blob(head, p.path)) !== p.blob) touched.push(p.path);
      if (touched.length) throw new CoreError("NOT_ALLOWED", `These tests belong to the Prover. Restore them, and call the Prover if one is wrong: ${short(touched)}`);
    }
    const unclaimed = unclaimedFiles(core, task, changed);
    if (unclaimed.length) throw new CoreError("NOT_ALLOWED", `Files outside your reservation. Use claim_files or undo them: ${short(unclaimed)}`);
  }

  /** The full id of the commit being proven. It has to be the current one, with nothing left out. */
  async commitToProve(sessionId: string, taskId: string, commit: string): Promise<string> {
    const { task } = requireHolder(this.#o.core, sessionId, taskId);
    if (!task.worktree) return commit;
    const repo = await this.repo(task);
    const head = await this.#committed(task, repo);
    if (commit.length < 7 || !head.startsWith(commit.toLowerCase())) throw new CoreError("INVALID", `The branch is at ${head}. A proof is for that commit`);
    return head;
  }

  async diff(t: Task): Promise<string> {
    if (!t.worktree || !t.base_commit) return "";
    const repo = await this.repo(t);
    return tail(await repo.run("diff", "--no-ext-diff", "--no-textconv", t.base_commit, t.last_commit!), 400_000);
  }

  /** What the programs of an agent may reach during its turn. */
  access(s: Session): TurnAccess {
    const { core } = this.#o;
    const project = getProject(core, s.project_id);
    const t = s.task_id ? getTask(core, s.project_id, s.task_id) : undefined;
    const deny = this.#denied(project, t?.worktree ?? undefined);
    if (!t?.worktree || !t.git_dir) return { deny, write: [], env: {} };
    const folders: TaskFolders = { worktree: t.worktree, gitDir: t.git_dir, commonDir: dirname(dirname(t.git_dir)) };
    return { deny, write: [...commitFolders(folders), this.#o.cacheDir], env: { ...this.#cacheEnv(), GIT_TERMINAL_PROMPT: "0", ...this.#identity(project) } };
  }

  /** Without a name and an e-mail, git refuses to commit. */
  #identity(project: Project): Record<string, string> {
    try {
      if (execFileSync(locate("git")!, ["config", "user.email"], { cwd: project.path, encoding: "utf8", windowsHide: true }).trim()) return {};
    } catch { /* not set */ }
    return { GIT_AUTHOR_NAME: "Bato", GIT_AUTHOR_EMAIL: "bato@localhost", GIT_COMMITTER_NAME: "Bato", GIT_COMMITTER_EMAIL: "bato@localhost" };
  }

  #denied(project: Project, worktree: string | undefined): string[] {
    const { db } = this.#o.core;
    const own = [project.path, ...(worktree ? [worktree] : [])];
    const others = [
      ...db.all<{ path: string }>("SELECT path FROM project WHERE id <> ?", project.id).map((p) => p.path),
      ...db.all<{ path: string }>("SELECT worktree AS path FROM task WHERE worktree IS NOT NULL").map((t) => t.path),
    ].filter((p) => !own.some((o) => o === p || o.startsWith(p + sep)));
    return [...this.#o.deny, ...others];
  }
}
