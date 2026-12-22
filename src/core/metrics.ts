import type { Core, Session } from "./types.ts";

/**
 * Facts that no other table keeps, recorded as they happen: the use of each turn, alarms of stopped agents, crashes and conflicts.
 * The rest of the numbers come from the history of the tasks.
 */
export type MetricKind = "usage" | "stalled" | "stalled_false" | "crashed" | "merge_conflict";

export function note(c: Core, s: Pick<Session, "id" | "project_id" | "task_id" | "agent_id">, kind: MetricKind, value?: unknown): void {
  c.db.run("INSERT INTO metric_event (project_id, task_id, session_id, agent_id, kind, value, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    s.project_id, s.task_id, s.id, s.agent_id, kind, value === undefined ? null : JSON.stringify(value), c.now());
}

/** The CLIs name their numbers differently. */
function tokens(raw: unknown): { input: number; output: number; cost: number } {
  const u = (raw ?? {}) as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  return { input: n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens"), output: n("output_tokens"), cost: n("cost") };
}

const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const ratio = (a: number, b: number): number | null => (b === 0 ? null : a / b);

interface Group { tasks: number; firstProof: number | null; passes: number | null; recoveries: number | null; humans: number | null; mergeMinutes: number | null }

export interface Metrics {
  /** By route, and all together. */
  routes: Record<"all" | "proven" | "direct", Group>;
  conflictsPerMerge: number | null;
  stalled: number; falseAlarms: number; crashes: number;
  docs: { delivered: number; opened: number; suspect: number };
  proposals: { accepted: number; rejected: number; curatorCost: number };
  /** Tokens and cost, when the CLI reports them, by role and model. */
  usage: { role: string; model: string; turns: number; input: number; output: number; cost: number }[];
  /** By Executor, to choose agents. */
  executors: { agent: string; tasks: number; firstProof: number | null; recoveries: number | null }[];
}

export function metrics(c: Core, projectId: string): Metrics {
  const done = c.db.all<{ id: string; route: string | null; recoveries: number; created_at: number; merged_at: number | null }>(
    "SELECT id, route, recoveries, created_at, merged_at FROM task WHERE project_id = ? AND state = 'done'", projectId);
  const first = (id: string) => c.db.get<{ approved: number }>("SELECT approved FROM proof WHERE task_id = ? ORDER BY id LIMIT 1", id)?.approved;
  const events = (id: string, types: string) => c.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM baton_event WHERE task_id = ? AND type IN (${types})`, id)!.n;
  const group = (tasks: typeof done): Group => {
    const proven = tasks.map((t) => first(t.id)).filter((a) => a !== undefined);
    const sum = (f: (t: (typeof done)[number]) => number) => tasks.reduce((a, t) => a + f(t), 0);
    return {
      tasks: tasks.length,
      firstProof: ratio(proven.filter((a) => a === 1).length, proven.length),
      passes: ratio(sum((t) => events(t.id, "'pass','call','return'")), tasks.length),
      recoveries: ratio(sum((t) => t.recoveries), tasks.length),
      humans: ratio(sum((t) => events(t.id, "'to_human'")), tasks.length),
      mergeMinutes: median(tasks.filter((t) => t.merged_at).map((t) => (t.merged_at! - t.created_at) / 60_000)),
    };
  };
  const count = (kind: MetricKind) => c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM metric_event WHERE project_id = ? AND kind = ?", projectId, kind)!.n;
  const usage = new Map<string, Metrics["usage"][number]>();
  for (const u of c.db.all<{ role: string; model: string | null; value: string }>(
    "SELECT a.role, a.model, m.value FROM metric_event m JOIN agent a ON a.id = m.agent_id WHERE m.project_id = ? AND m.kind = 'usage'", projectId)) {
    const key = `${u.role}\u0000${u.model ?? ""}`;
    const row = usage.get(key) ?? { role: u.role, model: u.model ?? "padrão", turns: 0, input: 0, output: 0, cost: 0 };
    const t = tokens(JSON.parse(u.value));
    row.turns++; row.input += t.input; row.output += t.output; row.cost += t.cost;
    usage.set(key, row);
  }
  const executors = c.db.all<{ agent: string; id: string }>(
    "SELECT a.name AS agent, t.id FROM task t JOIN task_agent x ON x.task_id = t.id AND x.role = 'executor' JOIN agent a ON a.id = x.agent_id WHERE t.project_id = ? AND t.state = 'done'", projectId);
  const byExecutor = new Map<string, string[]>();
  for (const e of executors) byExecutor.set(e.agent, [...(byExecutor.get(e.agent) ?? []), e.id]);
  const merged = done.filter((t) => t.merged_at).length;
  return {
    routes: { all: group(done), proven: group(done.filter((t) => t.route === "proven")), direct: group(done.filter((t) => t.route === "direct")) },
    conflictsPerMerge: ratio(count("merge_conflict"), merged),
    stalled: count("stalled"), falseAlarms: count("stalled_false"), crashes: count("crashed"),
    docs: {
      delivered: c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM doc_access WHERE project_id = ? AND mode = 'required'", projectId)!.n,
      opened: c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM doc_access WHERE project_id = ? AND mode = 'opened'", projectId)!.n,
      suspect: c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM doc_review WHERE project_id = ?", projectId)!.n,
    },
    proposals: {
      accepted: c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM doc_proposal WHERE project_id = ? AND decision IN ('create','merge','replace','promote')", projectId)!.n,
      rejected: c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM doc_proposal WHERE project_id = ? AND decision = 'reject'", projectId)!.n,
      curatorCost: [...usage.values()].filter((u) => u.role === "curator").reduce((a, u) => a + u.cost, 0),
    },
    usage: [...usage.values()].sort((a, b) => a.role.localeCompare(b.role) || a.model.localeCompare(b.model)),
    executors: [...byExecutor].map(([agent, ids]) => {
      const g = group(done.filter((t) => ids.includes(t.id)));
      return { agent, tasks: g.tasks, firstProof: g.firstProof, recoveries: g.recoveries };
    }),
  };
}

const pct = (x: number | null) => (x === null ? "sem dados" : `${Math.round(x * 100)}%`);
const num = (x: number | null) => (x === null ? "sem dados" : x.toFixed(1));

/** What the Orchestrator reads to choose route and agent. Empty until a task is done. */
export function summary(m: Metrics): string {
  if (m.routes.all.tasks === 0) return "";
  const route = (name: keyof Metrics["routes"], label: string) => {
    const g = m.routes[name];
    return g.tasks ? `${label}: ${g.tasks} tasks, ${pct(g.firstProof)} aprovadas na primeira prova, ${num(g.recoveries)} recuperações por task` : null;
  };
  const lines = [route("proven", "Rota provada"), route("direct", "Rota direta"),
    ...m.executors.map((e) => `${e.agent}: ${e.tasks} tasks, ${pct(e.firstProof)} na primeira prova, ${num(e.recoveries)} recuperações por task`)].filter(Boolean);
  return `Resultados até agora:\n${lines.map((l) => `- ${l}`).join("\n")}`;
}
