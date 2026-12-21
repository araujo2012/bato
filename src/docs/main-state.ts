import { requireHolder } from "../core/baton.ts";
import { CoreError } from "../core/errors.ts";
import type { Core } from "../core/types.ts";

interface Row { commit_sha: string; updated_at: number; validated: number | null; notes: string; notes_commit: string | null; notes_at: number | null }

const row = (c: Core, projectId: string) => c.db.get<Row>("SELECT * FROM main_state WHERE project_id = ?", projectId);
export const mainCommit = (c: Core, projectId: string): string | undefined => row(c, projectId)?.commit_sha;

/** `validated` tells whether the app ran the validations on exactly this content. */
export function setMain(c: Core, projectId: string, commit: string, validated: boolean | null): void {
  c.db.run(`INSERT INTO main_state (project_id, commit_sha, updated_at, validated) VALUES (?1, ?2, ?3, ?4)
    ON CONFLICT DO UPDATE SET commit_sha = ?2, updated_at = ?3, validated = ?4`, projectId, commit, c.now(), validated === null ? null : validated ? 1 : 0);
}

/** Facts by the app, and the notes of the Guardian with a warning when the main has moved since. */
export function mainState(c: Core, projectId: string): string {
  const s = row(c, projectId);
  if (!s) return "O estado da main ainda não foi lido.";
  const merges = c.db.all<{ id: string; title: string }>("SELECT id, title FROM task WHERE project_id = ? AND state = 'done' ORDER BY merged_at DESC LIMIT 5", projectId);
  const prs = c.db.all<{ id: string; pr: string }>("SELECT id, pr FROM task WHERE project_id = ? AND pr IS NOT NULL AND state NOT IN ('done','cancelled') ORDER BY seq", projectId);
  const claims = c.db.all<{ task_id: string; patterns: string }>("SELECT task_id, group_concat(DISTINCT pattern) AS patterns FROM file_claim WHERE project_id = ? AND status = 'granted' GROUP BY task_id", projectId);
  const facts = [
    `- Commit: ${s.commit_sha}, visto em ${new Date(s.updated_at).toISOString()}`,
    `- Validações: ${s.validated === null ? "não executadas neste commit" : s.validated ? "passando" : "falhando"}`,
    ...(merges.length ? [`- Últimos merges: ${merges.map((t) => `${t.id} (${t.title})`).join(", ")}`] : []),
    ...(prs.length ? [`- PRs abertos: ${prs.map((t) => `${t.id} ${t.pr}`).join(", ")}`] : []),
    ...(claims.length ? [`- Arquivos reservados: ${claims.map((k) => `${k.patterns.replaceAll(",", ", ")} (${k.task_id})`).join("; ")}`] : []),
  ];
  const old = s.notes_commit !== s.commit_sha ? "\n(A main mudou depois destas notas. Confira antes de confiar nelas.)" : "";
  return `### Fatos (gerados pelo app)\n${facts.join("\n")}${s.notes ? `\n### Notas (escritas pelo Guardião)\n${s.notes}${old}` : ""}`;
}

export function updateMainNotes(c: Core, sessionId: string, taskId: string, notes: string): void {
  const { agent, task } = requireHolder(c, sessionId, taskId);
  if (agent.role !== "guardian") throw new CoreError("NOT_ALLOWED", "Only the Guardian writes the notes of the main");
  if (notes.length > 4000) throw new CoreError("INVALID", "Keep the notes under 4000 characters: remove what is already solved");
  if (!c.db.run("UPDATE main_state SET notes = ?, notes_commit = commit_sha, notes_at = ? WHERE project_id = ?", notes.trim(), c.now(), task.project_id)) throw new CoreError("WRONG_STATE", "The main was not read yet");
}
