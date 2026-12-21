import { execFile } from "node:child_process";
import type { Project } from "../core/types.ts";
import { cliEnv, locate } from "../platform/processes.ts";

export interface PullRequest { project: Project; branch: string; title: string; body: string }

/** Where the pull requests live. */
export interface Host {
  /** Opens the pull request of a branch, or finds the one that is open. Returns its address. */
  ensurePr(pr: PullRequest): Promise<string>;
}

/** `owner/name`, from any of the forms of a GitHub address. */
export function repositoryOf(remote: string): string | undefined {
  return /github\.com[/:]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(remote.trim())?.[1];
}

/** GitHub through the official `gh`, with the login the user already has. The app never sees the token. */
export class GitHub implements Host {
  async #gh(project: Project, args: string[]): Promise<string> {
    const file = locate("gh");
    if (!file) throw new Error("O programa gh, do GitHub, não foi encontrado. Instale-o e entre com gh auth login.");
    const repo = repositoryOf(project.remote ?? "");
    if (!repo) throw new Error(`O remoto do projeto não é do GitHub: ${project.remote}`);
    return new Promise((resolve, reject) => {
      execFile(file, [...args, "--repo", repo], { env: cliEnv({ GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }), timeout: 120_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`gh ${args.slice(0, 2).join(" ")}: ${(stderr || error.message).trim().slice(-1500)}`));
        else resolve(stdout.trim());
      });
    });
  }

  async ensurePr({ project, branch, title, body }: PullRequest): Promise<string> {
    const open = JSON.parse(await this.#gh(project, ["pr", "list", "--head", branch, "--state", "open", "--json", "url"])) as { url: string }[];
    if (open[0]) return open[0].url;
    return this.#gh(project, ["pr", "create", "--head", branch, "--base", project.main_branch, "--title", title, "--body", body]);
  }
}
