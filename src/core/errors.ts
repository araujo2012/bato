export type ErrorCode =
  | "NOT_FOUND" | "INVALID" | "NOT_BATON_HOLDER" | "NOT_ALLOWED" | "MUST_RETURN" | "NOT_CALLED"
  | "AGENT_ALREADY_WAITING" | "NOT_ELIGIBLE" | "NOT_RECOVERABLE" | "PROOF_REQUIRED" | "NO_ACCESS" | "WRONG_STATE";

/** A refusal by a rule of the app. The code is stable, so agents and the UI can react to it. */
export class CoreError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}
