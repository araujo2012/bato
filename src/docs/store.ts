import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { CoreError } from "../core/errors.ts";
import { normalizePattern } from "../core/paths.ts";
import { getProject, getTask } from "../core/projects.ts";
import type { Core } from "../core/types.ts";
import { type Contract, deserialize, type Doc, type DocType, oneLine, renderContract, serialize, slug } from "./format.ts";

export interface IndexedDoc {
  layer: "global" | "project"; project_id: string; id: string; type: DocType; path: string; summary: string; scope: string;
  stack: string; audience: string | null; status: "active" | "suspect" | "replaced"; verified_commit: string | null;
  overrides: string | null; revision: number; uses: number;
}
export interface DocInput {
  type: DocType; summary: string; body: string; scope?: string[]; stack?: string[]; audience?: string[] | null;
  role?: string; source?: string; overrides?: string | null; verifiedCommit?: string | null;
}

const PREFIX: Partial<Record<DocType, string>> = { rule: "R", decision: "D", module: "M", lesson: "L" };
const FOLDER: Partial<Record<DocType, string>> = { rule: "rules", decision: "decisions", module: "modules", lesson: "lessons", playbook: "playbooks" };
const GLOBAL_TYPES: readonly DocType[] = ["preferences", "rule", "lesson", "playbook"];
/** Global documents use the empty project id, so they never mix with those of a project. */
export const GLOBAL = "";

/** The files are the source of the content. The database keeps the index, which can be rebuilt, and the revisions. */
export class DocStore {
  readonly #core: Core;
  readonly root: string;

  constructor(core: Core, root: string) {
    this.#core = core;
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true });
  }

  list(projectId: string): IndexedDoc[] {
    return this.#core.db.all<IndexedDoc>("SELECT * FROM doc_index WHERE project_id = ? AND status <> 'replaced' ORDER BY id", projectId);
  }

  find(projectId: string, id: string): IndexedDoc {
    const row = this.#core.db.get<IndexedDoc>("SELECT * FROM doc_index WHERE project_id = ? AND id = ?", projectId, id);
    if (!row) throw new CoreError("NOT_FOUND", `Document ${id} not found`);
    return row;
  }

  read(projectId: string, id: string): Doc {
    return deserialize(readFileSync(this.#absolute(this.find(projectId, id).path), "utf8"));
  }

  create(projectId: string, input: DocInput, author: string, reason: string): string {
    return this.#core.db.tx(() => {
      const layer = projectId === GLOBAL ? "global" : "project";
      if (layer === "project") getProject(this.#core, projectId);
      if (layer === "global" ? !GLOBAL_TYPES.includes(input.type) : input.type === "preferences") throw new CoreError("INVALID", `A ${input.type} does not belong to the ${layer} layer`);
      const id = this.#newId(projectId, input);
      if (this.#core.db.get("SELECT 1 FROM doc_index WHERE project_id = ? AND id = ?", projectId, id)) throw new CoreError("WRONG_STATE", `${id} already exists: update it`);
      const folder = FOLDER[input.type];
      const name = input.type === "playbook" ? `${input.role}.md` : folder ? `${id}-${slug(input.summary)}.md` : `${input.type}.md`;
      const path = join(this.#folder(projectId), folder ?? "", name);
      this.#save(projectId, path, {
        id, layer, type: input.type, summary: oneLine(input.summary), scope: (input.scope ?? []).map(normalizePattern),
        stack: (input.stack ?? []).map((s) => s.toLowerCase()), audience: input.audience ?? null, status: "active", verified_commit: input.verifiedCommit ?? this.#mainCommit(projectId),
        source: input.source ?? null, overrides: input.overrides ?? null, body: input.body,
      }, author, reason);
      return id;
    });
  }

  update(projectId: string, id: string, change: Partial<Omit<Doc, "id" | "layer" | "type">>, author: string, reason: string): void {
    this.#core.db.tx(() => {
      const { path } = this.find(projectId, id);
      const doc = { ...this.read(projectId, id), ...(change.status === "active" ? { verified_commit: this.#mainCommit(projectId) } : {}), ...change };
      this.#save(projectId, path, { ...doc, summary: oneLine(doc.summary), scope: doc.scope.map(normalizePattern) }, author, reason);
    });
  }

  remove(projectId: string, id: string, author: string, reason: string): void {
    this.#core.db.tx(() => {
      const row = this.find(projectId, id);
      this.#revision(projectId, row, author, reason);
      this.#core.db.run("DELETE FROM doc_index WHERE project_id = ? AND id = ?", projectId, id);
      rmSync(this.#absolute(row.path), { force: true });
    });
  }

  revisions(projectId: string, id: string) {
    return this.#core.db.all<{ id: number; revision: number; path: string; content: string | null; author: string; reason: string; at: number }>(
      "SELECT * FROM doc_revision WHERE project_id = ? AND doc_id = ? ORDER BY id DESC", projectId, id);
  }

  /** Puts back the content before the last change. The undo is itself a revision. */
  undo(projectId: string, id: string, author: string): void {
    this.#core.db.tx(() => {
      const last = this.revisions(projectId, id)[0];
      if (!last) throw new CoreError("NOT_FOUND", `${id} has no history`);
      if (last.content === null) return this.remove(projectId, id, author, "Undo");
      this.#save(projectId, last.path, deserialize(last.content), author, "Undo");
    });
  }

  markUsed(projectId: string, id: string): void {
    this.#core.db.run("UPDATE doc_index SET uses = uses + 1 WHERE project_id = ? AND id = ?", projectId, id);
  }

  /** Rebuilds the index of a layer from its files. Returns the files that could not be read. */
  reindex(projectId: string): string[] {
    const folder = this.#absolute(this.#folder(projectId));
    const bad: string[] = [];
    this.#core.db.tx(() => {
      const before = new Map(this.#core.db.all<IndexedDoc>("SELECT * FROM doc_index WHERE project_id = ?", projectId).map((d) => [d.id, d]));
      this.#core.db.run("DELETE FROM doc_index WHERE project_id = ?", projectId);
      if (!existsSync(folder)) return;
      for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const path = relative(this.root, join(entry.parentPath, entry.name));
        try {
          const doc = deserialize(readFileSync(this.#absolute(path), "utf8"));
          const old = before.get(doc.id);
          this.#index(projectId, path, doc, old?.revision ?? 1, old?.uses ?? 0);
        } catch { bad.push(path); }
      }
    });
    return bad;
  }

  // Working memory of a task: not indexed, written directly by its owner.

  writeContract(projectId: string, taskId: string, contract: Contract, byUser = false): void {
    const task = getTask(this.#core, projectId, taskId);
    if (task.state !== "draft" && !byUser) throw new CoreError("WRONG_STATE", "A confirmed contract only changes with the user");
    if (!contract.objective.trim() || contract.criteria.length === 0) throw new CoreError("INVALID", "A contract needs an objective and at least one criterion");
    const dependsOn = this.#core.db.all<{ depends_on: string }>("SELECT depends_on FROM task_dependency WHERE task_id = ?", taskId).map((d) => d.depends_on);
    this.#core.db.run("UPDATE task SET contract = ? WHERE id = ?", JSON.stringify(contract), taskId);
    this.#writeFile(this.#taskFile(projectId, taskId, "contract.md"),
      renderContract({ id: taskId, title: task.title, project: getProject(this.#core, projectId).name, dependsOn, areas: JSON.parse(task.areas) as string[] }, contract));
  }

  writeJournal(projectId: string, taskId: string, content: string): void {
    if (content.length > 6000) throw new CoreError("INVALID", "The journal must fit in about one page (6000 characters). Rewrite it, do not append");
    this.#writeFile(this.#taskFile(projectId, taskId, "journal.md"), `${content.trim()}\n`);
  }

  readTaskFile(projectId: string, taskId: string, name: "contract.md" | "journal.md"): string | undefined {
    const file = this.#absolute(this.#taskFile(projectId, taskId, name));
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }

  #taskFile(projectId: string, taskId: string, name: string): string {
    getTask(this.#core, projectId, taskId); // also keeps the id from being used as a path
    return join("projects", projectId, "tasks", taskId, name);
  }

  readonly #mainCommit = (projectId: string): string | null =>
    this.#core.db.get<{ commit_sha: string }>("SELECT commit_sha FROM main_state WHERE project_id = ?", projectId)?.commit_sha ?? null;

  #folder(projectId: string): string {
    return projectId === GLOBAL ? "global" : join("projects", projectId, "docs");
  }

  #absolute(path: string): string {
    const full = resolve(this.root, path);
    if (!full.startsWith(this.root + sep)) throw new CoreError("INVALID", "Path outside the data folder");
    return full;
  }

  #newId(projectId: string, input: DocInput): string {
    const g = projectId === GLOBAL ? "G-" : "";
    if (input.type === "playbook") {
      if (!input.role || !/^[a-z][a-z0-9_-]*$/.test(input.role)) throw new CoreError("INVALID", "A playbook belongs to a role");
      return `${g}P-${input.role}`;
    }
    const prefix = PREFIX[input.type];
    if (!prefix) return `${g}${input.type}`;
    // Also looks at removed documents, so that an id is never used for something else.
    const used = this.#core.db.all<{ id: string }>("SELECT id FROM doc_index WHERE project_id = ?1 UNION SELECT doc_id FROM doc_revision WHERE project_id = ?1", projectId);
    const max = Math.max(0, ...used.filter((u) => u.id.startsWith(`${g}${prefix}-`)).map((u) => Number(u.id.split("-").at(-1)) || 0));
    return `${g}${prefix}-${String(max + 1).padStart(3, "0")}`;
  }

  #save(projectId: string, path: string, doc: Doc, author: string, reason: string): void {
    if (!doc.summary) throw new CoreError("INVALID", "A document needs a one-line summary");
    const row = this.#core.db.get<IndexedDoc>("SELECT * FROM doc_index WHERE project_id = ? AND id = ?", projectId, doc.id);
    const revision = this.#revision(projectId, row ?? { id: doc.id, path }, author, reason);
    this.#index(projectId, path, doc, revision, row?.uses ?? 0);
    this.#writeFile(path, serialize(doc)); // last: if it fails, the transaction undoes the rest
  }

  /** Records what the document was before the change, and returns the number of the new revision. */
  #revision(projectId: string, doc: { id: string; path: string }, author: string, reason: string): number {
    const file = this.#absolute(doc.path);
    const revision = (this.#core.db.get<{ n: number | null }>("SELECT MAX(revision) AS n FROM doc_revision WHERE project_id = ? AND doc_id = ?", projectId, doc.id)?.n ?? 0) + 1;
    this.#core.db.run("INSERT INTO doc_revision (project_id, doc_id, revision, path, content, author, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      projectId, doc.id, revision, doc.path, existsSync(file) ? readFileSync(file, "utf8") : null, author, reason, this.#core.now());
    return revision;
  }

  #index(projectId: string, path: string, d: Doc, revision: number, uses: number): void {
    this.#core.db.run(
      `INSERT OR REPLACE INTO doc_index (layer, project_id, id, type, path, summary, scope, stack, audience, status, verified_commit, overrides, revision, uses)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      projectId === GLOBAL ? "global" : "project", projectId, d.id, d.type, path, d.summary, JSON.stringify(d.scope), JSON.stringify(d.stack),
      d.audience ? JSON.stringify(d.audience) : null, d.status, d.verified_commit, d.overrides, revision, uses);
  }

  #writeFile(path: string, content: string): void {
    const file = this.#absolute(path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, content);
    renameSync(`${file}.tmp`, file); // never leaves half a document
  }
}
