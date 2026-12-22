import type { Db } from "../storage/db.ts";

export interface Core {
  db: Db;
  now: () => number;
  /** The app has steps of its own between turns, such as the worktree and the validations. */
  gates?: boolean;
}

export type Route = "direct" | "proven";
/** prepare: create the worktree. check: leave it clean for the next agent. deliver: also validate and publish. merge: join the latest main and merge. */
export type Gate = "prepare" | "check" | "deliver" | "merge";
export type Phase = "write_tests" | "implement" | "verify" | "merge";
export type TaskState = "draft" | "ready" | "active" | "awaiting_merge" | "blocked" | "done" | "cancelled";
export type Priority = "high" | "normal" | "low" | "paused";
export type Activity =
  | "queued" | "starting" | "working" | "running_command" | "waiting_baton" | "waiting_files" | "waiting_human"
  | "idle" | "stalled" | "limit_reached" | "auth_expired" | "crashed" | "finished";
export type OrchestratorEventKind =
  | "task_eligible" | "task_done" | "task_blocked" | "task_cancelled"
  | "scope_too_big" | "session_stalled" | "session_crashed" | "session_idle" | "wait_cycle" | "task_failing" | "user_request";

export interface Project {
  id: string; name: string; path: string; priority: Priority; max_parallel: number; default_route: Route;
  stalled_after_ms: number; command_timeout_ms: number; max_depth: number; max_handoffs: number;
  max_recoveries: number; can_switch_agent: number; served_at: number; stack: string; validation_commands: string;
  remote: string | null; main_branch: string; prepare_command: string; test_patterns: string; sandbox_commands: number;
  guardian_mode: "autonomous" | "human_approval" | "guardian_escalates";
}
export interface Account {
  id: string; name: string; cli: string; dir: string; status: "ok" | "limit_reached" | "auth_expired"; max_sessions: number;
}
export interface Agent {
  id: string; name: string; role: string; account_id: string; model: string | null; instructions: string;
  permissions: string; callable_roles: string | null; reads: string | null;
}
export interface Task {
  id: string; seq: number; project_id: string; parent_id: string | null; title: string; priority: number;
  state: TaskState; state_before_block: TaskState | null; route: Route | null; phase: Phase | null; areas: string;
  worktree: string | null; merged_commit: string | null; holder_kind: "session" | "human" | null;
  /** 1 paused by the user, 2 taken by the user to work on it directly. */
  paused: 0 | 1 | 2;
  holder_session: string | null; taken_from: string | null; handoffs: number; recoveries: number; created_at: number;
  branch: string | null; pr: string | null; gate: Gate | null; gate_from: string | null; gate_phase: Phase | null;
  git_dir: string | null; base_commit: string | null; last_commit: string | null; restarts: number;
  approved_commit: string | null; accepted_commit: string | null; merge_request: string | null; merged_at: number | null; conversation_id: number | null; contract: string | null;
}
export interface Session {
  id: string; project_id: string; task_id: string | null; agent_id: string; cli_session_id: string | null;
  activity: Activity; turn_active: number; launched: number; turn_no: number; delivered: number;
  delivered_at: number | null; interrupting: number; after_turn: Activity | null; nudged: number;
  pending_input: string | null; queued_at: number | null; last_signal_at: number | null; command_since: number | null;
  rejections: number; instructed_for: string | null; cwd: string | null;
}
export interface Frame {
  id: number; task_id: string; kind: "call" | "recovery"; caller_session: string; callee_session: string;
}
export interface Baton {
  reason: string; done_so_far: string; expected: string; files?: string[]; evidence?: string;
}
