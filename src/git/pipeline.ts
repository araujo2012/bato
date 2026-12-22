import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { askForMerge, blockGate, finishMerge, type MergeRequest, openGate, rejectDelivery, requireHolder } from "../core/baton.ts";
import { unclaimedFiles } from "../core/claims.ts";
import { CoreError } from "../core/errors.ts";
import { overlaps } from "../core/paths.ts";
import type { TurnAccess } from "../core/ports.ts";
import { getProject, getTask } from "../core/projects.ts";
import type { Core, Project, Session, Task } from "../core/types.ts";
import { mainCommit, setMain } from "../docs/main-state.ts";
import { slug } from "../docs/format.ts";
import type { DocStore } from "../docs/store.ts";
import type { CommandRunner } from "../platform/commands.ts";
import { locate } from "../platform/processes.ts";
import { buildCodeMap, type CodeMap, excerpt } from "./code-map.ts";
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
  readonly #running = new Map<string, { abort: AbortController; done: Promise<void>; gate: string; project: string }>();
  readonly #fetching = new Map<string, Promise<unknown>>();
  readonly #maps = new Map<string, CodeMap>();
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
      if (t.gate === "merge" && [...this.#running.values()].some((r) => r.gate === "merge" && r.project === t.project_id)) continue; // one at a time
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
    this.#running.set(t.id, { abort, done, gate, project: t.project_id });
  }

  readonly #task = (t: Task): Task => getTask(this.#o.core, t.project_id, t.id);

  async #step(t: Task, signal: AbortSignal): Promise<void> {
    if (t.gate === "prepare") await this.#prepare(t, signal);
    else {
      const repo = await this.repo(t);
      await this.#settle(t, repo);
      if (t.gate === "merge") return this.#merge(t, repo, signal);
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
    const main = await this.fetchMain(project, signal);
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
    const { core } = this.#o;
    const failure = await this.validate(t, repo, t.last_commit!, signal);
    if (signal.aborted) return false;
    if (failure) {
      rejectDelivery(core, t.project_id, t.id, `The validations failed, so nothing was handed over. Fix the cause, commit and pass the baton again.\n\n${failure}`);
      return false;
    }
    await this.#publish(t, signal);
    return !signal.aborted;
  }

  async #publish(t: Task, signal: AbortSignal): Promise<string> {
    const { core, store, host } = this.#o;
    const project = getProject(core, t.project_id);
    await git(project.path, ["push", "--quiet", "origin", `${t.last_commit}:refs/heads/${t.branch}`], signal);
    const contract = store.readTaskFile(t.project_id, t.id, "contract.md") ?? "";
    const part = (title: string) => new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m").exec(contract)?.[1]?.trim() ?? "";
    const pr = await host.ensurePr({ project, branch: t.branch!, title: `${t.id}: ${t.title}`, body: `${part("Objetivo")}\n\n**Critérios de aceite**\n${part("Critérios de aceite")}` });
    core.db.run("UPDATE task SET pr = ? WHERE id = ?", pr, t.id);
    return pr;
  }

  /**
   * The merge queue. Joins the latest main, validates the result again, asks the user when the mode requires it,
   * and merges exactly the commit that was validated. If the main moved in the meantime, starts over.
   */
  async #merge(first: Task, repo: TaskRepo, signal: AbortSignal): Promise<void> {
    const { core, host } = this.#o;
    const project = getProject(core, first.project_id);
    const back = (reason: string) => rejectDelivery(core, first.project_id, first.id, reason);
    for (let round = 0; round < 5; round++) {
      const main = await this.fetchMain(project, signal);
      if (!(await repo.isAncestor(main, this.#task(first).last_commit!))) {
        const conflicts = await this.#join(this.#task(first), repo, main);
        if (conflicts) {
          const holder = this.#task(first).holder_session;
          core.db.run("INSERT INTO metric_event (project_id, task_id, session_id, kind, value, at) VALUES (?, ?, ?, 'merge_conflict', ?, ?)", project.id, first.id, holder, JSON.stringify(conflicts), core.now());
          return back(`The branch conflicts with the latest main in: ${conflicts.join(", ")}. The merge is open in your folder: resolve it keeping both behaviours, commit, and use merge_pr again. To give up, run git merge --abort.`);
        }
      }
      const t = this.#task(first);
      if (!core.db.get("SELECT 1 FROM validation_run WHERE task_id = ? AND commit_sha = ? AND ok = 1", t.id, t.last_commit)) {
        const failure = await this.validate(t, repo, t.last_commit!, signal);
        if (signal.aborted) return;
        if (failure) return back(`After joining the latest main, the validations failed. Nothing was merged.\n\n${failure}`);
      }
      const request = JSON.parse(t.merge_request!) as MergeRequest;
      const ask = project.guardian_mode === "human_approval" || (project.guardian_mode === "guardian_escalates" && request.needs_user);
      if (ask && t.accepted_commit !== t.last_commit) return askForMerge(core, t.project_id, t.id, await this.#question(t, repo, request));
      const pr = await this.#publish(t, signal);
      if ((await this.fetchMain(project, signal)) !== main) continue;
      if (signal.aborted) return;
      const merged = await host.merge({ project, pr, commit: t.last_commit!, title: `${t.id}: ${t.title}` });
      finishMerge(core, t.project_id, t.id, t.last_commit!, merged);
      // The content that reached the main is the one validated above.
      await this.fetchMain(project).then((now) => { if (now === merged) setMain(core, project.id, merged, true); }).catch((e: unknown) => this.#o.onError?.(e));
      return;
    }
    throw new Error("A main mudou várias vezes durante o merge.");
  }

  /** Brings the main into the branch. A clean join keeps the approvals; a conflict is left open for the Guardian. */
  async #join(t: Task, repo: TaskRepo, main: string): Promise<string[] | undefined> {
    const { db } = this.#o.core;
    try {
      await repo.run("-c", "user.name=Bato", "-c", "user.email=bato@localhost", "merge", "--quiet", "--no-ff", "--no-edit", "--no-gpg-sign", "-m", `Join the latest main into ${t.id}`, main);
    } catch (e) {
      const conflicts = (await repo.run("diff", "--name-only", "--diff-filter=U", "-z")).split("\0").filter(Boolean);
      if (conflicts.length === 0) throw e;
      return conflicts;
    }
    const head = await repo.head();
    await this.#refreshProtected(t, repo, head);
    db.run(`UPDATE task SET last_commit = ?1, base_commit = ?2, approved_commit = CASE WHEN approved_commit = last_commit THEN ?1 ELSE approved_commit END,
      accepted_commit = CASE WHEN accepted_commit = last_commit THEN ?1 ELSE accepted_commit END WHERE id = ?3`, head, main, t.id);
    return undefined;
  }

  /** The main may have changed a test that is also the Prover's. */
  async #refreshProtected(t: Task, repo: TaskRepo, head: string): Promise<void> {
    const { db } = this.#o.core;
    for (const { path } of db.all<{ path: string }>("SELECT path FROM protected_test WHERE task_id = ?", t.id)) {
      db.run("UPDATE protected_test SET blob = ? WHERE task_id = ? AND path = ?", await repo.blob(head, path), t.id, path);
    }
  }

  async #question(t: Task, repo: TaskRepo, r: MergeRequest): Promise<string> {
    const files = await repo.changed(t.base_commit!, t.last_commit!);
    const instructions = files.filter((f) => /(^|\/)(AGENTS|CLAUDE)(\.local)?\.md$|(^|\/)\.(claude|codex)\//i.test(f));
    return [`Fazer o merge da ${t.id} (${t.title})?`, r.summary, `Risco: ${r.risk}`, `${files.length} ${files.length === 1 ? "arquivo alterado" : "arquivos alterados"}.`,
      ...(instructions.length ? [`Atenção: muda instruções que os agentes seguem (${instructions.join(", ")}).`] : []),
      "Para recusar com um motivo, escreva-o na resposta."].join("\n");
  }

  /** Reads the main from the remote and keeps what depends on it up to date: facts, code map and documents. */
  fetchMain(project: Project, signal?: AbortSignal): Promise<string> {
    // Two fetches at once would dispute the same reference.
    const next = (this.#fetching.get(project.id) ?? Promise.resolve()).then(() => this.#fetchMain(project, signal));
    this.#fetching.set(project.id, next.catch(() => {}));
    return next;
  }
  async #fetchMain(project: Project, signal?: AbortSignal): Promise<string> {
    const { core } = this.#o;
    const ref = `refs/remotes/origin/${project.main_branch}`;
    await git(project.path, ["fetch", "--quiet", "origin", `+refs/heads/${project.main_branch}:${ref}`], signal);
    const now = (await git(project.path, ["rev-parse", ref])).trim();
    const before = mainCommit(core, project.id);
    if (before === now) return now;
    this.#maps.delete(project.id);
    setMain(core, project.id, now, null);
    if (before) await this.#suspect(project, before, now).catch((e: unknown) => this.#o.onError?.(e));
    await this.codeMap(project).catch((e: unknown) => this.#o.onError?.(e));
    return now;
  }

  /** A document about files that changed, or that names a file that is gone, may be wrong now. */
  async #suspect(project: Project, before: string, now: string): Promise<void> {
    const { store } = this.#o;
    const names = async (...filter: string[]) => (await git(project.path, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", ...filter, before, now])).split("\0").filter(Boolean);
    const [changed, gone] = [await names(), await names("--diff-filter=D")];
    for (const d of store.list(project.id)) {
      if (d.status !== "active" || d.type === "playbook") continue;
      const scope = JSON.parse(d.scope) as string[];
      const { body } = store.read(project.id, d.id);
      const why = changed.find((f) => scope.some((s) => overlaps(f, s))) ?? gone.find((f) => body.includes(f));
      if (why) store.update(project.id, d.id, { status: "suspect" }, "app", `${why} mudou em ${now.slice(0, 10)}`);
    }
  }

  /** A folder with the code of the main, for whoever only reads it, such as the Curator. */
  async mainCheckout(project: Project): Promise<string> {
    const main = await this.fetchMain(project);
    const dir = join(this.#o.worktreesDir, project.id, "_main");
    if (!existsSync(dir)) await git(project.path, ["worktree", "add", "--quiet", "--detach", dir, main]);
    else await git(dir, ["checkout", "--quiet", "--force", "--detach", main]);
    return dir;
  }

  /** From memory, from the file of a previous run, or built again. */
  async codeMap(project: Project): Promise<CodeMap | undefined> {
    const commit = mainCommit(this.#o.core, project.id);
    if (!commit) return undefined;
    const file = join(this.#o.store.root, "projects", project.id, "code-map.json");
    let map = this.#maps.get(project.id);
    if (!map && existsSync(file)) try { map = JSON.parse(readFileSync(file, "utf8")) as CodeMap; } catch { /* built again below */ }
    if (map?.commit !== commit) {
      map = await buildCodeMap(project.path, commit);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(map));
    }
    this.#maps.set(project.id, map);
    return map;
  }

  /** The part of the map for some areas, if the map is ready. */
  mapExcerpt(projectId: string, areas: string[]): string | undefined {
    const map = this.#maps.get(projectId);
    return map && excerpt(map, areas, JSON.parse(getProject(this.#o.core, projectId).test_patterns) as string[]);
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
  async beforeHandover(sessionId: string, taskId: string, kind: "pass" | "call" | "return" | "merge"): Promise<void> {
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
    if (agent.role === "guardian" && changed.length) await this.#refreshProtected(task, repo, head);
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
    if (role === "guardian") {
      // Only to join the main. The result is new code, so it needs the validations, and the Prover in the proven route.
      const main = mainCommit(core, task.project_id);
      if (task.phase === "merge" && main && !(await repo.isAncestor(main, task.last_commit!)) && (await repo.isAncestor(main, head))) return void core.db.run("UPDATE task SET base_commit = ? WHERE id = ?", main, task.id);
      throw new CoreError("NOT_ALLOWED", `Your role does not change files here. Undo it with new commits, or pass the baton to the Executor: ${short(changed)}`);
    }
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
