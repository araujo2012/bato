import { posix } from "node:path";
import { overlaps } from "../core/paths.ts";
import { git } from "./git.ts";

export interface CodeFile { exports: string[]; imports: string[] }
/** What the code itself says, so that no one has to write it down. TypeScript and JavaScript have symbols; the rest, only paths. */
export interface CodeMap { commit: string; files: Record<string, CodeFile> }

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
const LINES = String.raw`^[[:space:]]*export[[:space:]]|from[[:space:]]*['"]\.|import[[:space:]]*\(?[[:space:]]*['"]\.|require\([[:space:]]*['"]\.`;

function exportsOf(line: string): string[] {
  const named = /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+([\w$]+)/.exec(line);
  if (named) return [named[1]!];
  if (/^\s*export\s+default\b/.test(line)) return ["default"];
  const list = /^\s*export\s+(?:type\s+)?\{([^}]*)\}/.exec(line);
  return list ? list[1]!.split(",").map((n) => n.trim().replace(/^type\s+/, "").split(/\s+as\s+/).at(-1)!.trim()).filter(Boolean) : [];
}

/** `./x.js` in TypeScript means `./x.ts`, so the extension is tried both ways. */
function resolveImport(from: string, target: string, files: ReadonlySet<string>): string | undefined {
  const base = posix.join(posix.dirname(from), target);
  return [base, base.replace(/\.[cm]?jsx?$/, "")].flatMap((b) => EXTENSIONS.map((e) => b + e)).find((f) => files.has(f));
}

/** Reads one commit, without a checkout and without running anything. */
export async function buildCodeMap(repo: string, commit: string): Promise<CodeMap> {
  const paths = (await git(repo, ["ls-tree", "-r", "-z", "--name-only", commit])).split("\0").filter(Boolean);
  const known = new Set(paths);
  const files: Record<string, CodeFile> = Object.fromEntries(paths.map((p) => [p, { exports: [], imports: [] }]));
  if (paths.some((p) => CODE.test(p))) {
    // git grep fails when nothing matches.
    const found = await git(repo, ["grep", "-z", "-I", "-E", "-e", LINES, commit, "--", "*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"]).catch(() => "");
    for (const row of found.split("\n")) {
      const cut = row.indexOf("\0");
      if (cut < 0) continue;
      const path = row.slice(commit.length + 1, cut), line = row.slice(cut + 1);
      const file = files[path];
      if (!file) continue;
      file.exports.push(...exportsOf(line));
      for (const m of line.matchAll(/(?:from|import|require)\s*\(?\s*['"](\.[^'"]*)['"]/g)) {
        const target = resolveImport(path, m[1]!, known);
        if (target && target !== path && !file.imports.includes(target)) file.imports.push(target);
      }
    }
  }
  return { commit, files };
}

const MAX_FILES = 80;
const list = (items: string[], max = 12): string => (items.length > max ? `${items.slice(0, max).join(", ")} e mais ${items.length - max}` : items.join(", "));

/** The part of the map about some areas: what each file offers, who uses it and which tests reach it. */
export function excerpt(map: CodeMap, areas: string[], tests: string[]): string {
  const all = Object.entries(map.files);
  const inArea = all.filter(([p]) => areas.some((a) => overlaps(p, a)));
  if (inArea.length === 0) return `Nenhum arquivo existe ainda em ${areas.join(", ")}.`;
  const usedBy = new Map<string, string[]>();
  for (const [p, f] of all) for (const i of f.imports) usedBy.set(i, [...(usedBy.get(i) ?? []), p]);
  const isTest = (p: string) => tests.some((t) => overlaps(p, t));
  const rows = inArea.slice(0, MAX_FILES).map(([p, f]) => {
    const users = usedBy.get(p) ?? [];
    const parts = [
      f.exports.length ? `exporta ${list(f.exports)}` : "", f.imports.length ? `usa ${list(f.imports)}` : "",
      users.some((u) => !isTest(u)) ? `usado por ${list(users.filter((u) => !isTest(u)))}` : "", users.some(isTest) ? `testes ${list(users.filter(isTest))}` : "",
    ].filter(Boolean);
    return `- ${p}${parts.length ? `: ${parts.join("; ")}` : ""}`;
  });
  return [...rows, ...(inArea.length > MAX_FILES ? [`- e mais ${inArea.length - MAX_FILES} arquivos`] : [])].join("\n");
}
