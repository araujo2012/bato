import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface LiveEntry { at: number; kind: "text" | "tool" | "result" | "error"; text: string }

const short = (v: unknown, max = 2000): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? "";
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/** Turns the messages of the CLI into lines a person can follow. */
export function toEntries(m: Record<string, any>, at: number): LiveEntry[] {
  const content = m["message"]?.content;
  const blocks = Array.isArray(content) ? (content as Record<string, any>[]) : [];
  if (m["type"] === "assistant") {
    return blocks.flatMap((b): LiveEntry[] => {
      if (b["type"] === "text" && String(b["text"]).trim()) return [{ at, kind: m["error"] ? "error" : "text", text: short(b["text"], 8000) }];
      if (b["type"] === "tool_use") return [{ at, kind: "tool", text: `${b["name"]} ${short(b["input"]?.command ?? b["input"]?.file_path ?? b["input"], 600)}` }];
      return [];
    });
  }
  if (m["type"] === "user") {
    return blocks.filter((b) => b["type"] === "tool_result").map((b) => ({
      at, kind: b["is_error"] ? "error" : "result", text: short(Array.isArray(b["content"]) ? b["content"].map((x: { text?: string }) => x.text ?? "").join("\n") : b["content"]),
    }));
  }
  return [];
}

/** What each session did, kept in a file per session so that it survives a restart. */
export class LiveLog {
  readonly #dir: string;
  readonly #now: () => number;
  constructor(dir: string, now: () => number = Date.now) {
    this.#dir = dir;
    this.#now = now;
    mkdirSync(dir, { recursive: true });
  }
  add(sessionId: string, message: Record<string, unknown>): void {
    const lines = toEntries(message, this.#now()).map((e) => `${JSON.stringify(e)}\n`).join("");
    if (lines) appendFileSync(join(this.#dir, `${sessionId}.jsonl`), lines, { mode: 0o600 });
  }
  read(sessionId: string, last = 300): LiveEntry[] {
    const file = join(this.#dir, `${sessionId}.jsonl`);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-last).flatMap((l) => { try { return [JSON.parse(l) as LiveEntry]; } catch { return []; } });
  }
}
