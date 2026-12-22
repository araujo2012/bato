import { useState } from "react";
import type { HumanRequest } from "../api.ts";
import type { Account, Priority, Project } from "../core/types.ts";
import { api, useAction, useData } from "./bridge.ts";
import { ACTIVITY, DECISION, GATE, lines, MODE, OBSTACLE, PRIORITY, ROLE, STATE, time } from "./labels.ts";
import type { Page } from "./main.tsx";
import { Checks, Empty, Field, Problem, Tag, tone } from "./parts.tsx";
import { Requests } from "./requests.tsx";

const NEEDED = ["executor", "guardian"];

export function ProjectPage({ project, accounts, requests, go }: { project: Project; accounts: Account[]; requests: HumanRequest[]; go: (p: Page) => void }) {
  const tasks = useData(() => api.tasks(project.id), [project.id]);
  const agents = useData(() => api.agents(), []);
  const [creating, setCreating] = useState(false);
  const [settings, setSettings] = useState(false);
  const roles = new Set(agents.data?.filter((a) => (JSON.parse(a.projects) as string[]).includes(project.id)).map((a) => a.role));
  const list = tasks.data ?? [];
  return <>
    <header className="row spread"><div><h1>{project.name}</h1><p className="path">{project.path}</p></div><button onClick={() => setSettings(!settings)} aria-expanded={settings}>Ajustes</button></header>
    {settings && <Settings project={project} onDone={() => setSettings(false)} />}
    <Requests requests={requests.filter((r) => r.project_id === project.id)} go={go} />
    {agents.data && !NEEDED.every((r) => roles.has(r)) && <Setup project={project} accounts={accounts} go={go} />}
    <section>
      <div className="row spread"><h2>Tasks</h2>{!creating && <button className="primary" onClick={() => setCreating(true)}>Nova task</button>}</div>
      <Problem text={tasks.error} />
      {creating && <NewTask project={project} tasks={list} onDone={(id) => { setCreating(false); if (id) go({ at: "task", project: project.id, task: id }); }} />}
      {tasks.data?.length === 0 && !creating && <Empty>Nenhuma task ainda.</Empty>}
      <ul className="list">{list.map((t) => <li key={t.id}><button onClick={() => go({ at: "task", project: project.id, task: t.id })}>
        <span className="id">{t.id}</span><strong>{t.title}</strong>
        <span className="muted">
          {["active", "awaiting_merge"].includes(t.state) && t.holder ? (t.gate ? GATE[t.gate] : `${t.holder.agent}, ${ACTIVITY[t.holder.activity]}`) : t.obstacles.map((o) => OBSTACLE[o]).join(", ")}
        </span>
        <Tag tone={tone(t.state)}>{STATE[t.state]}</Tag>
      </button></li>)}</ul>
    </section>
    <Orchestrator project={project.id} />
    <Main project={project.id} />
    <Metrics project={project.id} />
  </>;
}

const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
const num = (x: number | null, unit = "") => (x === null ? "—" : `${x.toFixed(1).replace(".", ",")}${unit}`);

/** How the work is going, to keep the routes and documents that help. */
function Metrics({ project }: { project: string }) {
  const { data: m } = useData(() => api.metrics(project), [project]);
  if (!m) return null;
  const routes = [["all", "Todas"], ["proven", "Rota provada"], ["direct", "Rota direta"]] as const;
  return <section>
    <h2>Resultados</h2>
    {m.routes.all.tasks === 0 ? <Empty>Os números aparecem quando a primeira task terminar.</Empty> : <table className="table">
      <thead><tr><th></th><th>Tasks</th><th>Aprovadas na 1ª prova</th><th>Trocas de bastão</th><th>Recuperações</th><th>Perguntas a você</th><th>Até o merge</th></tr></thead>
      <tbody>{routes.map(([k, label]) => { const g = m.routes[k]; return <tr key={k}><th>{label}</th><td>{g.tasks}</td><td>{pct(g.firstProof)}</td><td>{num(g.passes)}</td><td>{num(g.recoveries)}</td><td>{num(g.humans)}</td><td>{num(g.mergeMinutes, " min")}</td></tr>; })}</tbody>
    </table>}
    <ul className="plain">
      <li>Conflitos por merge: {num(m.conflictsPerMerge)}. Paradas: {m.stalled}, das quais {m.falseAlarms} eram só silêncio. Falhas do programa: {m.crashes}.</li>
      <li>Documentos entregues: {m.docs.delivered}, abertos pelos agentes: {m.docs.opened}, marcados como suspeitos: {m.docs.suspect}.</li>
      <li>Propostas aceitas: {m.proposals.accepted}, recusadas: {m.proposals.rejected}.{m.proposals.curatorCost ? ` Custo do Curador: US$ ${m.proposals.curatorCost.toFixed(2)}.` : ""}</li>
      {m.usage.map((u) => <li key={`${u.role}${u.model}`}>{ROLE[u.role] ?? u.role} ({u.model}): {u.turns} turnos, {u.input.toLocaleString("pt-BR")} tokens lidos, {u.output.toLocaleString("pt-BR")} escritos{u.cost ? `, US$ ${u.cost.toFixed(2)}` : ""}</li>)}
    </ul>
    <p className="muted">Falhas descobertas depois do merge ainda não são medidas.</p>
  </section>;
}

/** Why the Orchestrator did what it did. */
function Orchestrator({ project }: { project: string }) {
  const { data } = useData(() => api.decisions(project), [project]);
  const action = useAction();
  return <section>
    <div className="row spread"><h2>Orquestrador</h2><button disabled={action.busy} onClick={() => void action.run(() => api.wakeOrchestrator(project))}>Revisar o projeto agora</button></div>
    <Problem text={action.error} />
    {data?.length === 0 && <Empty>Ele age quando algo muda: uma task fica pronta, termina ou para.</Empty>}
    <ul className="plain">{data?.map((d) => <li key={d.id}><span className="muted">{time(d.at)}</span> {d.task_id} {DECISION[d.decision.split(":")[0]!] ?? d.decision}: {d.reason}</li>)}</ul>
  </section>;
}

function Main({ project }: { project: string }) {
  const { data } = useData(() => api.mainState(project), [project]);
  const action = useAction();
  return <section>
    <div className="row spread"><h2>Main</h2><button disabled={action.busy} onClick={() => void action.run(() => api.checkMain(project))}>{action.busy ? "Conferindo…" : "Conferir agora"}</button></div>
    <Problem text={action.error} />
    <pre className="text">{data?.replace(/^### /gm, "")}</pre>
  </section>;
}

function Setup({ project, accounts, go }: { project: Project; accounts: Account[]; go: (p: Page) => void }) {
  const [account, setAccount] = useState(accounts[0]?.id ?? "");
  const action = useAction();
  if (accounts.length === 0) return <section className="card"><h2>Falta uma conta</h2><p>Os agentes trabalham com a sua conta do Claude Code.</p><button className="primary" onClick={() => go({ at: "accounts" })}>Criar conta</button></section>;
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void action.run(() => api.addStandardAgents(project.id, account || accounts[0]!.id)); }}>
    <h2>Faltam agentes neste projeto</h2>
    <Field label="Conta dos agentes" hint="Depois você pode mudar a conta e o modelo de cada um"><select value={account} onChange={(e) => setAccount(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
    <Problem text={action.error} />
    <button className="primary" disabled={action.busy}>Criar os agentes padrão</button>
  </form>;
}

function Settings({ project, onDone }: { project: Project; onDone: () => void }) {
  const [v, set] = useState({ priority: project.priority, max: project.max_parallel, commands: (JSON.parse(project.validation_commands) as string[]).join("\n"), stack: (JSON.parse(project.stack) as string[]).join(", "),
    prepare: project.prepare_command, tests: (JSON.parse(project.test_patterns) as string[]).join("\n"), sandbox: project.sandbox_commands === 1, mode: project.guardian_mode });
  const action = useAction();
  const save = () => action.run(() => api.updateProject(project.id, { priority: v.priority, maxParallel: v.max, validationCommands: lines(v.commands), stack: v.stack.split(",").map((s) => s.trim()).filter(Boolean), prepareCommand: v.prepare, testPatterns: lines(v.tests), sandboxCommands: v.sandbox, guardianMode: v.mode })).then((ok) => { if (ok) onDone(); });
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <Field label="Prioridade"><select value={v.priority} onChange={(e) => set({ ...v, priority: e.target.value as Priority })}>{Object.entries(PRIORITY).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select></Field>
    <Field label="Quem aprova os merges"><select value={v.mode} onChange={(e) => set({ ...v, mode: e.target.value as Project["guardian_mode"] })}>{Object.entries(MODE).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select></Field>
    <Field label="Tasks em paralelo"><input type="number" min={1} max={20} value={v.max} onChange={(e) => set({ ...v, max: Number(e.target.value) })} /></Field>
    <Field label="Comando de preparação" hint="Roda uma vez na pasta de cada task, como npm ci"><input value={v.prepare} onChange={(e) => set({ ...v, prepare: e.target.value })} /></Field>
    <Field label="Comandos de validação" hint="Um por linha, como npm test"><textarea rows={3} value={v.commands} onChange={(e) => set({ ...v, commands: e.target.value })} /></Field>
    <Field label="Tecnologias" hint="Separadas por vírgula. Definem quais regras globais valem aqui"><input value={v.stack} onChange={(e) => set({ ...v, stack: e.target.value })} placeholder="typescript, react" /></Field>
    <Field label="Arquivos de teste" hint="Um padrão por linha. O Provador só altera estes, e o Executor não altera os do Provador"><textarea rows={4} value={v.tests} onChange={(e) => set({ ...v, tests: e.target.value })} /></Field>
    <label className="check"><input type="checkbox" checked={v.sandbox} onChange={(e) => set({ ...v, sandbox: e.target.checked })} /> Rodar os comandos em área protegida: só escrevem na pasta da task e só acessam os repositórios de pacotes (macOS)</label>
    <Problem text={action.error} />
    <div className="row"><button className="primary" disabled={action.busy}>Salvar</button><button type="button" onClick={onDone}>Cancelar</button></div>
  </form>;
}

function NewTask({ project, tasks, onDone }: { project: Project; tasks: { id: string; title: string; state: string }[]; onDone: (id?: string) => void }) {
  const [v, set] = useState({ title: "", objective: "", why: "", criteria: "", limits: "", areas: "", assumptions: "", dependsOn: [] as string[] });
  const action = useAction();
  const area = (key: "objective" | "why" | "criteria" | "limits" | "areas" | "assumptions", label: string, hint?: string, rows = 3) => (
    <Field label={label} {...(hint ? { hint } : {})}><textarea rows={rows} value={v[key]} onChange={(e) => set({ ...v, [key]: e.target.value })} /></Field>
  );
  const save = () => action.run(async () => onDone(await api.createTask(project.id, {
    title: v.title, areas: lines(v.areas), dependsOn: v.dependsOn,
    contract: { objective: v.objective, why: v.why, criteria: lines(v.criteria), limits: lines(v.limits), assumptions: lines(v.assumptions) },
  })));
  const open = tasks.filter((t) => t.state !== "cancelled" && t.state !== "done");
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <Field label="Título"><input value={v.title} onChange={(e) => set({ ...v, title: e.target.value })} autoFocus /></Field>
    {area("objective", "Objetivo", undefined, 2)}{area("why", "Por quê", undefined, 2)}
    {area("criteria", "Critérios de aceite", "Um por linha. Cada um deve poder ser provado verdadeiro ou falso")}
    {area("areas", "Áreas previstas", "Um caminho por linha, como src/auth/**")}
    {area("limits", "Limites", "O que não fazer. Um por linha", 2)}{area("assumptions", "Suposições", "Uma por linha", 2)}
    {open.length > 0 && <fieldset><legend>Depende de</legend><Checks options={open.map((t) => ({ id: t.id, name: `${t.id} ${t.title}` }))} value={v.dependsOn} onChange={(d) => set({ ...v, dependsOn: d })} /></fieldset>}
    <Problem text={action.error} />
    <div className="row"><button className="primary" disabled={action.busy}>Criar rascunho</button><button type="button" onClick={() => onDone()}>Cancelar</button></div>
  </form>;
}
