import { graph } from "./coordinator.ts";
import type { Engine } from "./core/engine.ts";
import { CoreError } from "./core/errors.ts";
import { normalizePattern } from "./core/paths.ts";
import { confirmTask, createTask, getProject, getTask } from "./core/projects.ts";
import { enqueue } from "./core/sessions.ts";
import type { Agent, Core, Task } from "./core/types.ts";
import { readerOf } from "./docs/access.ts";
import type { Contract } from "./docs/format.ts";
import type { DocStore } from "./docs/store.ts";

export interface Conversation { id: number; project_id: string; session_id: string | null; started_at: number; closed_at: number | null }
export interface ChatMessage { id: number; conversation_id: number; author: "user" | "agent"; text: string; sent: number; at: number }

export const currentConversation = (c: Core, projectId: string): Conversation | undefined =>
  c.db.get<Conversation>("SELECT * FROM conversation WHERE project_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1", projectId);

export function messages(c: Core, conversationId: number): ChatMessage[] {
  return c.db.all<ChatMessage>("SELECT * FROM chat_message WHERE conversation_id = ? ORDER BY id", conversationId);
}

/** The drafts of a conversation, and what became of them. */
export const planOf = (c: Core, conversationId: number): Task[] =>
  c.db.all<Task>("SELECT * FROM task WHERE conversation_id = ? AND state <> 'cancelled' ORDER BY seq", conversationId);

/**
 * The user writes to the Interlocutor of a project. One conversation continues in the same session,
 * so the agent remembers it; what the user did meanwhile, such as confirming the plan, goes with the next message.
 */
export function say(c: Core, engine: Engine, projectId: string, text: string, cwd?: string): number {
  if (!text.trim()) throw new CoreError("INVALID", "Escreva a mensagem");
  const agent = c.db.get<Agent>("SELECT a.* FROM agent a JOIN project_agent p ON p.agent_id = a.id WHERE p.project_id = ? AND a.role = 'interlocutor' ORDER BY a.id LIMIT 1", getProject(c, projectId).id);
  if (!agent) throw new CoreError("NOT_FOUND", "Este projeto não tem um Interlocutor. Crie os agentes padrão do projeto");
  const { conversation, pending } = c.db.tx(() => {
    let conv = currentConversation(c, projectId);
    if (!conv) conv = c.db.get<Conversation>("INSERT INTO conversation (project_id, started_at) VALUES (?, ?) RETURNING *", projectId, c.now())!;
    c.db.run("INSERT INTO chat_message (conversation_id, author, text, at) VALUES (?, 'user', ?, ?)", conv.id, text.trim(), c.now());
    const unsent = c.db.all<{ text: string }>("SELECT text FROM chat_message WHERE conversation_id = ? AND author = 'user' AND sent = 0 ORDER BY id", conv.id).map((m) => m.text);
    c.db.run("UPDATE chat_message SET sent = 1 WHERE conversation_id = ? AND author = 'user'", conv.id);
    return { conversation: conv, pending: unsent.join("\n\n") };
  });
  const said = `### O usuário disse\n${pending}`;
  if (conversation.session_id) {
    enqueue(c, conversation.session_id, said);
    engine.pump();
  } else {
    const session = engine.openSession(projectId, agent.id, `${said}\n\n${graph(c, getProject(c, projectId))}\n\nResponda ao usuário com reply_user e termine o turno.`, cwd);
    c.db.run("UPDATE conversation SET session_id = ? WHERE id = ?", session, conversation.id);
  }
  return conversation.id;
}

/** The next message starts from nothing. Drafts stay, and can still be confirmed or cancelled. */
export function newConversation(c: Core, projectId: string): void {
  c.db.run("UPDATE conversation SET closed_at = ? WHERE project_id = ? AND closed_at IS NULL", c.now(), projectId);
}

function interlocutor(c: Core, sessionId: string): { conversation: Conversation; projectId: string } {
  const r = readerOf(c, sessionId);
  if (r.agent.role !== "interlocutor") throw new CoreError("NOT_ALLOWED", "Only the Interlocutor talks to the user and creates tasks");
  const conversation = c.db.get<Conversation>("SELECT * FROM conversation WHERE session_id = ?", sessionId);
  if (!conversation) throw new CoreError("WRONG_STATE", "This session is not a conversation with the user");
  return { conversation, projectId: r.session.project_id };
}

export function replyUser(c: Core, sessionId: string, text: string): void {
  const { conversation } = interlocutor(c, sessionId);
  if (!text.trim()) throw new CoreError("INVALID", "Write the message");
  c.db.run("INSERT INTO chat_message (conversation_id, author, text, sent, at) VALUES (?, 'agent', ?, 1, ?)", conversation.id, text.trim(), c.now());
}

export interface DraftInput { key: string; title: string; areas: string[]; depends_on?: string[] | undefined; priority?: number | undefined; contract: Contract }

/** Creates the drafts of a plan at once. `depends_on` names keys of this same call, or tasks that already exist. */
export function createTasks(c: Core, store: DocStore, sessionId: string, drafts: DraftInput[]): Record<string, string> {
  const { conversation, projectId } = interlocutor(c, sessionId);
  return c.db.tx(() => {
    const ids: Record<string, string> = {};
    for (const d of drafts) {
      if (!d.key.trim() || ids[d.key]) throw new CoreError("INVALID", `Each task needs its own key: ${d.key}`);
      const dependsOn = (d.depends_on ?? []).map((k) => {
        const id = ids[k] ?? (/^T-\d+$/.test(k) ? k : undefined);
        if (!id) throw new CoreError("INVALID", `${d.key} depends on ${k}, which is not an earlier key nor a task`);
        return id;
      });
      const id = createTask(c, { projectId, title: d.title, areas: d.areas, dependsOn, ...(d.priority !== undefined ? { priority: d.priority } : {}) });
      store.writeContract(projectId, id, d.contract);
      c.db.run("UPDATE task SET conversation_id = ? WHERE id = ?", conversation.id, id);
      ids[d.key] = id;
    }
    return ids;
  });
}

/** Changes a draft of this conversation. After the confirmation, only the user changes a contract. */
export function updateDraft(c: Core, store: DocStore, sessionId: string, taskId: string, d: { title?: string | undefined; areas?: string[] | undefined; contract?: Contract | undefined; cancel?: boolean | undefined }): void {
  const { conversation, projectId } = interlocutor(c, sessionId);
  c.db.tx(() => {
    const task = getTask(c, projectId, taskId);
    if (task.conversation_id !== conversation.id) throw new CoreError("NOT_ALLOWED", `${taskId} is not a draft of this conversation`);
    if (task.state !== "draft") throw new CoreError("WRONG_STATE", `${taskId} was already confirmed: only the user changes it now`);
    if (d.cancel) return void c.db.run("UPDATE task SET state = 'cancelled' WHERE id = ?", taskId);
    if (d.title?.trim()) c.db.run("UPDATE task SET title = ? WHERE id = ?", d.title.trim(), taskId);
    if (d.areas?.length) c.db.run("UPDATE task SET areas = ? WHERE id = ?", JSON.stringify(d.areas.map(normalizePattern)), taskId);
    // The contract shows the title and the areas, so it is written again whenever one of them changes.
    const contract = d.contract ?? (task.contract ? (JSON.parse(task.contract) as Contract) : undefined);
    if (contract) store.writeContract(projectId, taskId, contract);
  });
}

/** The user accepts the plan: its drafts become ready and the Orchestrator can start them. */
export function confirmPlan(c: Core, projectId: string, conversationId: number): string[] {
  return c.db.tx(() => {
    const drafts = planOf(c, conversationId).filter((t) => t.state === "draft" && t.project_id === projectId);
    if (drafts.length === 0) throw new CoreError("WRONG_STATE", "Não há rascunhos para confirmar");
    for (const t of drafts) confirmTask(c, projectId, t.id);
    c.db.run("INSERT INTO chat_message (conversation_id, author, text, at) VALUES (?, 'user', ?, ?)", conversationId, `Confirmei o plano: ${drafts.map((t) => t.id).join(", ")}.`, c.now());
    return drafts.map((t) => t.id);
  });
}
