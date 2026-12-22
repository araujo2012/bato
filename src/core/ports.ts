import type { Account, Agent } from "./types.ts";

/** Limits of the programs of one turn. */
export interface TurnAccess {
  /** Folders they may not read. */
  deny: string[];
  /** Folders they may write to, besides the working one. */
  write: string[];
  env: Record<string, string>;
}

export interface TurnInput {
  sessionId: string;
  /** Identifies this turn. Every event about it carries the same number, so late events are recognized. */
  turn: number;
  /** Null the first time. */
  cliSessionId: string | null;
  agent: Agent;
  account: Account;
  cwd: string;
  prompt: string;
  /** Where the agent finds the tools of the app. The token identifies this session. */
  mcp?: { url: string; token: string };
  access?: TurnAccess;
}

export type AgentEvent = { sessionId: string; turn: number } & (
  | { type: "started"; cliSessionId: string }
  /** The program of the turn, to end it after a restart if it outlived the app. */
  | { type: "process"; pid: number; since: string }
  | { type: "output" }
  | { type: "tool_used"; tool: string }
  | { type: "command_started" }
  | { type: "command_ended" }
  | { type: "turn_ended"; usage?: unknown }
  | { type: "limit_reached" }
  | { type: "auth_expired" }
  | { type: "exited" }
);

/** What the core needs from a CLI. Implemented in `src/adapters`. */
export interface AgentRuntime {
  /** Starts a turn: a new CLI session, or the given one resumed. */
  runTurn(input: TurnInput): Promise<void>;
  /** Asks the CLI to end the turn, keeping the session. */
  interrupt(sessionId: string): Promise<void>;
  /** Ends the process. */
  stop(sessionId: string): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

/** Signals read from the system, outside the CLI. */
export interface Probe {
  (sessionId: string): { alive: boolean; changedAt?: number } | undefined;
}
