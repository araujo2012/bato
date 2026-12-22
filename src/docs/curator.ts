import { CoreError } from "../core/errors.ts";
import { notifyHuman } from "../core/sessions.ts";
import type { Core } from "../core/types.ts";
import { readerOf } from "./access.ts";
import type { DocType } from "./format.ts";
import { type Proposal, resolveProposal } from "./proposals.ts";
import type { DocStore } from "./store.ts";

export type CuratorDecision = "create" | "merge" | "replace" | "reject" | "promote" | "suggest_task" | "ask_human";
const author = (agentId: string) => `curator:${agentId}`;

function curator(c: Core, sessionId: string) {
  const r = readerOf(c, sessionId);
  if (r.agent.role !== "curator") throw new CoreError("NOT_ALLOWED", "Only the Curator decides about documents");
  return r;
}

/** What the user wrote, or decided through the Interlocutor, only changes with the user. */
export function byUser(store: DocStore, projectId: string, id: string): boolean {
  const doc = store.read(projectId, id);
  return doc.source === "user" || store.revisions(projectId, id).at(-1)?.author === "user";
}

export function curatorResolve(c: Core, store: DocStore, sessionId: string, a: { proposal_id: number; decision: CuratorDecision; doc_id?: string | undefined; summary?: string | undefined; body?: string | undefined; reason: string }): string {
  const { session, agent } = curator(c, sessionId);
  const projectId = session.project_id;
  const p = c.db.get<Proposal>("SELECT * FROM doc_proposal WHERE id = ? AND project_id = ?", a.proposal_id, projectId);
  if (!p) throw new CoreError("NOT_FOUND", `Proposal ${a.proposal_id} not found`);
  if (p.decision) throw new CoreError("WRONG_STATE", "This proposal was already decided");
  if (!a.reason.trim()) throw new CoreError("INVALID", "Say why, in one sentence");
  const decide = (decision: string, change: Partial<Pick<Proposal, "summary" | "content">> = {}) => c.db.run(
    "UPDATE doc_proposal SET decision = ?, reason = ?, decided_at = ?, summary = ?, content = ? WHERE id = ?",
    decision, a.reason, c.now(), change.summary ?? p.summary, change.content ?? p.content, p.id);
  switch (a.decision) {
    case "merge":
    case "replace": {
      if (!a.doc_id || !a.body?.trim()) throw new CoreError("INVALID", `${a.decision} needs doc_id and the whole new body`);
      if (byUser(store, projectId, a.doc_id)) throw new CoreError("NOT_ALLOWED", `${a.doc_id} is a decision of the user: use ask_human`);
      return resolveProposal(c, store, projectId, p.id, { decision: a.decision, docId: a.doc_id, body: a.body, ...(a.summary ? { summary: a.summary } : {}) }, a.reason, author(agent.id))!;
    }
    case "create":
      return resolveProposal(c, store, projectId, p.id, { decision: "create", ...(a.summary ? { summary: a.summary } : {}), ...(a.body ? { body: a.body } : {}), ...(p.type === "playbook" ? { role: roleOf(c, p) } : {}) }, a.reason, author(agent.id))!;
    case "reject":
      resolveProposal(c, store, projectId, p.id, { decision: "reject" }, a.reason, author(agent.id));
      return "Rejected.";
    case "promote":
      // Without names, paths and rules of this project. The user decides.
      if (!a.summary?.trim() || !a.body?.trim()) throw new CoreError("INVALID", "To promote, write the summary and the body without anything of this project");
      decide("promote_pending", { summary: a.summary, content: a.body });
      return "The user will decide whether it becomes global.";
    case "suggest_task":
      decide("suggest_task");
      notifyHuman(c, { projectId, kind: "curator_suggestion", question: `O Curador sugere uma task em vez de um documento: ${a.body ?? p.summary}. Motivo: ${a.reason}` });
      return "The user was told.";
    case "ask_human":
      decide("ask_human");
      notifyHuman(c, { projectId, kind: "curator_question", question: `O Curador precisa de você sobre "${p.summary}": ${a.body ?? a.reason}` });
      return "The user was asked.";
  }
}

/** A playbook belongs to the role of whoever proposed it. */
const roleOf = (c: Core, p: Proposal): string => c.db.get<{ role: string }>("SELECT role FROM agent WHERE id = ?", p.agent_id)?.role ?? "executor";

const TYPES: readonly DocType[] = ["project", "rule", "decision", "module", "lesson", "playbook"];

export function writeDoc(c: Core, store: DocStore, sessionId: string, a: { action: "create" | "update" | "confirm" | "remove"; id?: string | undefined; type?: DocType | undefined; role?: string | undefined; summary?: string | undefined; body?: string | undefined; scope?: string[] | undefined; reason: string }): string {
  const { session, agent } = curator(c, sessionId);
  const projectId = session.project_id;
  if (!a.reason.trim()) throw new CoreError("INVALID", "Say why, in one sentence");
  if (a.action === "create") {
    if (!a.type || !TYPES.includes(a.type) || !a.summary || !a.body) throw new CoreError("INVALID", "create needs type, summary and body");
    return store.create(projectId, { type: a.type, summary: a.summary, body: a.body, scope: a.scope ?? [], source: "curator", ...(a.role ? { role: a.role } : {}) }, author(agent.id), a.reason);
  }
  if (!a.id) throw new CoreError("INVALID", "Say which document");
  if (a.id.startsWith("G-")) throw new CoreError("NOT_ALLOWED", "Only the user changes the global layer: use promote");
  store.find(projectId, a.id);
  if (a.action === "confirm") {
    store.update(projectId, a.id, { status: "active" }, author(agent.id), a.reason);
    return `${a.id} confirmed.`;
  }
  if (byUser(store, projectId, a.id)) throw new CoreError("NOT_ALLOWED", `${a.id} is a decision of the user: use ask_human on a proposal, or leave it`);
  if (a.action === "remove") {
    store.remove(projectId, a.id, author(agent.id), a.reason);
    return `${a.id} removed.`;
  }
  store.update(projectId, a.id, { status: "active", ...(a.summary ? { summary: a.summary } : {}), ...(a.body ? { body: a.body } : {}), ...(a.scope ? { scope: a.scope } : {}) }, author(agent.id), a.reason);
  return `${a.id} updated.`;
}
