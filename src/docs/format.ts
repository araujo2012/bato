import { parse, stringify } from "yaml";
import { CoreError } from "../core/errors.ts";
import { normalizePattern } from "../core/paths.ts";

export type DocType = "project" | "preferences" | "rule" | "decision" | "module" | "lesson" | "playbook";
export const DOC_TYPES: readonly DocType[] = ["project", "preferences", "rule", "decision", "module", "lesson", "playbook"];

export interface DocHeader {
  id: string;
  layer: "global" | "project";
  type: DocType;
  summary: string;
  scope: string[];
  stack: string[];
  audience: string[] | null;
  status: "active" | "suspect" | "replaced";
  verified_commit: string | null;
  source: string | null;
  overrides: string | null;
}
export interface Doc extends DocHeader { body: string }

export function serialize({ body, ...header }: Doc): string {
  return `---\n${stringify(header)}---\n${body.trim()}\n`;
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

export function deserialize(content: string): Doc {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content);
  if (!match) throw new CoreError("INVALID", "The document has no header");
  let h: Record<string, unknown>;
  try { h = parse(match[1]!) as Record<string, unknown>; } catch { throw new CoreError("INVALID", "The document header is not valid YAML"); }
  if (!h || typeof h !== "object" || !text(h["id"]) || !DOC_TYPES.includes(h["type"] as DocType) || !text(h["summary"])) throw new CoreError("INVALID", "The document header needs id, type and summary");
  return {
    id: String(h["id"]), layer: h["layer"] === "global" ? "global" : "project", type: h["type"] as DocType, summary: oneLine(String(h["summary"])),
    scope: list(h["scope"]).map(normalizePattern), stack: list(h["stack"]).map((s) => s.toLowerCase()), audience: h["audience"] ? list(h["audience"]) : null,
    status: h["status"] === "suspect" || h["status"] === "replaced" ? h["status"] : "active",
    verified_commit: text(h["verified_commit"]), source: text(h["source"]), overrides: text(h["overrides"]), body: match[2]!.trim(),
  };
}

export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

export const slug = (s: string): string =>
  s.normalize("NFD").replace(/[^\w\s-]/g, "").trim().toLowerCase().replace(/[\s_-]+/g, "-").slice(0, 40).replace(/-$/, "") || "doc";

export interface Contract {
  objective: string; why: string; criteria: string[]; limits?: string[]; assumptions?: string[];
}

export function renderContract(task: { id: string; title: string; project: string; dependsOn: string[]; areas: string[] }, c: Contract): string {
  const items = (xs: string[] | undefined) => (xs?.length ? xs.map((x) => `- ${oneLine(x)}`).join("\n") : "- nenhum");
  return `# ${task.id}: ${oneLine(task.title)}
Projeto: ${task.project} | Depende de: ${task.dependsOn.join(", ") || "nada"}

## Objetivo
${c.objective.trim()}
## Por quê
${c.why.trim()}
## Critérios de aceite
${c.criteria.map((x, i) => `- C${i + 1}: ${oneLine(x)}`).join("\n")}
## Limites
${items(c.limits)}
## Áreas previstas
${items(task.areas)}
## Suposições
${items(c.assumptions)}
`;
}
