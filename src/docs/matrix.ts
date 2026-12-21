/** How a role gets a document: in its context, through the index, or not at all. */
export type Access = "required" | "summary" | "optional" | "none";
export type DocKind =
  | "project" | "preferences" | "contract" | "journal" | "evidence" | "rule" | "decision" | "module" | "lesson"
  | "main_state" | "code_map" | "graph" | "metrics" | "playbook" | "other_playbook";

export const BUILT_IN_ROLES = ["interlocutor", "orchestrator", "executor", "prover", "guardian", "curator"] as const;
type Role = (typeof BUILT_IN_ROLES)[number];

const O = "required", S = "summary", C = "optional", N = "none";
//                 interlocutor, orchestrator, executor, prover, guardian, curator
const ROWS: Record<DocKind, readonly [Access, Access, Access, Access, Access, Access]> = {
  project:        [O, S, O, O, O, O],
  preferences:    [O, N, O, N, N, C],
  contract:       [O, S, O, O, O, C],
  journal:        [N, C, O, N, C, C],
  evidence:       [N, C, O, O, C, C],
  rule:           [C, N, O, O, O, O],
  decision:       [C, N, C, C, C, O],
  module:         [C, N, O, C, C, O],
  lesson:         [N, N, O, O, C, O],
  main_state:     [C, O, O, C, O, C],
  code_map:       [C, N, O, C, C, C],
  graph:          [C, O, N, N, N, N],
  metrics:        [N, S, N, N, N, N],
  playbook:       [O, O, O, O, O, O],
  other_playbook: [N, N, N, N, N, C],
};

/** A role created by the user starts with the minimum. The user adjusts the rest in the agent's screen. */
const CUSTOM: Partial<Record<DocKind, Access>> = { project: O, contract: O, rule: O, playbook: O };

/** `reads` is the user's own adjustment, stored with the agent. */
export function accessOf(role: string, kind: DocKind, reads?: string | null): Access {
  const custom = reads ? (JSON.parse(reads) as Partial<Record<DocKind, Access>>)[kind] : undefined;
  if (custom) return custom;
  const column = BUILT_IN_ROLES.indexOf(role as Role);
  return column === -1 ? CUSTOM[kind] ?? N : ROWS[kind][column]!;
}
