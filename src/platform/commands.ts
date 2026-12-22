import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cliEnv, endTree, locate } from "./processes.ts";

/** Splits a command written by the user into program and arguments. Refuses what only a shell understands, instead of guessing. */
export function parseCommand(text: string): string[] {
  const out: string[] = [];
  let word = "", inWord = false, quote = "";
  for (const ch of text.trim()) {
    if (quote) { if (ch === quote) quote = ""; else word += ch; }
    else if (ch === '"' || ch === "'") { quote = ch; inWord = true; }
    else if (/\s/.test(ch)) { if (inWord) out.push(word); word = ""; inWord = false; }
    else if ("|&;<>`$(){}".includes(ch)) throw new Error(`Use um comando por linha, sem "${ch}": ${text}`);
    else { word += ch; inWord = true; }
  }
  if (quote) throw new Error(`Faltou fechar as aspas: ${text}`);
  if (inWord) out.push(word);
  if (out.length === 0) throw new Error("O comando está vazio");
  return out;
}

export interface CommandResult { ok: boolean; output: string }
export interface CommandOptions { cwd: string; timeoutMs: number; write: string[]; deny: string[]; env?: Record<string, string>; sandbox?: boolean; signal?: AbortSignal }
/** Runs one command of the project and collects what it prints. */
export type CommandRunner = (command: string, options: CommandOptions) => Promise<CommandResult>;

export const PACKAGE_DOMAINS = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "static.crates.io", "index.crates.io", "proxy.golang.org", "sum.golang.org"];
const MAX = 200_000;
/** Credentials that neither the code of a project nor an agent has a reason to read. */
export const SECRET_FOLDERS = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh", "~/.netrc", "~/.npmrc", "~/.docker/config.json", "~/.kube"];

/** cmd.exe is the only way to run the .cmd files of Windows, such as npm. */
function forWindows(file: string, args: string[]): { file: string; args: string[]; verbatim: boolean } {
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args, verbatim: false };
  const quoted = [file, ...args].map((a) => `"${a.replaceAll('"', '""').replaceAll("%", "%%")}"`).join(" ");
  return { file: process.env["ComSpec"] ?? "cmd.exe", args: ["/d", "/s", "/c", `"${quoted}"`], verbatim: true };
}

/**
 * The commands run code that agents wrote, so they get the same limits as the agents: on macOS and Linux
 * they only write in the worktree and only reach the package registries. Windows has no such sandbox here.
 */
export const runCommand: CommandRunner = async (command, o) => {
  const [name, ...args] = parseCommand(command) as [string, ...string[]];
  const program = locate(name);
  if (!program) return { ok: false, output: `Programa não encontrado: ${name}` };
  let run = { file: program, args, verbatim: false };
  let temp: string | undefined;
  let env: Record<string, string> = { ...o.env, CI: "1", PATH: [dirname(program), process.env["PATH"] ?? ""].join(process.platform === "win32" ? ";" : ":") };
  if (process.platform === "win32") run = forWindows(program, args);
  else if (o.sandbox !== false) {
    temp = mkdtempSync(join(tmpdir(), "bato-run-"));
    const settings = join(temp, "settings.json");
    writeFileSync(settings, JSON.stringify({
      network: { allowedDomains: PACKAGE_DOMAINS, deniedDomains: [], allowLocalBinding: true },
      filesystem: { denyRead: [...SECRET_FOLDERS, ...o.deny], allowRead: [], allowWrite: [o.cwd, tmpdir(), "/tmp", "/private/tmp", ...o.write], denyWrite: [settings] },
    }));
    const unpacked = (p: string) => p.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
    const cli = unpacked(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime").replace(/index\.js$/, "cli.js"));
    // Next to this module: src/platform in development, dist/main in the app.
    const entry = unpacked(join(dirname(fileURLToPath(import.meta.url)), "srt.mjs"));
    run = { file: process.execPath, args: [entry, cli, "--settings", settings, "--", program, ...args], verbatim: false };
    env = { ...env, ELECTRON_RUN_AS_NODE: "1" };
  }
  try {
    return await new Promise<CommandResult>((resolve) => {
      const child = spawn(run.file, run.args, { cwd: o.cwd, env: cliEnv(env), detached: process.platform !== "win32", windowsHide: true, windowsVerbatimArguments: run.verbatim });
      let output = "", ended = "";
      const add = (d: Buffer) => { output = (output + d.toString()).slice(-MAX); };
      child.stdout.on("data", add);
      child.stderr.on("data", add);
      child.stdin.end();
      const stop = (why: string) => { ended ||= why; void endTree(child); };
      const timer = setTimeout(() => stop(`Passou do limite de ${Math.round(o.timeoutMs / 60_000)} min`), o.timeoutMs);
      const abort = () => stop("Interrompido");
      o.signal?.addEventListener("abort", abort);
      if (o.signal?.aborted) abort();
      const done = (ok: boolean, extra = "") => { clearTimeout(timer); o.signal?.removeEventListener("abort", abort); resolve({ ok: ok && !ended, output: [output.trim(), extra, ended].filter(Boolean).join("\n") }); };
      child.once("error", (e) => done(false, e.message));
      child.once("close", (code) => done(code === 0));
    });
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
};
