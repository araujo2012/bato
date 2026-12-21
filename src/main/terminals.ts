import { chmodSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type IPty, spawn } from "node-pty";

/** The package ships this helper without the permission to run, and its install script is not executed. */
function fixHelper(): void {
  if (process.platform !== "darwin") return;
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json")).replace("app.asar", "app.asar.unpacked");
  const helper = join(root, "prebuilds", `darwin-${process.arch}`, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

export class Terminals {
  readonly #open = new Map<string, IPty>();
  #next = 1;

  open(command: { file: string; args: string[]; env: NodeJS.ProcessEnv }, onData: (id: string, data: string) => void, onExit: (id: string) => void): string {
    fixHelper();
    const id = String(this.#next++);
    const pty = spawn(command.file, command.args, { name: "xterm-256color", cols: 80, rows: 24, cwd: homedir(), env: command.env as Record<string, string> });
    this.#open.set(id, pty);
    pty.onData((d) => onData(id, d));
    pty.onExit(() => { this.#open.delete(id); onExit(id); });
    return id;
  }
  write(id: string, data: string): void { this.#open.get(id)?.write(data); }
  resize(id: string, cols: number, rows: number): void { if (cols > 1 && rows > 1) this.#open.get(id)?.resize(cols, rows); }
  close(id: string): void { this.#open.get(id)?.kill(); }
  closeAll(): void { for (const p of this.#open.values()) p.kill(); }
}
