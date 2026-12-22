import { z } from "zod";
import { askHuman, assignTask, callAgent, passBaton, requestMerge, returnBaton, submitProof } from "../core/baton.ts";
import { claimFiles } from "../core/claims.ts";
import type { Engine } from "../core/engine.ts";
import { normalizePattern } from "../core/paths.ts";
import { CoreError } from "../core/errors.ts";
import { getProject } from "../core/projects.ts";
import { offers, obstacles, startTask } from "../core/scheduling.ts";
import type { Baton, Core } from "../core/types.ts";
import { areasOf, logAccess, readDoc, readerOf, searchDocs, updateJournal, viewTask, visible } from "../docs/access.ts";
import { mainState, updateMainNotes } from "../docs/main-state.ts";
import { accessOf } from "../docs/matrix.ts";
import { createTasks, replyUser, updateDraft } from "../chat.ts";
import { curatorResolve, writeDoc } from "../docs/curator.ts";
import { proposeDoc } from "../docs/proposals.ts";
import type { DocStore } from "../docs/store.ts";
import type { Pipeline } from "../git/pipeline.ts";

export interface ToolContext { core: Core; engine: Engine; store: DocStore; pipeline?: Pipeline | undefined }
export interface Tool {
  description: string;
  /** Roles that see the tool. Without it, every role does. */
  roles?: readonly string[];
  /** A role created by the user takes part in the baton too. */
  custom?: boolean;
  input: z.ZodRawShape;
  run(ctx: ToolContext, sessionId: string, args: never): unknown;
}

const batonShape = {
  reason: z.string().min(1).describe("Why you are handing it over"),
  done_so_far: z.string().min(1).describe("What was done"),
  expected: z.string().min(1).describe("What you expect from whoever receives it"),
  files: z.array(z.string()).optional(),
  evidence: z.string().optional(),
};
const task_id = z.string().describe("For example T-42");
const WORKERS = ["executor", "prover", "guardian", "orchestrator"] as const;
const END = "Delivered. End your turn now: do nothing else.";

/** Keeps the arguments of each tool typed from its own shape. */
const tool = <S extends z.ZodRawShape>(t: Omit<Tool, "input" | "run"> & { input: S; run(ctx: ToolContext, sessionId: string, args: z.infer<z.ZodObject<S>>): unknown }): Tool => t as unknown as Tool;

const batonOf = (a: Baton): Baton => ({ reason: a.reason, done_so_far: a.done_so_far, expected: a.expected, ...(a.files ? { files: a.files } : {}), ...(a.evidence ? { evidence: a.evidence } : {}) });
const delivered = (r: { status: string }) => (r.status === "delivered" ? END : "This task reached a limit, so the baton went to the user. End your turn now.");

export const TOOLS: Record<string, Tool> = {
  list_agents: tool({
    description: "Lists the agents of this project, with role and availability.", input: {},
    run: ({ core }, sessionId) => core.db.all(
      `SELECT a.id, a.name, a.role, c.status AS account FROM agent a JOIN project_agent p ON p.agent_id = a.id JOIN account c ON c.id = a.account_id WHERE p.project_id = ? ORDER BY a.role, a.id`,
      readerOf(core, sessionId).session.project_id),
  }),
  get_task: tool({
    description: "Reads a task, in the view allowed to your role. Without task_id, reads yours.", input: { task_id: task_id.optional() },
    run: ({ core, store }, s, a) => viewTask(core, store, s, a.task_id),
  }),
  get_main_state: tool({
    description: "Reads the state of the main, checked now: commit, validations, merges, open pull requests, reserved files and the notes of the Guardian.", input: {},
    run: async ({ core, pipeline }, s) => {
      const { session, agent } = readerOf(core, s);
      if (accessOf(agent.role, "main_state", agent.reads) === "none") throw new CoreError("NO_ACCESS", "Your role does not read the state of the main");
      await pipeline?.fetchMain(getProject(core, session.project_id));
      return mainState(core, session.project_id);
    },
  }),
  get_code_map: tool({
    description: "Reads the map of the code in the main: what each file exports, uses, who uses it and its tests. Without paths, uses the areas of your task.", input: { paths: z.array(z.string()).optional() },
    run: async ({ core, pipeline }, s, a) => {
      const r = readerOf(core, s);
      if (accessOf(r.agent.role, "code_map", r.agent.reads) === "none") throw new CoreError("NO_ACCESS", "Your role does not read the code map");
      const areas = a.paths?.length ? a.paths.map(normalizePattern) : r.task ? areasOf(core, r.task) : ["**"];
      await pipeline?.codeMap(getProject(core, r.session.project_id));
      return pipeline?.mapExcerpt(r.session.project_id, areas) ?? "There is no map yet. Explore the code.";
    },
  }),
  search_docs: tool({
    description: "Searches the documents your role may read.", input: { query: z.string() },
    run: ({ core, store }, s, a) => searchDocs(core, store, s, a.query),
  }),
  read_doc: tool({
    description: "Opens one document by id.", input: { id: z.string() },
    run: ({ core, store }, s, a) => { const d = readDoc(core, store, s, a.id); return { id: d.id, status: d.status, scope: d.scope, summary: d.summary, body: d.body }; },
  }),
  propose_doc: tool({
    description: "Proposes something lasting that helps future tasks. Goes to a queue: continue without waiting.",
    input: { type: z.enum(["project", "rule", "decision", "module", "lesson", "playbook"]), summary: z.string(), content: z.string(), evidence: z.string(), scope: z.array(z.string()), from_user: z.boolean().optional() },
    run: ({ core }, s, a) => { proposeDoc(core, s, { type: a.type, summary: a.summary, content: a.content, evidence: a.evidence, scope: a.scope, fromUser: a.from_user ?? false }); return "Queued. Continue your work."; },
  }),
  ask_human: tool({
    description: "Asks the user, only when the answer changes the result. Your task waits.", roles: WORKERS, custom: true,
    input: { task_id, question: z.string().min(1), options: z.array(z.string()).optional() },
    run: ({ core }, s, a) => { askHuman(core, s, a.task_id, a.question, a.options); return END; },
  }),
  pass_baton: tool({
    description: "You finished your part: another agent continues.", roles: WORKERS, custom: true, input: { task_id, to_agent: z.string(), ...batonShape },
    run: async ({ core, pipeline }, s, a) => { await pipeline?.beforeHandover(s, a.task_id, "pass"); return delivered(passBaton(core, s, a.task_id, a.to_agent, batonOf(a as Baton))); },
  }),
  call_agent: tool({
    description: "Asks another agent for help. The answer arrives as your next message.", roles: WORKERS, custom: true, input: { task_id, to_agent: z.string(), ...batonShape },
    run: async ({ core, pipeline }, s, a) => { await pipeline?.beforeHandover(s, a.task_id, "call"); return delivered(callAgent(core, s, a.task_id, a.to_agent, batonOf(a as Baton))); },
  }),
  return_baton: tool({
    description: "Answers the agent that called you.", roles: WORKERS, custom: true, input: { task_id, ...batonShape },
    run: async ({ core, pipeline }, s, a) => { await pipeline?.beforeHandover(s, a.task_id, "return"); return delivered(returnBaton(core, s, a.task_id, batonOf(a as Baton))); },
  }),
  claim_files: tool({
    description: "Reserves more files before you change them.", roles: ["executor", "prover"], input: { task_id, files: z.array(z.string()).min(1) },
    run: ({ core, store }, s, a) => {
      const before = new Set(visible(core, store, readerOf(core, s)).map((v) => `${v.doc.project_id}/${v.doc.id}`));
      const { granted, heldBy } = claimFiles(core, s, a.task_id, a.files);
      if (!granted) return `Another task has these files (${heldBy.join(", ")}). End your turn now: you will continue when they are free.`;
      const added = visible(core, store, readerOf(core, s)).filter((v) => v.access === "required" && !before.has(`${v.doc.project_id}/${v.doc.id}`));
      for (const v of added) logAccess(core, store, s, v.doc, "required");
      return { granted, documents: added.map(({ doc }) => ({ id: doc.id, summary: doc.summary, status: doc.status, body: store.read(doc.project_id, doc.id).body })) };
    },
  }),
  update_journal: tool({
    description: "Rewrites the journal of the task, in up to one page. Another session must be able to continue from it.", roles: ["executor"], input: { task_id, content: z.string().min(1) },
    run: ({ core, store }, s, a) => { updateJournal(core, store, s, a.task_id, a.content); return "Saved."; },
  }),
  submit_proof: tool({
    description: "Approves or rejects one commit, with evidence.", roles: ["prover"], input: { task_id, commit: z.string(), approved: z.boolean(), evidence: z.string().min(1) },
    run: async ({ core, pipeline }, s, a) => { submitProof(core, s, a.task_id, { ...a, commit: (await pipeline?.commitToProve(s, a.task_id, a.commit)) ?? a.commit }); return "Recorded. Now pass the baton."; },
  }),
  merge_pr: tool({
    description: "Asks for the merge of your task. The app joins the latest main, validates again and applies the decision mode. If something stops it, the baton comes back to you.", roles: ["guardian"],
    input: { task_id, summary: z.string().min(1).describe("What changes, in one or two sentences, in Portuguese: the user may read it"), risk: z.string().min(1).describe("The risk and your recommendation, in Portuguese"), needs_user: z.boolean().describe("Whether the user should check it, in the mode guardian_escalates") },
    run: async ({ core, pipeline }, s, a) => {
      await pipeline?.beforeHandover(s, a.task_id, "merge");
      requestMerge(core, s, a.task_id, { summary: a.summary, risk: a.risk, needs_user: a.needs_user });
      return END;
    },
  }),
  update_main_notes: tool({
    description: "Rewrites the notes of the main: only what others need to know now.", roles: ["guardian"], input: { task_id, notes: z.string() },
    run: ({ core }, s, a) => { updateMainNotes(core, s, a.task_id, a.notes); return "Saved."; },
  }),
  get_graph: tool({
    description: "Reads the tasks of the project, what keeps each one from starting, and the free slots.", roles: ["orchestrator"], input: {},
    run: ({ core }, s) => {
      const project = readerOf(core, s).session.project_id;
      const tasks = core.db.all<{ id: string; state: string }>("SELECT id, title, state, priority, route, phase, areas, recoveries FROM task WHERE project_id = ? AND state NOT IN ('done','cancelled') ORDER BY seq", project);
      return {
        slots: offers(core).find((o) => o.projectId === project)?.slots ?? 0,
        tasks: tasks.map((t) => ({ ...t, obstacles: t.state === "ready" ? obstacles(core, project, t.id) : undefined })),
        dependencies: core.db.all("SELECT d.task_id, d.depends_on FROM task_dependency d JOIN task t ON t.id = d.task_id WHERE t.project_id = ?", project),
      };
    },
  }),
  get_activity: tool({
    description: "Reads what each agent is doing, and the history of the baton of a task.", roles: ["orchestrator"], input: { task_id: task_id.optional() },
    run: ({ core, store }, s, a) => {
      const project = readerOf(core, s).session.project_id;
      const view = a.task_id ? viewTask(core, store, s, a.task_id) : undefined;
      return {
        now: core.now(),
        sessions: core.db.all("SELECT task_id, agent_id, activity, last_signal_at, command_since FROM session WHERE project_id = ?1 AND task_id IS NOT NULL AND (?2 IS NULL OR task_id = ?2) AND activity <> 'finished'", project, a.task_id ?? null),
        ...(view ? { task: view, history: core.db.all("SELECT type, content, at FROM baton_event WHERE task_id = ? ORDER BY id DESC LIMIT 20", view.id) } : {}),
      };
    },
  }),
  start_task: tool({
    description: "Starts an eligible task.", roles: ["orchestrator"],
    input: { task_id, route: z.enum(["direct", "proven"]), reason: z.string().min(1), executor: z.string(), guardian: z.string(), prover: z.string().optional(), covered_by: z.enum(["existing_tests", "text_only"]).optional().describe("Required by the direct route") },
    run: ({ core }, s, a) => {
      startTask(core, s, { taskId: a.task_id, route: a.route, reason: a.reason, agents: { executor: a.executor, guardian: a.guardian, ...(a.prover ? { prover: a.prover } : {}) }, ...(a.covered_by ? { coveredBy: a.covered_by } : {}) });
      return `${a.task_id} started.`;
    },
  }),
  take_baton: tool({
    description: "Takes the baton of a stuck task. If refused, the agent is working: do not insist.", roles: ["orchestrator"],
    input: { task_id, reason: z.string().min(1).describe("Why you think it is stuck") },
    run: async ({ core, engine }, s, a) => {
      const r = await engine.takeBaton(s, a.task_id);
      decided(core, s, a.task_id, "take", a.reason);
      return r.status === "delivered" ? "You have the baton." : "Too many recoveries: the task went to the user.";
    },
  }),
  assign_task: tool({
    description: "Gives a recovered task back to an agent. Use fresh for a clean session.", roles: ["orchestrator"], input: { task_id, to_agent: z.string(), fresh: z.boolean().optional(), ...batonShape },
    run: ({ core }, s, a) => { assignTask(core, s, a.task_id, a.to_agent, batonOf(a as Baton), a.fresh ?? false); decided(core, s, a.task_id, `assign:${a.to_agent}${a.fresh ? ":fresh" : ""}`, a.reason); return "Assigned."; },
  }),
  reply_user: tool({
    description: "Writes to the user, in Portuguese. It is the only way the user reads you.", roles: ["interlocutor"], input: { text: z.string().min(1) },
    run: ({ core }, s, a) => { replyUser(core, s, a.text); return "Sent. If you are waiting for the user, end your turn."; },
  }),
  create_tasks: tool({
    description: "Creates the tasks of a plan as drafts. They only start after the user confirms the plan. depends_on lists keys of earlier tasks in this call, or existing task ids. project puts a task in another project the user allowed in this conversation.", roles: ["interlocutor"],
    input: { tasks: z.array(z.object({
      key: z.string().min(1), project: z.string().optional().describe("Leave out for this project"), title: z.string().min(1), areas: z.array(z.string()).min(1).describe("Expected paths, such as src/auth/**"),
      depends_on: z.array(z.string()).optional(), priority: z.number().int().optional(),
      contract: z.object({ objective: z.string().min(1), why: z.string().min(1), criteria: z.array(z.string().min(1)).min(1).describe("Each one provable true or false"), limits: z.array(z.string()).optional(), assumptions: z.array(z.string()).optional() }),
    })).min(1) },
    run: ({ core, store }, s, a) => createTasks(core, store, s, a.tasks.map((t) => ({ ...t, contract: { objective: t.contract.objective, why: t.contract.why, criteria: t.contract.criteria, limits: t.contract.limits ?? [], assumptions: t.contract.assumptions ?? [] } }))),
  }),
  update_draft: tool({
    description: "Changes or cancels a draft of this conversation, before the user confirms it. A contract is replaced whole.", roles: ["interlocutor"],
    input: { task_id, title: z.string().optional(), areas: z.array(z.string()).optional(), cancel: z.boolean().optional(),
      contract: z.object({ objective: z.string().min(1), why: z.string().min(1), criteria: z.array(z.string().min(1)).min(1), limits: z.array(z.string()).optional(), assumptions: z.array(z.string()).optional() }).optional() },
    run: ({ core, store }, s, a) => {
      updateDraft(core, store, s, a.task_id, { title: a.title, areas: a.areas, cancel: a.cancel, contract: a.contract && { ...a.contract, limits: a.contract.limits ?? [], assumptions: a.contract.assumptions ?? [] } });
      return "Saved.";
    },
  }),
  resolve_proposal: tool({
    description: "Decides one proposal, with a reason of one sentence. merge and replace take the whole new body of doc_id.", roles: ["curator"],
    input: { proposal_id: z.number().int(), decision: z.enum(["create", "merge", "replace", "reject", "promote", "suggest_task", "ask_human"]), doc_id: z.string().optional(), summary: z.string().optional(), body: z.string().optional(), reason: z.string().min(1) },
    run: ({ core, store }, s, a) => curatorResolve(core, store, s, a),
  }),
  write_doc: tool({
    description: "Creates, updates, confirms (still true in the main) or removes a document of the project.", roles: ["curator"],
    input: { action: z.enum(["create", "update", "confirm", "remove"]), id: z.string().optional(), type: z.enum(["project", "rule", "decision", "module", "lesson", "playbook"]).optional(), role: z.string().optional(), summary: z.string().optional(), body: z.string().optional(), scope: z.array(z.string()).optional(), reason: z.string().min(1) },
    run: ({ core, store }, s, a) => writeDoc(core, store, s, a),
  }),
};

/** The user sees why the Orchestrator did each thing. */
function decided(c: Core, sessionId: string, taskId: string, decision: string, reason: string): void {
  c.db.run("INSERT INTO orchestrator_decision (project_id, task_id, decision, reason, at) VALUES (?, ?, ?, ?, ?)", readerOf(c, sessionId).session.project_id, taskId, decision, reason, c.now());
}

const BUILT_IN = new Set(["interlocutor", "orchestrator", "executor", "prover", "guardian", "curator"]);
export const toolsFor = (role: string): [string, Tool][] =>
  Object.entries(TOOLS).filter(([, t]) => !t.roles || t.roles.includes(role) || (t.custom && !BUILT_IN.has(role)));

/** Runs a tool and turns the refusals of the app into answers the agent can understand. */
export async function runTool(ctx: ToolContext, sessionId: string, name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  try {
    const role = readerOf(ctx.core, sessionId).agent.role;
    const found = toolsFor(role).find(([n]) => n === name)?.[1];
    if (!found) throw new CoreError("NOT_ALLOWED", `Your role does not use ${name}`);
    const result = await found.run(ctx, sessionId, args as never);
    ctx.engine.pump();
    return { text: typeof result === "string" ? result : JSON.stringify(result), isError: false };
  } catch (e) {
    if (e instanceof CoreError) return { text: `${e.code}: ${e.message}`, isError: true };
    throw e;
  }
}
