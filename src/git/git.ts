import { execFile } from "node:child_process";
import { join } from "node:path";
import { cliEnv, locate } from "../platform/processes.ts";

export class GitError extends Error {}

/** Folders of a task that git needs. Given explicitly, because the files inside the worktree can be changed by an agent. */
export interface TaskFolders { worktree: string; gitDir: string; commonDir: string }

// Neither hooks nor helpers of the repository run with the permissions of the app.
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "core.quotePath=false", "-c", "core.longpaths=true"];

/** Runs git without a shell. `where` is the folder of the repository, or the folders of a task. */
export function git(where: string | TaskFolders, args: string[], signal?: AbortSignal): Promise<string> {
  const file = locate("git");
  if (!file) return Promise.reject(new GitError("O Git não foi encontrado neste computador"));
  const folders: Record<string, string> = typeof where === "string" ? {} : { GIT_DIR: where.gitDir, GIT_COMMON_DIR: where.commonDir, GIT_WORK_TREE: where.worktree };
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  return new Promise((resolve, reject) => {
    execFile(file, [...SAFE, ...args], {
      cwd: typeof where === "string" ? where : where.worktree, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 300_000,
      env: cliEnv({ ...folders, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" }, base), ...(signal ? { signal } : {}),
    }, (error, stdout, stderr) => {
      if (error) reject(new GitError(`git ${args[0]}: ${(stderr || stdout || error.message).trim().slice(-2000)}`));
      else resolve(stdout);
    });
  });
}

const list = (out: string): string[] => out.split("\0").filter(Boolean);

/** What the app needs to know and do in the worktree of a task. */
export class TaskRepo {
  readonly folders: TaskFolders;
  constructor(folders: TaskFolders) {
    this.folders = folders;
  }
  run = (...args: string[]): Promise<string> => git(this.folders, args);
  line = async (...args: string[]): Promise<string> => (await this.run(...args)).trim();

  head = (): Promise<string> => this.line("rev-parse", "HEAD");
  branch = (): Promise<string> => this.line("symbolic-ref", "--short", "HEAD").catch(() => "");
  /** Files that are not in a commit yet. */
  async pending(): Promise<string[]> {
    return list(await this.run("status", "--porcelain", "-z", "--untracked-files=all", "--no-renames")).map((l) => l.slice(3));
  }
  /** Files that differ between two commits. A rename counts as both names. */
  async changed(from: string, to: string): Promise<string[]> {
    return list(await this.run("diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", from, to));
  }
  isAncestor = (a: string, b: string): Promise<boolean> => this.run("merge-base", "--is-ancestor", a, b).then(() => true, () => false);
  /** Identifies the content of a file in a commit. Empty when it does not exist there. */
  blob = (commit: string, path: string): Promise<string> => this.line("rev-parse", "--verify", "--quiet", `${commit}:${path}`).catch(() => "");
  /** Back to the last commit. Files ignored by git, such as installed packages, stay. */
  async restore(commit = "HEAD"): Promise<void> {
    await this.run("reset", "--hard", "-q", commit);
    await this.run("clean", "-fdq");
  }
}

/** The part of the repository's own folder that a commit in a worktree writes to. It leaves out hooks and configuration. */
export const commitFolders = (f: TaskFolders): string[] =>
  [join(f.commonDir, "objects"), join(f.commonDir, "refs", "heads", "task"), join(f.commonDir, "logs", "refs", "heads", "task"), f.gitDir];
