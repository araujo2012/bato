import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const windows = process.platform === "win32";

/** Apps opened from the Finder do not get the terminal's PATH, so the usual places are searched too. */
export function locate(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const home = homedir();
  const usual = windows
    ? [join(home, ".local", "bin"), join(env["APPDATA"] ?? home, "npm"), join(env["ProgramFiles"] ?? "C:\\Program Files", "Git", "cmd"), join(env["ProgramFiles"] ?? "C:\\Program Files", "GitHub CLI")]
    : [join(home, ".local/bin"), join(home, ".local/opt/node/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const names = windows ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const dir of [...(env["PATH"] ?? "").split(delimiter).filter(Boolean), ...usual]) {
    for (const n of names) {
      const file = join(dir, n);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch { /* not here */ }
    }
  }
  return undefined;
}

/** API keys would make a CLI charge by use instead of using the subscription. Session variables belong to another run. */
export function cliEnv(extra: Record<string, string>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !/^(ANTHROPIC|OPENAI|CLAUDE|CODEX)/i.test(k)));
  return { ...env, ...extra };
}

/** Starts a program in a group of its own, so that the commands it runs can be ended with it. */
export function launch(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): ChildProcessWithoutNullStreams {
  return spawn(file, args, { ...options, stdio: "pipe", detached: !windows, windowsHide: true });
}

/** Ends the program and everything it started. */
export async function endTree(child: ChildProcessWithoutNullStreams, graceMs = 3000): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (windows) {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return gone;
  }
  const signal = (s: NodeJS.Signals) => { try { process.kill(-child.pid!, s); } catch { /* already gone */ } };
  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), graceMs);
  await gone;
  clearTimeout(timer);
  signal("SIGKILL"); // whatever the program left behind
}
