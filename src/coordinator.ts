import { metrics, summary } from "./core/metrics.ts";
import type { Engine } from "./core/engine.ts";
import { getProject } from "./core/projects.ts";
import { obstacles, offers } from "./core/scheduling.ts";
import { notifyHuman } from "./core/sessions.ts";
import type { Agent, Core, Project, Task } from "./core/types.ts";
import type { Proposal } from "./docs/proposals.ts";
import type { DocStore } from "./docs/store.ts";
import type { Pipeline } from "./git/pipeline.ts";

export interface CoordinatorOptions {
  core: Core; store: DocStore; engine: Engine; pipeline: Pipeline | undefined;
  /** Events closer than this are answered together. */
  groupMs: number;
  onError?: (e: unknown) => void;
}

/** A proposal or a suspect document is offered to the Curator this many times. After that it waits for the user. */
const CURATOR_TRIES = 2;

const EVENT: Record<string, (t: string) => string> = {
  task_eligible: (t) => `${t} pode começar.`,
  task_done: (t) => `${t} foi concluída.`,
  task_blocked: (t) => `${t} espera o usuário.`,
  task_cancelled: (t) => `${t} foi cancelada.`,
  scope_too_big: (t) => `Os documentos da ${t} passam do orçamento de contexto. Talvez ela deva ser dividida: pergunte ao usuário.`,
  session_stalled: (t) => `O agente da ${t} está sem sinais além do limite.`,
  session_crashed: (t) => `O agente da ${t} encerrou inesperadamente.`,
  session_idle: (t) => `O agente da ${t} terminou o turno sem entregar o bastão, mesmo depois de lembrado.`,
  wait_cycle: (t) => `A ${t} está num ciclo de espera por arquivos.`,
  task_failing: (t) => `A ${t} foi reprovada várias vezes, também depois de recomeçar em uma sessão limpa.`,
  user_request: () => "O usuário pediu que você revise o projeto.",
};
/** Still worth an answer after the task ended. */
const AFTER_END = ["task_done", "task_cancelled", "user_request"];

/**
 * Decides when the agents outside the baton work. The Orchestrator answers events and never runs for nothing.
 * The Curator reads what the agents proposed only after the code they talk about reached the main.
 */
export class Coordinator {
  readonly #o: CoordinatorOptions;
  readonly #curating = new Set<string>();

  constructor(o: CoordinatorOptions) {
    this.#o = o;
  }

  run(): void {
    for (const p of this.#o.core.db.all<Project>("SELECT * FROM project WHERE priority <> 'paused'")) {
      try { this.#orchestrate(p); } catch (e) { this.#o.onError?.(e); }
      if (!this.#curating.has(p.id)) this.#curate(p).catch((e: unknown) => this.#o.onError?.(e));
    }
  }

  #agent(projectId: string, role: string): Agent | undefined {
    return this.#o.core.db.get<Agent>("SELECT a.* FROM agent a JOIN project_agent p ON p.agent_id = a.id WHERE p.project_id = ? AND a.role = ? ORDER BY a.id LIMIT 1", projectId, role);
  }

  /** A turn of this role that is running or about to. One at a time per project. */
  #busy(projectId: string, role: string): boolean {
    return !!this.#o.core.db.get(
      "SELECT 1 FROM session s JOIN agent a ON a.id = s.agent_id WHERE s.project_id = ? AND a.role = ? AND (s.turn_active = 1 OR s.activity = 'queued')", projectId, role);
  }

  #orchestrate(project: Project): void {
    const { core, engine, groupMs } = this.#o;
    const agent = this.#agent(project.id, "orchestrator");
    if (!agent || this.#busy(project.id, "orchestrator")) return;
    const events = core.db.all<{ id: number; kind: string; task_id: string | null; at: number; state: string | null }>(
      "SELECT e.*, t.state FROM orchestrator_event e LEFT JOIN task t ON t.id = e.task_id WHERE e.project_id = ? AND e.handled_at IS NULL ORDER BY e.id", project.id);
    if (events.length === 0 || core.now() - events.at(-1)!.at < groupMs) return;
    // An event about a task that ended, or that is no longer eligible, needs nothing.
    const current = events.filter((e) => AFTER_END.includes(e.kind) || (e.kind === "task_eligible" ? e.state === "ready" : !["done", "cancelled"].includes(e.state ?? "")));
    const seen = new Set<string>();
    const lines = current.map((e) => EVENT[e.kind]?.(e.task_id ?? "") ?? `${e.kind} ${e.task_id ?? ""}`).filter((l) => !seen.has(l) && seen.add(l));
    core.db.tx(() => {
      for (const e of events) core.db.run("UPDATE orchestrator_event SET handled_at = ? WHERE id = ?", core.now(), e.id);
    });
    if (lines.length === 0) return;
    const session = engine.openSession(project.id, agent.id, `### Eventos\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${graph(core, project)}`);
    core.db.run("UPDATE orchestrator_event SET session_id = ? WHERE id IN (SELECT value FROM json_each(?))", session, JSON.stringify(events.map((e) => e.id)));
  }

  async #curate(project: Project): Promise<void> {
    const { core, store, engine, pipeline } = this.#o;
    const agent = this.#agent(project.id, "curator");
    if (!agent || this.#busy(project.id, "curator")) return;
    const ready = core.db.tx(() => {
      // What was said about the code of a cancelled task no longer holds. A lesson may still.
      core.db.run(`UPDATE doc_proposal SET decision = 'discard', reason = 'A task foi cancelada', decided_at = ? WHERE project_id = ? AND decision IS NULL AND type <> 'lesson'
        AND task_id IN (SELECT id FROM task WHERE state = 'cancelled')`, core.now(), project.id);
      return core.db.all<Proposal & { task_state: string | null }>(
        `SELECT p.*, t.state AS task_state FROM doc_proposal p LEFT JOIN task t ON t.id = p.task_id WHERE p.project_id = ? AND p.decision IS NULL AND p.tries < ?
          AND (p.from_user = 1 OR p.task_id IS NULL OR t.state IN ('done','cancelled')) ORDER BY p.id`, project.id, CURATOR_TRIES);
    });
    const suspect = store.list(project.id).filter((d) => d.status === "suspect" && (core.db.get<{ tries: number }>(
      "SELECT tries FROM doc_review WHERE project_id = ? AND doc_id = ? AND revision = ?", project.id, d.id, d.revision)?.tries ?? 0) < CURATOR_TRIES);
    // Proposals without a task wait for a reason to run.
    if (!ready.some((p) => p.from_user || p.task_id) && suspect.length === 0) return;
    let cwd: string | undefined;
    if (pipeline) {
      // Only one preparation at a time. Without a pipeline, all of this runs at once and needs no guard.
      this.#curating.add(project.id);
      try { cwd = await pipeline.mainCheckout(project).catch((e: unknown) => { this.#o.onError?.(e); return undefined; }); } finally { this.#curating.delete(project.id); }
      if (this.#busy(project.id, "curator")) return;
    }
    core.db.tx(() => {
      for (const p of ready) core.db.run("UPDATE doc_proposal SET tries = tries + 1 WHERE id = ?", p.id);
      for (const d of suspect) core.db.run(`INSERT INTO doc_review (project_id, doc_id, revision, tries) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET tries = tries + 1`, project.id, d.id, d.revision);
    });
    const proposals = ready.map((p) => [
      `### Proposta ${p.id}: ${p.summary}`,
      `Tipo: ${p.type}. ${p.from_user ? "Dita pelo usuário: organize, mas não recuse." : `De ${p.agent_id}${p.task_id ? `, na ${p.task_id} (${p.task_state === "done" ? "mergeada" : "cancelada"})` : ""}.`}`,
      `Escopo: ${(JSON.parse(p.scope) as string[]).join(", ") || "todo o projeto"}`, `Conteúdo:\n${p.content}`, `Evidência:\n${p.evidence}`,
    ].join("\n"));
    const docs = suspect.map((d) => `### ${d.id}: ${d.summary}\nMotivo: ${store.revisions(project.id, d.id)[0]?.reason ?? "arquivos do escopo mudaram"}\n${store.read(project.id, d.id).body}`);
    const index = store.list(project.id).map((d) => `- ${d.id} (${d.type}): ${d.summary}`);
    engine.openSession(project.id, agent.id, [
      ...(proposals.length ? ["## Propostas", ...proposals] : []), ...(docs.length ? ["## Documentos suspeitos", ...docs] : []),
      ...(index.length ? [`## Documentos atuais (abra com read_doc)\n${index.join("\n")}`] : []),
      `Decida cada proposta com resolve_proposal. Para documentos suspeitos, use write_doc com confirm, update ou remove. ${cwd ? `A pasta atual tem o código da main.` : ""}`,
    ].join("\n\n"), cwd);
    const forgotten = core.db.all<Proposal>("SELECT * FROM doc_proposal WHERE project_id = ? AND decision IS NULL AND tries >= ? AND told = 0", project.id, CURATOR_TRIES);
    if (forgotten.length) {
      core.db.run("UPDATE doc_proposal SET told = 1 WHERE project_id = ? AND decision IS NULL AND tries >= ?", project.id, CURATOR_TRIES);
      notifyHuman(core, { projectId: project.id, kind: "curator_stuck", question: `O Curador não decidiu ${forgotten.length === 1 ? "uma proposta" : `${forgotten.length} propostas`}. Decida em Documentos.` });
    }
  }
}

/** What the Orchestrator needs to decide, written by the app so that it costs no exploration. */
export function graph(c: Core, project: Project): string {
  const tasks = c.db.all<Task & { agent: string | null; activity: string | null }>(
    `SELECT t.*, a.name AS agent, s.activity FROM task t LEFT JOIN session s ON s.id = t.holder_session LEFT JOIN agent a ON a.id = s.agent_id
     WHERE t.project_id = ? AND t.state NOT IN ('done','cancelled') ORDER BY t.priority DESC, t.seq`, project.id);
  const deps = (id: string) => c.db.all<{ depends_on: string; state: string; project: string | null }>(
    "SELECT d.depends_on, t.state, CASE WHEN t.project_id <> ? THEN p.name END AS project FROM task_dependency d JOIN task t ON t.id = d.depends_on JOIN project p ON p.id = t.project_id WHERE d.task_id = ?", project.id, id);
  const rows = tasks.map((t) => {
    const d = deps(t.id).filter((x) => x.state !== "done");
    return `- ${t.id} "${t.title}": ${t.state}${t.phase ? `, ${t.phase}` : ""}${t.route ? `, rota ${t.route}` : ""}, áreas ${(JSON.parse(t.areas) as string[]).join(", ")}`
      + (t.priority ? `, prioridade ${t.priority}` : "") + (d.length ? `, depende de ${d.map((x) => `${x.depends_on} (${x.state}${x.project ? `, no projeto ${x.project}` : ""})`).join(", ")}` : "")
      + (t.agent ? `, com ${t.agent} (${t.activity})` : "") + (t.paused ? `, ${t.paused === 2 ? "com o usuário" : "pausada pelo usuário"}: não mexa` : "") + (t.recoveries ? `, ${t.recoveries} recuperações` : "")
      + (t.state === "ready" ? `, impedimentos: ${obstacles(c, project.id, t.id).join(", ") || "nenhum"}` : "");
  });
  const agents = c.db.all<Agent & { status: string }>(
    "SELECT a.*, c.status FROM agent a JOIN project_agent p ON p.agent_id = a.id JOIN account c ON c.id = a.account_id WHERE p.project_id = ? AND a.role IN ('executor','prover','guardian') ORDER BY a.role, a.id", project.id);
  const done = c.db.all<{ id: string; title: string }>("SELECT id, title FROM task WHERE project_id = ? AND state = 'done' ORDER BY merged_at DESC LIMIT 5", project.id);
  return [
    `### Grafo de ${getProject(c, project.id).name}`, rows.length ? rows.join("\n") : "Nenhuma task aberta.",
    `Vagas para começar tasks agora: ${offers(c).find((o) => o.projectId === project.id)?.slots ?? 0} (até ${project.max_parallel} em paralelo neste projeto).`,
    ...(done.length ? [`Concluídas por último: ${done.map((t) => `${t.id} "${t.title}"`).join(", ")}`] : []),
    `### Agentes\n${agents.map((a) => `- ${a.id}: ${a.role}${a.model ? `, modelo ${a.model}` : ""}${a.status === "ok" ? "" : `, conta indisponível (${a.status})`}`).join("\n")}`,
    ...[summary(metrics(c, project.id))].filter(Boolean),
  ].join("\n");
}
