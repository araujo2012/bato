import { releaseClaims } from "./claims.ts";
import { CoreError } from "./errors.ts";
import { emit, getAgent, getSession, getTask } from "./projects.ts";
import { agentOf, blockTask, enqueue, release, sessionFor } from "./sessions.ts";
import type { Agent, Baton, Core, Frame, Phase, Session, Task } from "./types.ts";

/** Which roles each role may call. An agent can override it with `callable_roles`. */
const CALLABLE: Record<string, readonly string[]> = {
  executor: ["guardian", "prover"],
  prover: ["guardian"],
  guardian: ["executor", "prover"],
  orchestrator: ["executor", "prover", "guardian"],
};

export type Delivery = { status: "delivered" } | { status: "escalated"; requestId: number };
const DELIVERED: Delivery = { status: "delivered" };

export const topFrame = (c: Core, taskId: string): Frame | undefined =>
  c.db.get<Frame>("SELECT * FROM call_frame WHERE task_id = ? AND open = 1 ORDER BY id DESC LIMIT 1", taskId);

const openFrames = (c: Core, taskId: string): Frame[] =>
  c.db.all<Frame>("SELECT * FROM call_frame WHERE task_id = ? AND open = 1 ORDER BY id", taskId);

export function record(c: Core, taskId: string, type: string, from: string | null, to: string | null, content: unknown): void {
  c.db.run("INSERT INTO baton_event (task_id, type, from_session, to_session, content, at) VALUES (?, ?, ?, ?, ?, ?)",
    taskId, type, from, to, JSON.stringify(content), c.now());
}

/** Loads the caller and its task, and refuses anyone who does not hold the baton right now. */
export function requireHolder(c: Core, sessionId: string, taskId: string): { session: Session; agent: Agent; task: Task } {
  const session = getSession(c, sessionId);
  const task = getTask(c, session.project_id, taskId);
  if (task.holder_kind !== "session" || task.holder_session !== sessionId || session.delivered) {
    throw new CoreError("NOT_BATON_HOLDER", `You do not hold the baton of ${taskId}`);
  }
  return { session, agent: agentOf(c, session), task };
}

function give(c: Core, task: Task, to: string, type: string, from: string | null, content: unknown, prompt: string): void {
  c.db.run("UPDATE task SET holder_kind = 'session', holder_session = ? WHERE id = ?", to, task.id);
  record(c, task.id, type, from, to, content);
  enqueue(c, to, prompt);
}

/** Counts the exchange. At the limit the baton goes to the user instead, with the delivery kept in the question. */
function overLimit(c: Core, task: Task, session: Session, kind: string, over: boolean, baton: unknown): Delivery | undefined {
  if (!over) {
    c.db.run("UPDATE task SET handoffs = handoffs + 1 WHERE id = ?", task.id);
    return undefined;
  }
  const requestId = blockTask(c, task, kind, `Task ${task.id} reached a limit (${kind}). Pending delivery: ${JSON.stringify(baton)}`);
  release(c, session.id, "waiting_human");
  return { status: "escalated", requestId };
}

const describe = (from: string, b: Baton): string =>
  [`Baton from ${from}.`, `Reason: ${b.reason}`, `Done so far: ${b.done_so_far}`, `Expected: ${b.expected}`,
    ...(b.files?.length ? [`Files: ${b.files.join(", ")}`] : []), ...(b.evidence ? [`Evidence: ${b.evidence}`] : [])].join("\n");

function latestProof(c: Core, taskId: string) {
  return c.db.get<{ approved: number; commit_sha: string; session_id: string; used: number }>(
    "SELECT * FROM proof WHERE task_id = ? ORDER BY id DESC LIMIT 1", taskId);
}

/** The route decides who comes next. Returns the phase that starts, or refuses. */
function nextPhase(c: Core, task: Task, toRole: string): Phase {
  const refuse = (): never => { throw new CoreError("NOT_ALLOWED", `The ${task.route} route does not go from ${task.phase} to ${toRole}`); };
  switch (task.phase) {
    case "write_tests":
      return toRole === "executor" ? "implement" : refuse();
    case "implement":
      return toRole === (task.route === "proven" ? "prover" : "guardian") ? (task.route === "proven" ? "verify" : "merge") : refuse();
    case "verify": {
      const proof = latestProof(c, task.id);
      if (!proof || proof.used || proof.session_id !== task.holder_session) {
        throw new CoreError("PROOF_REQUIRED", "Use submit_proof before passing the baton");
      }
      return toRole === (proof.approved ? "guardian" : "executor") ? (proof.approved ? "merge" : "implement") : refuse();
    }
    case "merge":
      if (toRole === "executor") return "implement";
      return toRole === "prover" && task.route === "proven" ? "verify" : refuse();
    default:
      return refuse();
  }
}

const stateOf = (phase: Phase | null): "active" | "awaiting_merge" => (phase === "merge" ? "awaiting_merge" : "active");

/** Finished its part: the next agent of the route continues. */
export function passBaton(c: Core, sessionId: string, taskId: string, toAgentId: string, baton: Baton): Delivery {
  return c.db.tx(() => {
    const { session, agent, task } = requireHolder(c, sessionId, taskId);
    if (agent.role === "orchestrator") return assign(c, session, task, toAgentId, describe(agent.name, baton), false);
    if (topFrame(c, taskId)) throw new CoreError("MUST_RETURN", "You were called by another agent: use return_baton");
    const target = getAgent(c, task.project_id, toAgentId);
    const phase = nextPhase(c, task, target.role);
    const limit = overLimit(c, task, session, "handoff_limit", task.handoffs >= maxima(c, task).max_handoffs, { to: toAgentId, ...baton });
    if (limit) return limit;
    c.db.run("UPDATE proof SET used = 1 WHERE task_id = ?", taskId);
    c.db.run("UPDATE task SET phase = ?, state = ? WHERE id = ?", phase, stateOf(phase), taskId);
    release(c, sessionId, "finished");
    give(c, task, sessionFor(c, task, toAgentId), "pass", sessionId, baton, describe(agent.name, baton));
    return DELIVERED;
  });
}

const maxima = (c: Core, task: Task) =>
  c.db.get<{ max_depth: number; max_handoffs: number; max_recoveries: number; can_switch_agent: number }>("SELECT * FROM project WHERE id = ?", task.project_id)!;

/** Needs help: waits, holding its place, until the answer comes back to this same session. */
export function callAgent(c: Core, sessionId: string, taskId: string, toAgentId: string, baton: Baton): Delivery {
  return c.db.tx(() => {
    const { session, agent, task } = requireHolder(c, sessionId, taskId);
    const target = getAgent(c, task.project_id, toAgentId);
    const allowed = agent.callable_roles ? (JSON.parse(agent.callable_roles) as string[]) : CALLABLE[agent.role] ?? [];
    if (!allowed.includes(target.role)) throw new CoreError("NOT_ALLOWED", `${agent.role} cannot call ${target.role}`);
    const frames = openFrames(c, taskId);
    const recovering = agent.role === "orchestrator";
    if (frames.at(-1)?.kind === "recovery") throw new CoreError("MUST_RETURN", "Answer the Orchestrator with return_baton");
    if (target.id === agent.id || frames.some((f) => getSession(c, f.caller_session).agent_id === target.id)) {
      throw new CoreError("AGENT_ALREADY_WAITING", `${target.name} is already waiting in this task: use return_baton`);
    }
    if (!recovering) {
      const max = maxima(c, task);
      const depth = frames.length >= max.max_depth;
      const limit = overLimit(c, task, session, depth ? "depth_limit" : "handoff_limit", depth || task.handoffs >= max.max_handoffs, { call: toAgentId, ...baton });
      if (limit) return limit;
    }
    // A stuck agent is asked in the very session that got stuck.
    const taken = recovering && task.taken_from ? getSession(c, task.taken_from) : undefined;
    const callee = taken?.agent_id === target.id ? taken.id : sessionFor(c, task, toAgentId);
    c.db.run("INSERT INTO call_frame (task_id, kind, caller_session, callee_session) VALUES (?, ?, ?, ?)",
      taskId, recovering ? "recovery" : "call", sessionId, callee);
    release(c, sessionId, "waiting_baton");
    give(c, task, callee, "call", sessionId, baton, describe(agent.name, baton));
    return DELIVERED;
  });
}

/** Answers whoever called. The destination comes from the stack, never from the agent. */
export function returnBaton(c: Core, sessionId: string, taskId: string, baton: Baton): Delivery {
  return c.db.tx(() => {
    const { session, agent, task } = requireHolder(c, sessionId, taskId);
    const frame = topFrame(c, taskId);
    if (!frame || frame.callee_session !== sessionId) throw new CoreError("NOT_CALLED", "Nobody called you in this task: use pass_baton");
    if (frame.kind === "call") {
      const limit = overLimit(c, task, session, "handoff_limit", task.handoffs >= maxima(c, task).max_handoffs, baton);
      if (limit) return limit;
    }
    c.db.run("UPDATE call_frame SET open = 0 WHERE id = ?", frame.id);
    release(c, sessionId, "finished");
    give(c, task, frame.caller_session, "return", sessionId, baton, describe(agent.name, baton));
    return DELIVERED;
  });
}

/** Asks the user. The task stays blocked until the answer, which resumes this same session. */
export function askHuman(c: Core, sessionId: string, taskId: string, question: string, options?: string[]): number {
  return c.db.tx(() => {
    const { task } = requireHolder(c, sessionId, taskId);
    const id = blockTask(c, task, "question", question, options);
    release(c, sessionId, "waiting_human");
    return id;
  });
}

/** The user answers. By default the same session continues; `toAgentId` hands the same step to another agent of that role. */
export function answerHuman(c: Core, requestId: number, answer: string, toAgentId?: string): void {
  c.db.tx(() => {
    const request = c.db.get<{ task_id: string | null; project_id: string | null; answered_at: number | null }>("SELECT * FROM human_request WHERE id = ?", requestId);
    if (!request) throw new CoreError("NOT_FOUND", `Request ${requestId} not found`);
    if (request.answered_at !== null) throw new CoreError("WRONG_STATE", "This request was already answered");
    c.db.run("UPDATE human_request SET answer = ?, answered_at = ? WHERE id = ?", answer, c.now(), requestId);
    if (!request.task_id) return;
    const task = getTask(c, request.project_id!, request.task_id);
    if (task.state !== "blocked" || !task.holder_session) return;
    c.db.run("UPDATE task SET state = state_before_block, state_before_block = NULL, handoffs = 0, recoveries = 0 WHERE id = ?", task.id);
    // If the Orchestrator had it, the step to hand over is the one it was recovering.
    const stuck = getSession(c, task.holder_session).task_id === null ? task.taken_from : null;
    const to = toAgentId ? replaceHolder(c, task, stuck ?? task.holder_session, toAgentId, false) : task.holder_session;
    if (toAgentId) c.db.run("UPDATE task SET taken_from = NULL WHERE id = ?", task.id);
    give(c, task, to, "from_human", null, { answer }, `The user answered: ${answer}`);
  });
}

/** Another session takes over the same step, including the duty to answer whoever had called. */
function replaceHolder(c: Core, task: Task, oldSession: string, toAgentId: string, fresh: boolean): string {
  const target = getAgent(c, task.project_id, toAgentId);
  const old = getSession(c, oldSession);
  if (target.role !== agentOf(c, old).role) throw new CoreError("NOT_ALLOWED", "The replacement must have the same role");
  if (openFrames(c, task.id).some((f) => getSession(c, f.caller_session).agent_id === target.id)) {
    throw new CoreError("AGENT_ALREADY_WAITING", `${target.name} is already waiting in this task`);
  }
  const to = target.id === old.agent_id && !fresh ? old.id : sessionFor(c, task, toAgentId, fresh);
  c.db.run("UPDATE call_frame SET callee_session = ? WHERE task_id = ? AND open = 1 AND callee_session = ?", to, task.id, oldSession);
  if (to !== oldSession) c.db.run("UPDATE session SET activity = 'finished', ended_at = ? WHERE id = ? AND turn_active = 0", c.now(), oldSession);
  return to;
}

function assign(c: Core, orchestrator: Session, task: Task, toAgentId: string, prompt: string, fresh: boolean): Delivery {
  if (!task.taken_from) throw new CoreError("NOT_ALLOWED", "There is no recovered step to assign");
  if (getSession(c, task.taken_from).agent_id !== toAgentId && !maxima(c, task).can_switch_agent) {
    throw new CoreError("NOT_ALLOWED", "This project requires the user to approve a change of agent: use ask_human");
  }
  const to = replaceHolder(c, task, task.taken_from, toAgentId, fresh);
  c.db.run("UPDATE task SET taken_from = NULL WHERE id = ?", task.id);
  // The Orchestrator keeps its turn: it may be recovering more than one task.
  give(c, task, to, "assign", orchestrator.id, { to: toAgentId, fresh }, prompt);
  return DELIVERED;
}

/** The Orchestrator gives a recovered task back, optionally in a clean session. */
export function assignTask(c: Core, sessionId: string, taskId: string, toAgentId: string, baton: Baton, fresh = false): Delivery {
  return c.db.tx(() => {
    const { session, agent, task } = requireHolder(c, sessionId, taskId);
    if (agent.role !== "orchestrator") throw new CoreError("NOT_ALLOWED", "Only the Orchestrator assigns tasks");
    return assign(c, session, task, toAgentId, describe(agent.name, baton), fresh);
  });
}

export function submitProof(c: Core, sessionId: string, taskId: string, proof: { commit: string; approved: boolean; evidence: string }): void {
  c.db.tx(() => {
    const { agent, task } = requireHolder(c, sessionId, taskId);
    if (agent.role !== "prover" || task.phase !== "verify" || topFrame(c, taskId)) throw new CoreError("NOT_ALLOWED", "Only the Prover, while verifying, submits a proof");
    if (!proof.evidence.trim()) throw new CoreError("INVALID", "A proof needs evidence");
    if (!/^[0-9a-f]{7,64}$/i.test(proof.commit)) throw new CoreError("INVALID", "A proof is for one specific commit");
    c.db.run("INSERT INTO proof (task_id, session_id, commit_sha, approved, evidence, at) VALUES (?, ?, ?, ?, ?, ?)",
      taskId, sessionId, proof.commit, proof.approved ? 1 : 0, proof.evidence, c.now());
  });
}

/** Called by the app after GitHub confirmed the merge of `commit`. */
export function completeMerge(c: Core, sessionId: string, taskId: string, commit: string): void {
  c.db.tx(() => {
    const { agent, task } = requireHolder(c, sessionId, taskId);
    if (agent.role !== "guardian" || task.state !== "awaiting_merge" || topFrame(c, taskId)) throw new CoreError("NOT_ALLOWED", "Only the Guardian, in the merge step, completes a merge");
    if (task.route === "proven") {
      const proof = latestProof(c, taskId);
      if (!proof?.approved || proof.commit_sha !== commit) throw new CoreError("PROOF_REQUIRED", `The Prover has not approved commit ${commit}`);
    }
    c.db.run("UPDATE task SET merged_commit = ? WHERE id = ?", commit, taskId);
    finish(c, task, "done");
  });
}

/** Ends the task and frees what it held. Returns the sessions whose turn still has to be stopped. */
function finish(c: Core, task: Task, state: "done" | "cancelled"): string[] {
  const running = c.db.all<{ id: string }>("SELECT id FROM session WHERE task_id = ? AND turn_active = 1", task.id).map((s) => s.id);
  // An Orchestrator waiting for an answer in this task will not get one.
  const waiting = openFrames(c, task.id).map((f) => f.caller_session);
  c.db.run("UPDATE call_frame SET open = 0 WHERE task_id = ?", task.id);
  for (const { id } of c.db.all<{ id: string }>("SELECT id FROM session WHERE task_id = ?", task.id)) release(c, id, "finished");
  for (const id of waiting) if (getSession(c, id).task_id === null) enqueue(c, id, `${task.id} ended (${state}): no answer will come.`);
  c.db.run("UPDATE task SET state = ?, state_before_block = NULL, holder_kind = NULL, holder_session = NULL, taken_from = NULL WHERE id = ?", state, task.id);
  c.db.run("UPDATE human_request SET answered_at = ? WHERE task_id = ? AND answered_at IS NULL", c.now(), task.id);
  record(c, task.id, "close", task.holder_session, null, { state });
  releaseClaims(c, task);
  emit(c, task.project_id, state === "done" ? "task_done" : "task_cancelled", task.id);
  return running;
}

export function cancelTask(c: Core, projectId: string, taskId: string): string[] {
  return c.db.tx(() => {
    const task = getTask(c, projectId, taskId);
    if (task.state === "done" || task.state === "cancelled") throw new CoreError("WRONG_STATE", `${taskId} already ended`);
    return finish(c, task, "cancelled");
  });
}

const RECOVERABLE = ["idle", "stalled", "crashed"];

/** Whether the Orchestrator may take this baton. A working agent is never interrupted. */
export function checkRecoverable(c: Core, orchestratorSession: string, taskId: string, inCycle: (t: Task) => boolean): { task: Task; holder: Session } {
  const session = getSession(c, orchestratorSession);
  if (agentOf(c, session).role !== "orchestrator") throw new CoreError("NOT_ALLOWED", "Only the Orchestrator takes the baton");
  const task = getTask(c, session.project_id, taskId);
  if (task.holder_kind !== "session" || !task.holder_session) throw new CoreError("NOT_RECOVERABLE", `No agent holds ${taskId}`);
  const holder = getSession(c, task.holder_session);
  const stuck = RECOVERABLE.includes(holder.activity) || (holder.activity === "waiting_files" && inCycle(task));
  if (!stuck || holder.id === orchestratorSession) throw new CoreError("NOT_RECOVERABLE", `${taskId} is ${holder.activity}: leave it alone`);
  return { task, holder };
}

/** Moves the baton to the Orchestrator. The turn of the previous holder must be over: see Engine.takeBaton. */
export function takeBaton(c: Core, orchestratorSession: string, taskId: string, inCycle: (t: Task) => boolean): Delivery {
  return c.db.tx(() => {
    const { task, holder } = checkRecoverable(c, orchestratorSession, taskId, inCycle);
    if (holder.turn_active) throw new CoreError("NOT_RECOVERABLE", "The turn is still active");
    if (task.recoveries >= maxima(c, task).max_recoveries) {
      const requestId = blockTask(c, task, "recovery_limit", `${taskId} got stuck again after ${task.recoveries} recoveries`);
      return { status: "escalated", requestId };
    }
    c.db.run("UPDATE file_claim SET status = 'released' WHERE task_id = ? AND status = 'waiting'", taskId);
    c.db.run("UPDATE session SET pending_input = NULL, queued_at = NULL, activity = CASE activity WHEN 'crashed' THEN 'crashed' ELSE 'idle' END WHERE id = ?", holder.id);
    // The agent got stuck while answering a previous recovery: that one ends, but the step to give back is still the original.
    const previous = topFrame(c, taskId);
    const again = previous?.kind === "recovery" && previous.callee_session === holder.id;
    if (again) {
      c.db.run("UPDATE call_frame SET open = 0 WHERE id = ?", previous.id);
      if (previous.caller_session !== orchestratorSession) enqueue(c, previous.caller_session, `Another session took over the recovery of ${taskId}.`);
    }
    c.db.run("UPDATE task SET holder_session = ?, taken_from = ?, recoveries = recoveries + 1 WHERE id = ?",
      orchestratorSession, again ? task.taken_from : holder.id, taskId);
    record(c, taskId, "take", holder.id, orchestratorSession, { activity: holder.activity });
    return DELIVERED;
  });
}
