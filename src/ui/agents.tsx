import { useState } from "react";
import type { Account, Project } from "../core/types.ts";
import { api, useAction, useData } from "./bridge.ts";
import { ROLE } from "./labels.ts";
import type { Page } from "./main.tsx";
import { Checks, Empty, Field, Problem } from "./parts.tsx";

type AgentRow = Awaited<ReturnType<typeof api.agents>>[number];

export function AgentsPage({ accounts, projects, go }: { accounts: Account[]; projects: Project[]; go: (p: Page) => void }) {
  const { data, error } = useData(() => api.agents(), []);
  const [editing, setEditing] = useState<string>();
  const names = new Map(projects.map((p) => [p.id, p.name]));
  if (accounts.length === 0) return <><header><h1>Agentes</h1></header><Empty>Um agente usa uma conta. Crie a primeira conta para continuar.</Empty><button className="primary" onClick={() => go({ at: "accounts" })}>Criar conta</button></>;
  return <>
    <header><h1>Agentes</h1><p>Um agente é um perfil: função, conta e modelo. Ele só ocupa uma vaga enquanto trabalha.</p></header>
    <Problem text={error} />
    <ul className="list">{data?.map((a) => <li key={a.id}>
      <button onClick={() => setEditing(editing === a.id ? undefined : a.id)} aria-expanded={editing === a.id}>
        <strong>{a.name}</strong><span className="muted">{ROLE[a.role] ?? a.role}, {a.account}{a.model ? `, ${a.model}` : ""}</span>
        <span className="muted">{(JSON.parse(a.projects) as string[]).map((p) => names.get(p)).join(", ") || "sem projeto"}</span>
      </button>
      {editing === a.id && <Edit agent={a} accounts={accounts} projects={projects} onDone={() => setEditing(undefined)} />}
    </li>)}</ul>
    {data?.length === 0 && <Empty>Nenhum agente ainda. Você pode criar os seis padrões de uma vez na página de um projeto.</Empty>}
    {editing === "new" ? <Edit accounts={accounts} projects={projects} onDone={() => setEditing(undefined)} /> : <button className="primary" onClick={() => setEditing("new")}>Novo agente</button>}
  </>;
}

function Edit({ agent, accounts, projects, onDone }: { agent?: AgentRow; accounts: Account[]; projects: Project[]; onDone: () => void }) {
  const [v, set] = useState({
    name: agent?.name ?? "", role: agent?.role ?? "executor", accountId: agent?.account_id ?? accounts[0]!.id, model: agent?.model ?? "",
    instructions: agent?.instructions ?? "", projects: agent ? (JSON.parse(agent.projects) as string[]) : [],
  });
  const action = useAction();
  const save = () => action.run(async () => {
    const id = agent?.id ?? await api.addAgent(v);
    await api.updateAgent(id, v);
  }).then((ok) => { if (ok) onDone(); });
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <Field label="Nome"><input value={v.name} onChange={(e) => set({ ...v, name: e.target.value })} autoFocus /></Field>
    {!agent && <Field label="Função" hint="Escolha uma das seis ou escreva uma nova"><input list="roles" value={v.role} onChange={(e) => set({ ...v, role: e.target.value })} /><datalist id="roles">{Object.entries(ROLE).map(([id, n]) => <option key={id} value={id}>{n}</option>)}</datalist></Field>}
    <Field label="Conta"><select value={v.accountId} onChange={(e) => set({ ...v, accountId: e.target.value })}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
    <Field label="Modelo" hint="Em branco usa o padrão da conta"><input value={v.model} onChange={(e) => set({ ...v, model: e.target.value })} placeholder="opus, sonnet, haiku…" /></Field>
    <Field label="Instruções próprias" hint="Em branco usa as instruções padrão da função"><textarea rows={5} value={v.instructions} onChange={(e) => set({ ...v, instructions: e.target.value })} /></Field>
    <fieldset><legend>Projetos</legend><Checks options={projects} value={v.projects} onChange={(p) => set({ ...v, projects: p })} /></fieldset>
    <Problem text={action.error} />
    <div className="row"><button className="primary" disabled={action.busy}>Salvar</button><button type="button" onClick={onDone}>Cancelar</button></div>
  </form>;
}
