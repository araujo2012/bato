import { requireHolder } from "../core/baton.ts";
import { CoreError } from "../core/errors.ts";
import { overlaps } from "../core/paths.ts";
import { getProject, getSession, getTask } from "../core/projects.ts";
import { agentOf } from "../core/sessions.ts";
import type { Agent, Core, Session, Task } from "../core/types.ts";
import type { Doc } from "./format.ts";
import { accessOf, type Access, type DocKind } from "./matrix.ts";
import { type DocStore, GLOBAL, type IndexedDoc } from "./store.ts";

export interface Reader { session: Session; agent: Agent; task: Task | undefined }

export function readerOf(c: Core, sessionId: string): Reader {
  const session = getSession(c, sessionId);
  return { session, agent: agentOf(c, session), task: session.task_id ? getTask(c, session.project_id, session.task_id) : undefined };
}

/** What the matrix gives this agent. `audience` can only take away. */
export function accessTo(agent: Agent, d: IndexedDoc): Access {
  const kind: DocKind = d.type === "playbook" ? (d.id.replace(/^(G-)?P-/, "") === agent.role ? "playbook" : "other_playbook") : d.type;
  if (d.audience && !(JSON.parse(d.audience) as string[]).includes(agent.role)) return "none";
  return accessOf(agent.role, kind, agent.reads);
}

/** The areas a task covers now: what it reserved, or what it expects to change. */
export function areasOf(c: Core, task: Task): string[] {
  const claimed = c.db.all<{ pattern: string }>("SELECT pattern FROM file_claim WHERE task_id = ? AND status = 'granted'", task.id).map((k) => k.pattern);
  return [...new Set([...claimed, ...(JSON.parse(task.areas) as string[])])];
}

const inScope = (scope: string[], areas: string[] | undefined): boolean =>
  !areas || scope.length === 0 || scope.some((s) => areas.some((a) => overlaps(s, a)));

/** Documents of both layers that this agent may know about. Never those of another project. */
export function visible(c: Core, store: DocStore, r: Reader, areas = r.task && areasOf(c, r.task)): { doc: IndexedDoc; access: Access }[] {
  const own = store.list(r.session.project_id);
  const overridden = new Set(own.filter((d) => d.status === "active").map((d) => d.overrides));
  const stack = JSON.parse(getProject(c, r.session.project_id).stack) as string[];
  const global = store.list(GLOBAL).filter((d) => {
    const needs = JSON.parse(d.stack) as string[];
    return !overridden.has(d.id) && (needs.length === 0 || needs.some((n) => stack.includes(n)));
  });
  return [...global, ...own]
    .filter((d) => d.type === "project" || d.type === "preferences" || d.type === "playbook" || inScope(JSON.parse(d.scope) as string[], areas))
    .map((doc) => ({ doc, access: accessTo(r.agent, doc) }))
    .filter((v) => v.access !== "none");
}

const words = (s: string): string[] => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);

/** Looks in every allowed document of the project, also outside the task's areas. */
export function searchDocs(c: Core, store: DocStore, sessionId: string, query: string): { id: string; summary: string; status: string }[] {
  const wanted = words(query);
  if (wanted.length === 0) throw new CoreError("INVALID", "Say what you are looking for");
  const r = readerOf(c, sessionId);
  return visible(c, store, { ...r, task: undefined }, undefined)
    .map(({ doc }) => {
      const title = new Set(words(`${doc.id} ${doc.summary} ${doc.scope}`)), body = new Set(words(store.read(doc.project_id, doc.id).body));
      return { doc, score: wanted.reduce((n, w) => n + (title.has(w) ? 3 : body.has(w) ? 1 : 0), 0) };
    })
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 10)
    .map(({ doc }) => ({ id: doc.id, summary: doc.summary, status: doc.status }));
}

export function readDoc(c: Core, store: DocStore, sessionId: string, id: string): Doc {
  const r = readerOf(c, sessionId);
  const doc = store.find(id.startsWith("G-") ? GLOBAL : r.session.project_id, id);
  if (accessTo(r.agent, doc) === "none") throw new CoreError("NO_ACCESS", `Your role does not read ${id}. If you need something from it, ask who has it`);
  logAccess(c, store, sessionId, doc, "opened");
  return store.read(doc.project_id, id);
}

export function logAccess(c: Core, store: DocStore, sessionId: string, doc: IndexedDoc, mode: "required" | "opened"): void {
  c.db.run("INSERT INTO doc_access (session_id, project_id, doc_id, revision, mode, at) VALUES (?, ?, ?, ?, ?, ?)", sessionId, doc.project_id, doc.id, doc.revision, mode, c.now());
  if (mode === "opened") store.markUsed(doc.project_id, doc.id);
}

/** The task as this role may see it. The Prover never gets the Executor's journal, so its judgement stays independent. */
export function viewTask(c: Core, store: DocStore, sessionId: string, taskId?: string) {
  const r = readerOf(c, sessionId);
  const id = taskId ?? r.task?.id;
  if (!id) throw new CoreError("INVALID", "Say which task");
  const task = getTask(c, r.session.project_id, id);
  const may = (kind: DocKind) => accessOf(r.agent.role, kind, r.agent.reads) !== "none";
  return {
    id: task.id, title: task.title, state: task.state, route: task.route, phase: task.phase, areas: areasOf(c, task),
    ...(task.worktree ? { branch: task.branch, base_commit: task.base_commit, last_commit: task.last_commit } : {}),
    ...(may("contract") ? { contract: store.readTaskFile(task.project_id, id, "contract.md") } : {}),
    ...(may("journal") ? { journal: store.readTaskFile(task.project_id, id, "journal.md") } : {}),
    ...(may("evidence") ? { proofs: c.db.all("SELECT commit_sha, approved, evidence, at FROM proof WHERE task_id = ? ORDER BY id", id) } : {}),
  };
}

export function updateJournal(c: Core, store: DocStore, sessionId: string, taskId: string, content: string): void {
  const { agent, task } = requireHolder(c, sessionId, taskId);
  if (agent.role !== "executor") throw new CoreError("NOT_ALLOWED", "Only the Executor writes the journal");
  store.writeJournal(task.project_id, taskId, content);
}
