import { readFileSync } from "node:fs";
import { join } from "node:path";
import { emit, getProject } from "../core/projects.ts";
import type { Core } from "../core/types.ts";
import { areasOf, logAccess, readerOf, type Reader, visible } from "./access.ts";
import { mainState } from "./main-state.ts";
import { accessOf, BUILT_IN_ROLES } from "./matrix.ts";
import { pendingProposals } from "./proposals.ts";
import { type DocStore, GLOBAL, type IndexedDoc } from "./store.ts";

export interface ContextOptions { promptsDir: string; /** In characters. */ budget?: number; /** The part of the code map for some areas. */ map?: (projectId: string, areas: string[]) => string | undefined }
const DEFAULT_BUDGET = 60_000;

/** These roles work outside the normal flow of the baton. */
const NO_BATON = ["interlocutor", "orchestrator", "curator"];

/** Windows may have changed the line endings of the file. */
const readPrompt = (dir: string, name: string): string => readFileSync(join(dir, `${name}.md`), "utf8").replaceAll("\r\n", "\n");

/** The Prover does two different jobs, with instructions of their own. */
const instructionFile = ({ agent, task }: Reader): string => (agent.role === "prover" ? `prover.${task?.phase === "write_tests" ? "write_tests" : "verify"}` : agent.role);

function instructions(c: Core, r: Reader, dir: string, whole = true): string {
  const { agent, session, task } = r;
  let base = whole ? readPrompt(dir, "base") : "";
  if (whole && NO_BATON.includes(agent.role)) base = base.slice(0, base.indexOf("BASTÃO\n"));
  const file = instructionFile(r);
  c.db.run("UPDATE session SET instructed_for = ? WHERE id = ?", file, session.id);
  const own = agent.instructions || ((BUILT_IN_ROLES as readonly string[]).includes(agent.role) ? readPrompt(dir, file) : "");
  const project = getProject(c, session.project_id);
  const values: Record<string, string> = {
    nome_agente: agent.name, funcao: agent.role, projeto: project.name, max_paralelo: String(project.max_parallel),
    comandos_validacao: (JSON.parse(project.validation_commands) as string[]).join(" ; ") || "nenhuma configurada",
    modo: project.guardian_mode, commit: task?.last_commit ?? "atual",
    // What changes with each call comes in the message, after the instructions.
    evento: "veja Agora, no fim", resumo_grafo: "", propostas: "veja Agora, no fim", documentos_suspeitos: "",
  };
  // Only the templates are filled in. Text written by agents is added later, so it can never act as a template.
  return `${base}\n${own}`.replace(/\{\{(\w+)\}\}/g, (all, key: string) => values[key] ?? all);
}

const warning = (d: IndexedDoc): string => (d.status === "suspect" ? " [SUSPEITO: confira no código]" : "");
const indexLine = (d: IndexedDoc): string => `- ${d.id}: ${d.summary}${warning(d)}`;

interface Part { type: string; full: string; short: string; shortened: boolean }

/** Builds, by code, everything the agent must know for its first turn. */
export function buildContext(c: Core, store: DocStore, sessionId: string, options: ContextOptions): { text: string; shortened: string[]; tooBig: boolean } {
  const r = readerOf(c, sessionId);
  const { session, task, agent } = r;
  const seen = visible(c, store, r);
  const required = seen.filter((v) => v.access === "required" || v.access === "summary");
  const section = (d: IndexedDoc) => `### ${d.id}: ${d.summary}${warning(d)}\n${store.read(d.project_id, d.id).body}`;

  const playbooks = required.filter((v) => v.doc.type === "playbook").sort((a, b) => a.doc.layer.localeCompare(b.doc.layer)); // global first
  const fixed = [instructions(c, r, options.promptsDir), ...playbooks.map((p) => section(p.doc))];
  if (task) {
    const contract = store.readTaskFile(session.project_id, task.id, "contract.md");
    if (contract && accessOf(agent.role, "contract", agent.reads) === "required") fixed.push(`## Contrato\n${contract}`);
    const journal = store.readTaskFile(session.project_id, task.id, "journal.md");
    if (journal && accessOf(agent.role, "journal", agent.reads) === "required") fixed.push(`## Diário\n${journal}`);
  }

  const order = ["project", "rule", "decision", "module", "lesson", "preferences"];
  const parts: Part[] = required.filter((v) => v.doc.type !== "playbook")
    .sort((a, b) => order.indexOf(a.doc.type) - order.indexOf(b.doc.type))
    .map(({ doc, access }) => ({ type: doc.type, full: access === "summary" ? indexLine(doc) : section(doc), short: indexLine(doc), shortened: false }));

  if (accessOf(agent.role, "main_state", agent.reads) === "required") fixed.push(`## Estado da main\n${mainState(c, session.project_id)}`);
  const map = task && accessOf(agent.role, "code_map", agent.reads) === "required" ? options.map?.(session.project_id, areasOf(c, task)) : undefined;
  if (map) parts.push({ type: "code_map", full: `### Mapa do código\n${map}`, short: "- Mapa do código: abra com get_code_map", shortened: false });

  const optional = seen.filter((v) => v.access === "optional").map((v) => indexLine(v.doc));
  const proposals = task ? pendingProposals(c, session.project_id, areasOf(c, task)).filter((p) => accessOf(agent.role, p.type === "playbook" ? "other_playbook" : p.type, agent.reads) !== "none") : [];
  const tail = [
    ...(proposals.length ? [`## Propostas não avaliadas\n${proposals.map((p) => `- ${p.summary}: ${p.content}`).join("\n")}`] : []),
    ...(optional.length ? [`## Índice (abra com read_doc)\n${optional.join("\n")}`] : []),
  ];
  const render = () => [...fixed, ...(parts.length ? [`## Documentos\n${parts.map((p) => (p.shortened ? p.short : p.full)).join("\n\n")}`] : []), ...tail].join("\n\n");

  const budget = options.budget ?? DEFAULT_BUDGET;
  let text = render();
  // The contract and the rules are never cut.
  for (const type of ["code_map", "module", "lesson", "preferences"]) {
    for (const p of parts.filter((x) => x.type === type)) {
      if (text.length <= budget) break;
      p.shortened = true;
      text = render();
    }
  }
  const tooBig = text.length > budget;
  if (tooBig && task) emit(c, session.project_id, "scope_too_big", task.id);
  for (const v of required) logAccess(c, store, sessionId, v.doc, "required");
  return { text, shortened: parts.filter((p) => p.shortened).map((p) => p.short), tooBig };
}

/** The instructions of the new step, when the same session now has another job. */
export function newInstructions(c: Core, sessionId: string, promptsDir: string): string | undefined {
  const r = readerOf(c, sessionId);
  return r.session.instructed_for === instructionFile(r) ? undefined : `## Nova etapa\n${instructions(c, r, promptsDir, false).trim()}`;
}

/** Required documents that changed, appeared or were removed since this session last received them. Sent with the next baton. */
export function changesSince(c: Core, store: DocStore, sessionId: string): string | undefined {
  const r = readerOf(c, sessionId);
  const known = new Map(c.db.all<{ project_id: string; doc_id: string; revision: number }>(
    "SELECT project_id, doc_id, MAX(revision) AS revision FROM doc_access WHERE session_id = ? GROUP BY project_id, doc_id", sessionId).map((a) => [`${a.project_id}/${a.doc_id}`, a.revision]));
  const now = visible(c, store, r).filter((v) => v.access === "required").map((v) => v.doc);
  const changed = now.filter((d) => (known.get(`${d.project_id}/${d.id}`) ?? 0) < d.revision);
  const gone = [...known.keys()].filter((k) => {
    const [project, id] = k.split("/") as [string, string];
    return !c.db.get("SELECT 1 FROM doc_index WHERE project_id = ? AND id = ? AND status <> 'replaced'", project || GLOBAL, id);
  });
  for (const d of changed) logAccess(c, store, sessionId, d, "required");
  for (const k of gone) c.db.run("DELETE FROM doc_access WHERE session_id = ? AND project_id || '/' || doc_id = ?", sessionId, k);
  if (!changed.length && !gone.length) return undefined;
  return ["## Documentos que mudaram", ...changed.map((d) => `### ${d.id}: ${d.summary}${warning(d)}\n${store.read(d.project_id, d.id).body}`),
    ...(gone.length ? [`Não valem mais: ${gone.map((k) => k.split("/")[1]).join(", ")}`] : [])].join("\n\n");
}
