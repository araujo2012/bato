import { CoreError } from "../core/errors.ts";
import { normalizePattern, overlaps } from "../core/paths.ts";
import type { Core } from "../core/types.ts";
import { readerOf } from "./access.ts";
import type { DocType } from "./format.ts";
import { type DocStore, GLOBAL } from "./store.ts";

export interface Proposal {
  id: number; project_id: string; task_id: string | null; agent_id: string; type: DocType; summary: string; content: string;
  evidence: string; scope: string; from_user: number; decision: string | null; reason: string | null; at: number; tries: number; told: number;
}

const PROPOSABLE: readonly DocType[] = ["project", "rule", "decision", "module", "lesson", "playbook"];

/** Goes to the queue. The agent goes on without waiting, and does not need the baton. */
export function proposeDoc(c: Core, sessionId: string, p: { type: DocType; summary: string; content: string; evidence: string; scope: string[]; fromUser?: boolean }): number {
  const { session, agent } = readerOf(c, sessionId);
  if (!PROPOSABLE.includes(p.type)) throw new CoreError("INVALID", `Cannot propose a ${p.type}`);
  if (![p.summary, p.content, p.evidence].every((x) => x.trim())) throw new CoreError("INVALID", "A proposal needs a summary, content and evidence");
  if (p.fromUser && agent.role !== "interlocutor") throw new CoreError("NOT_ALLOWED", "Only the Interlocutor speaks for the user");
  return c.db.get<{ id: number }>(
    `INSERT INTO doc_proposal (project_id, task_id, agent_id, type, summary, content, evidence, scope, from_user, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    session.project_id, session.task_id, agent.id, p.type, p.summary, p.content, p.evidence, JSON.stringify(p.scope.map(normalizePattern)), p.fromUser ? 1 : 0, c.now())!.id;
}

export function pendingProposals(c: Core, projectId: string, areas?: string[]): Proposal[] {
  return c.db.all<Proposal>("SELECT * FROM doc_proposal WHERE project_id = ? AND decision IS NULL ORDER BY id", projectId)
    .filter((p) => {
      const scope = JSON.parse(p.scope) as string[];
      return !areas || scope.length === 0 || scope.some((s) => areas.some((a) => overlaps(s, a)));
    });
}

/** What the user may decide: everything pending, and what the Curator wants to make global. */
export const userProposals = (c: Core, projectId: string): Proposal[] =>
  c.db.all<Proposal>("SELECT * FROM doc_proposal WHERE project_id = ? AND (decision IS NULL OR decision = 'promote_pending') ORDER BY id", projectId);

export type Decision =
  | { decision: "create"; summary?: string; body?: string; role?: string }
  | { decision: "merge" | "replace"; docId: string; body: string; summary?: string }
  | { decision: "reject" }
  | { decision: "promote"; summary: string; body: string; stack?: string[]; role?: string };

/** In this phase the user decides. `promote` writes to the global layer, which only the user can approve. */
export function resolveProposal(c: Core, store: DocStore, projectId: string, proposalId: number, d: Decision, reason: string, author: string): string | undefined {
  return c.db.tx(() => {
    const p = c.db.get<Proposal>("SELECT * FROM doc_proposal WHERE id = ? AND project_id = ?", proposalId, projectId);
    if (!p) throw new CoreError("NOT_FOUND", `Proposal ${proposalId} not found`);
    if (p.decision && !(p.decision === "promote_pending" && author === "user")) throw new CoreError("WRONG_STATE", "This proposal was already decided");
    if (!reason.trim()) throw new CoreError("INVALID", "Say why");
    if (d.decision === "promote" && author !== "user") throw new CoreError("NOT_ALLOWED", "Only the user changes the global layer");
    if (d.decision === "reject" && p.from_user && author !== "user") throw new CoreError("NOT_ALLOWED", "A decision of the user cannot be refused");
    c.db.run("UPDATE doc_proposal SET decision = ?, reason = ?, decided_at = ? WHERE id = ?", d.decision, reason, c.now(), p.id);
    const role = "role" in d ? d.role : undefined;
    const scope = JSON.parse(p.scope) as string[];
    const source = p.from_user ? "user" : p.task_id ?? p.agent_id;
    switch (d.decision) {
      case "reject": return undefined;
      case "create": return store.create(projectId, { type: p.type, summary: d.summary ?? p.summary, body: d.body ?? p.content, scope, source, ...(role ? { role } : {}) }, author, reason);
      case "promote": return store.create(GLOBAL, { type: p.type, summary: d.summary, body: d.body, stack: d.stack ?? [], ...(role ? { role } : {}) }, author, reason);
      default:
        store.update(projectId, d.docId, { body: d.body, ...(d.summary ? { summary: d.summary } : {}), status: "active" }, author, reason);
        return d.docId;
    }
  });
}
