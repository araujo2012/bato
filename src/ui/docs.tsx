import { useState } from "react";
import type { DocType } from "../docs/format.ts";
import type { Proposal } from "../docs/proposals.ts";
import { api, useAction, useData } from "./bridge.ts";
import { DOC, lines, ROLE, time } from "./labels.ts";
import { Empty, Field, Problem, Tag } from "./parts.tsx";

export function DocsPage({ project }: { project: string }) {
  const docs = useData(() => api.docs(project), [project]);
  const proposals = useData(() => api.proposals(project), [project]);
  const [open, setOpen] = useState<string>();
  return <>
    <header><h1>{project ? "Documentos" : "Documentos globais"}</h1><p>{project ? "O que os agentes precisam saber e o código não mostra. Fica só neste computador." : "Valem em todos os projetos. Mantenha poucos e curtos."}</p></header>
    {!!proposals.data?.length && <section><h2>Propostas dos agentes</h2>{proposals.data.map((p) => <ProposalCard key={p.id} proposal={p} />)}</section>}
    <section>
      <Problem text={docs.error} />
      {docs.data?.length === 0 && <Empty>Nenhum documento ainda. Eles surgem com o uso.</Empty>}
      <ul className="list">{docs.data?.map((d) => <li key={d.id}>
        <button onClick={() => setOpen(open === d.id ? undefined : d.id)} aria-expanded={open === d.id}><span className="id">{d.id}</span><strong>{d.summary}</strong><span className="muted">{(JSON.parse(d.scope) as string[]).join(", ")}</span><Tag tone={d.status === "suspect" ? "warn" : ""}>{d.status === "suspect" ? "Suspeito" : DOC[d.type]}</Tag></button>
        {open === d.id && <OpenDoc project={project} id={d.id} onGone={() => setOpen(undefined)} />}
      </li>)}</ul>
      {open === "new" ? <NewDoc project={project} onDone={() => setOpen(undefined)} /> : <button className="primary" onClick={() => setOpen("new")}>Novo documento</button>}
    </section>
  </>;
}

function ProposalCard({ proposal: p }: { proposal: Proposal }) {
  const [v, set] = useState({ summary: p.summary, body: p.content });
  const action = useAction();
  const role = p.agent_id;
  const agents = useData(() => api.agents(), []);
  const playbook = p.type === "playbook" ? { role: agents.data?.find((a) => a.id === role)?.role ?? "executor" } : {};
  const decide = (d: Parameters<typeof api.resolveProposal>[2], reason: string) => void action.run(() => api.resolveProposal(p.project_id, p.id, d, reason));
  return <article className="card">
    <p className="muted">{DOC[p.type]}{p.task_id ? `, da ${p.task_id}` : ""}, {time(p.at)}</p>
    {p.decision === "promote_pending" && <p><b>O Curador sugere valer para todos os projetos:</b> {p.reason}</p>}
    <Field label="Resumo"><input value={v.summary} onChange={(e) => set({ ...v, summary: e.target.value })} /></Field>
    <Field label="Texto"><textarea rows={4} value={v.body} onChange={(e) => set({ ...v, body: e.target.value })} /></Field>
    <p><b>Evidência:</b> {p.evidence}</p>
    <Problem text={action.error} />
    <div className="row">
      <button className="primary" disabled={action.busy} onClick={() => decide({ decision: "create", ...v, ...playbook }, "Aprovada pelo usuário")}>Aprovar no projeto</button>
      {["rule", "lesson", "playbook"].includes(p.type) && <button disabled={action.busy} onClick={() => decide({ decision: "promote", ...v, ...playbook }, "Vale para todos os projetos")}>Aprovar para todos</button>}
      <button disabled={action.busy} onClick={() => decide({ decision: "reject" }, "Recusada pelo usuário")}>Recusar</button>
    </div>
  </article>;
}

function OpenDoc({ project, id, onGone }: { project: string; id: string; onGone: () => void }) {
  const { data, error } = useData(() => api.doc(project, id), [project, id]);
  const [draft, setDraft] = useState<{ summary: string; body: string; scope: string }>();
  const action = useAction();
  if (!data) return <Problem text={error} />;
  const { doc, revisions } = data;
  const done = (ok: boolean) => { if (ok) setDraft(undefined); };
  if (draft) return <form className="card" onSubmit={(e) => { e.preventDefault(); void action.run(() => api.updateDoc(project, id, { summary: draft.summary, body: draft.body, scope: lines(draft.scope) })).then(done); }}>
    <Field label="Resumo"><input value={draft.summary} onChange={(e) => setDraft({ ...draft, summary: e.target.value })} /></Field>
    <Field label="Texto"><textarea rows={10} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} /></Field>
    <Field label="Escopo" hint="Um caminho por linha. Em branco vale para tudo"><textarea rows={2} value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value })} /></Field>
    <Problem text={action.error} />
    <div className="row"><button className="primary" disabled={action.busy}>Salvar</button><button type="button" onClick={() => setDraft(undefined)}>Cancelar</button></div>
  </form>;
  return <div className="card">
    <pre className="text">{doc.body}</pre>
    <details><summary>Histórico</summary><ul>{revisions.map((r) => <li key={r.id}>{time(r.at)}: {r.reason} <span className="muted">({r.author === "user" ? "você" : r.author})</span></li>)}</ul></details>
    <Problem text={action.error} />
    <div className="row">
      <button onClick={() => setDraft({ summary: doc.summary, body: doc.body, scope: doc.scope.join("\n") })}>Editar</button>
      <button disabled={action.busy || revisions.length < 2} onClick={() => void action.run(() => api.undoDoc(project, id))}>Desfazer última mudança</button>
      <button className="danger" disabled={action.busy} onClick={() => void action.run(() => api.removeDoc(project, id)).then((ok) => { if (ok) onGone(); })}>Remover</button>
    </div>
  </div>;
}

function NewDoc({ project, onDone }: { project: string; onDone: () => void }) {
  const types = (project ? ["rule", "decision", "module", "lesson", "playbook", "project"] : ["rule", "lesson", "playbook", "preferences"]) as DocType[];
  const [v, set] = useState({ type: types[0]!, summary: "", body: "", scope: "", role: "executor" });
  const action = useAction();
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void action.run(() => api.createDoc(project, { type: v.type, summary: v.summary, body: v.body, scope: lines(v.scope), ...(v.type === "playbook" ? { role: v.role } : {}) })).then((ok) => { if (ok) onDone(); }); }}>
    <Field label="Tipo"><select value={v.type} onChange={(e) => set({ ...v, type: e.target.value as DocType })}>{types.map((t) => <option key={t} value={t}>{DOC[t]}</option>)}</select></Field>
    {v.type === "playbook" && <Field label="Função"><select value={v.role} onChange={(e) => set({ ...v, role: e.target.value })}>{Object.entries(ROLE).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select></Field>}
    <Field label="Resumo" hint="Uma linha, que permita decidir se vale abrir"><input value={v.summary} onChange={(e) => set({ ...v, summary: e.target.value })} autoFocus /></Field>
    <Field label="Texto"><textarea rows={6} value={v.body} onChange={(e) => set({ ...v, body: e.target.value })} /></Field>
    <Field label="Escopo" hint="Um caminho por linha. Em branco vale para tudo"><textarea rows={2} value={v.scope} onChange={(e) => set({ ...v, scope: e.target.value })} /></Field>
    <Problem text={action.error} />
    <div className="row"><button className="primary" disabled={action.busy}>Criar</button><button type="button" onClick={onDone}>Cancelar</button></div>
  </form>;
}
