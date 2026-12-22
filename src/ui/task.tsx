import { useEffect, useRef, useState } from "react";
import type { Project } from "../core/types.ts";
import { api, useAction, useData } from "./bridge.ts";
import { ACTIVITY, EVENT, GATE, STATE, time } from "./labels.ts";
import type { Page } from "./main.tsx";
import { Empty, Field, Problem, Tag, tone } from "./parts.tsx";
import { Requests } from "./requests.tsx";

const TABS = { live: "Ao vivo", contract: "Contrato", journal: "Diário", diff: "Mudanças", history: "Histórico", proofs: "Provas" } as const;

export function TaskPage({ project, task: id, go }: { project: Project; task: string; go: (p: Page) => void }) {
  const { data, error } = useData(() => api.task(project.id, id), [project.id, id]);
  const [tab, setTab] = useState<keyof typeof TABS>("contract");
  const [sure, setSure] = useState(false);
  const action = useAction();
  if (!data) return <Problem text={error} />;
  const { task, sessions } = data;
  const holder = sessions.find((s) => s.id === task.holder_session);
  const over = task.state === "done" || task.state === "cancelled";
  return <>
    <button className="back" onClick={() => go({ at: "project", project: project.id })}>← {project.name}</button>
    <header className="row spread">
      <div><h1><span className="id">{task.id}</span> {task.title}</h1><p>{task.gate && task.state !== "blocked" ? `Em instantes: ${GATE[task.gate]}` : holder && task.holder_kind === "session" ? `Com ${holder.agent}, ${ACTIVITY[holder.activity]}` : null}</p>{task.pr && <p><a href={task.pr} target="_blank" rel="noreferrer">Ver o pull request</a></p>}</div>
      <Tag tone={tone(task.state)}>{STATE[task.state]}</Tag>
    </header>
    <Requests requests={data.requests} go={go} />
    {task.state === "draft" && <section className="card"><p>Confira o contrato. Depois da confirmação, a task pode começar.</p><button className="primary" disabled={action.busy} onClick={() => void action.run(() => api.confirmTask(project.id, id))}>Confirmar plano</button></section>}
    {task.state === "ready" && <Start project={project} task={id} />}
    <Controls project={project.id} task={task} />
    <Problem text={action.error} />
    <div className="tabs" role="tablist">{Object.entries(TABS).map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k as keyof typeof TABS)}>{label}</button>)}</div>
    {tab === "live" && <Live project={project.id} sessions={sessions} />}
    {tab === "contract" && <pre className="text">{data.contract || "Sem contrato."}</pre>}
    {tab === "journal" && (data.journal ? <pre className="text">{data.journal}</pre> : <Empty>O Executor ainda não escreveu no diário.</Empty>)}
    {tab === "diff" && <Diff project={project.id} task={id} at={task.last_commit} />}
    {tab === "history" && <ol className="history">{data.history.map((h) => {
      const c = JSON.parse(h.content) as Record<string, unknown>;
      return <li key={h.id}><p><b>{h.sender ?? (h.type === "return" ? "Bato" : "Você")}</b> {EVENT[h.type]} {h.receiver && h.receiver !== h.sender ? <b>{h.receiver}</b> : null} <span className="muted">{time(h.at)}</span></p>{["reason", "question", "answer"].map((k) => typeof c[k] === "string" && <p key={k} className="quote">{c[k] as string}</p>)}</li>;
    })}</ol>}
    {tab === "proofs" && data.validation && <details className="card"><summary>Validações: {data.validation.ok ? "passaram" : "falharam"} <code>{data.validation.commit_sha.slice(0, 10)}</code></summary><pre className="text">{data.validation.output}</pre></details>}
    {tab === "proofs" && (data.proofs.length ? data.proofs.map((p) => <article key={p.id} className="card"><p><Tag tone={p.approved ? "good" : "warn"}>{p.approved ? "Aprovada" : "Reprovada"}</Tag> <code>{p.commit_sha.slice(0, 10)}</code> <span className="muted">{time(p.at)}</span></p><pre className="text">{p.evidence}</pre></article>) : <Empty>Nenhuma prova ainda.</Empty>)}
    {!over && <footer className="row">{sure ? <><span>Cancelar para sempre?</span><button className="danger" disabled={action.busy} onClick={() => void action.run(() => api.cancelTask(project.id, id)).then(() => setSure(false))}>Cancelar a task</button><button onClick={() => setSure(false)}>Voltar</button></> : <button onClick={() => setSure(true)}>Cancelar task</button>}</footer>}
  </>;
}

/** The user stops a task, or takes the baton to change the files directly, and gives it back. */
function Controls({ project, task }: { project: string; task: { id: string; state: string; holder_kind: string | null; paused: number; worktree: string | null } }) {
  const action = useAction();
  const [note, setNote] = useState("");
  if (task.paused === 2) return <section className="card">
    <h2>Você está com o bastão</h2>
    <p>Os agentes desta task estão parados. Mude os arquivos desta pasta no seu editor e devolva o bastão quando terminar:</p>
    <p className="path">{task.worktree}</p>
    <Field label="O que você fez (o agente lê antes de continuar)"><textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} /></Field>
    <Problem text={action.error} />
    <button className="primary" disabled={action.busy} onClick={() => void action.run(() => api.resumeTask(project, task.id, note))}>Devolver o bastão</button>
  </section>;
  if (task.paused === 1) return <section className="card row spread">
    <p>Você pausou esta task. O agente com o bastão continua quando você retomar.</p>
    <Problem text={action.error} />
    <button className="primary" disabled={action.busy} onClick={() => void action.run(() => api.resumeTask(project, task.id))}>Retomar</button>
  </section>;
  if (!["active", "awaiting_merge"].includes(task.state) || task.holder_kind !== "session") return null;
  return <div className="row">
    <button disabled={action.busy} onClick={() => void action.run(() => api.pauseTask(project, task.id))}>Pausar</button>
    {task.worktree && <button disabled={action.busy} onClick={() => void action.run(() => api.takeTask(project, task.id))}>Assumir o bastão</button>}
    <Problem text={action.error} />
  </div>;
}

function Start({ project, task }: { project: Project; task: string }) {
  const agents = useData(() => api.agents(), []);
  const mine = (role: string) => agents.data?.filter((a) => a.role === role && (JSON.parse(a.projects) as string[]).includes(project.id)) ?? [];
  const [route, setRoute] = useState<"proven" | "direct">("proven");
  const [covered, setCovered] = useState<"existing_tests" | "text_only">("existing_tests");
  const [chosen, choose] = useState<Record<string, string>>({});
  const action = useAction();
  const roles = route === "proven" ? ["prover", "executor", "guardian"] : ["executor", "guardian"];
  const agent = (role: string) => chosen[role] ?? mine(role)[0]?.id ?? "";
  const go = () => action.run(() => api.startTask(project.id, task, { route, executor: agent("executor"), guardian: agent("guardian"), ...(route === "proven" ? { prover: agent("prover") } : { coveredBy: covered }) }));
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void go(); }}>
    <h2>Iniciar</h2>
    <Field label="Rota"><select value={route} onChange={(e) => setRoute(e.target.value as "proven" | "direct")}><option value="proven">Provada: outro agente escreve os testes e tenta quebrar</option><option value="direct">Direta: mudança simples</option></select></Field>
    {route === "direct" && <Field label="Por que não precisa de teste novo"><select value={covered} onChange={(e) => setCovered(e.target.value as "existing_tests" | "text_only")}><option value="existing_tests">Os testes existentes já cobrem</option><option value="text_only">Só muda texto ou documentação</option></select></Field>}
    <div className="grid">{roles.map((r) => <Field key={r} label={{ prover: "Provador", executor: "Executor", guardian: "Guardião" }[r]!}><select value={agent(r)} onChange={(e) => choose({ ...chosen, [r]: e.target.value })}>{mine(r).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>)}</div>
    <Problem text={action.error} />
    <button className="primary" disabled={action.busy || roles.some((r) => !agent(r))}>Iniciar task</button>
  </form>;
}

function Diff({ project, task, at }: { project: string; task: string; at: string | null }) {
  const { data, error } = useData(() => api.diff(project, task), [project, task, at]);
  if (error) return <Problem text={error} />;
  if (!data) return <Empty>{data === "" ? "Nenhuma mudança entregue ainda." : "Carregando…"}</Empty>;
  return <pre className="diff">{data.split("\n").map((l, i) => <span key={i} className={/^(diff|index|---|\+\+\+)/.test(l) ? "file" : l.startsWith("@@") ? "at" : l.startsWith("+") ? "plus" : l.startsWith("-") ? "minus" : ""}>{l}{"\n"}</span>)}</pre>;
}

function Live({ project, sessions }: { project: string; sessions: { id: string; agent: string; activity: string; turn_active: number }[] }) {
  const [chosen, choose] = useState<string>();
  const current = sessions.find((s) => s.id === chosen) ?? sessions.find((s) => s.turn_active) ?? sessions.at(-1);
  const { data } = useData(() => (current ? api.live(project, current.id) : Promise.resolve([])), [project, current?.id]);
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => { if (pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [data]);
  if (!current) return <Empty>A task ainda não começou.</Empty>;
  return <>
    <div className="row">{sessions.map((s) => <button key={s.id} aria-pressed={s.id === current.id} onClick={() => choose(s.id)}>{s.agent} <Tag tone={tone(s.activity)}>{ACTIVITY[s.activity]}</Tag></button>)}</div>
    <div className="live" ref={box} onScroll={(e) => { const b = e.currentTarget; pinned.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40; }}>
      {data?.map((e, i) => <div key={i} className={e.kind}>{e.text}</div>)}
      {data?.length === 0 && <Empty>Nada para mostrar ainda.</Empty>}
    </div>
  </>;
}
