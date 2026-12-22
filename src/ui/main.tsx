import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { AccountsPage } from "./accounts.tsx";
import { AgentsPage } from "./agents.tsx";
import { api, bridge, useAction, useData } from "./bridge.ts";
import { ChatPage } from "./chat.tsx";
import { DocsPage } from "./docs.tsx";
import { PRIORITY } from "./labels.ts";
import { Empty, Field, Problem, Tag } from "./parts.tsx";
import { ProjectPage } from "./project.tsx";
import { Requests } from "./requests.tsx";
import { TaskPage } from "./task.tsx";
import "./style.css";

export type Page =
  | { at: "home" } | { at: "accounts" } | { at: "agents" } | { at: "global-docs" }
  | { at: "project"; project: string } | { at: "chat"; project: string } | { at: "docs"; project: string } | { at: "task"; project: string; task: string };

function App() {
  const [page, go] = useState<Page>({ at: "home" });
  const { data, error } = useData(() => api.overview(), []);
  if (!data) return <main className="page"><Problem text={error} /></main>;
  const current = "project" in page ? data.projects.find((p) => p.id === page.project) : undefined;
  const item = (target: Page, label: string, extra?: number) => (
    <button className={JSON.stringify(target) === JSON.stringify(page) || ("project" in target && "project" in page && target.project === page.project && target.at === "project" && page.at === "task") ? "current" : ""} onClick={() => go(target)}>
      <span>{label}</span>{extra ? <b>{extra}</b> : null}
    </button>
  );
  return (
    <>
      <nav>
        <h1>Bato</h1>
        {item({ at: "home" }, "Geral", data.requests.length)}
        <h2>Projetos</h2>
        {data.projects.map((p) => <div key={p.id}>
          {item({ at: "project", project: p.id }, p.name, data.requests.filter((r) => r.project_id === p.id).length)}
          {current?.id === p.id && <div className="sub">{item({ at: "chat", project: p.id }, "Conversa")}{item({ at: "docs", project: p.id }, "Documentos")}</div>}
        </div>)}
        <h2>Configuração</h2>
        {item({ at: "agents" }, "Agentes")}
        {item({ at: "accounts" }, "Contas", data.accounts.filter((a) => a.status !== "ok").length)}
        {item({ at: "global-docs" }, "Documentos globais")}
      </nav>
      <main className="page">
        {page.at === "home" && <Home data={data} go={go} />}
        {page.at === "accounts" && <AccountsPage accounts={data.accounts} />}
        {page.at === "agents" && <AgentsPage accounts={data.accounts} projects={data.projects} go={go} />}
        {page.at === "global-docs" && <DocsPage key="global" project="" />}
        {page.at === "chat" && <ChatPage key={page.project} project={page.project} go={go} />}
        {page.at === "docs" && <DocsPage key={page.project} project={page.project} />}
        {page.at === "project" && current && <ProjectPage key={current.id} project={current} accounts={data.accounts} requests={data.requests} go={go} />}
        {page.at === "task" && current && <TaskPage key={page.task} project={current} task={page.task} go={go} />}
      </main>
    </>
  );
}

function Home({ data, go }: { data: Awaited<ReturnType<typeof api.overview>>; go: (p: Page) => void }) {
  return <>
    <header className="row spread"><div><h1>Geral</h1><p>{data.slots.max - data.slots.free} de {data.slots.max} vagas em uso</p></div>{!data.halted && <StopAll />}</header>
    {data.halted && <Halted />}
    {data.waiting.map((name) => <p key={name} className="card">{name} tem tasks prontas, mas espera uma vaga há mais de 30 minutos. Aumente as vagas ou a prioridade dele em Ajustes.</p>)}
    <Requests requests={data.requests} go={go} />
    <section>
      <h2>Projetos</h2>
      {data.projects.length === 0 && <Empty>Comece adicionando um repositório Git que já está neste computador.</Empty>}
      <ul className="list">{data.projects.map((p) => (
        <li key={p.id}><button onClick={() => go({ at: "project", project: p.id })}>
          <strong>{p.name}</strong><span className="muted">{p.active} em andamento, {p.ready} prontas</span><Tag>{PRIORITY[p.priority]}</Tag>
        </button></li>
      ))}</ul>
      <AddProject onAdded={(id) => go({ at: "project", project: id })} />
    </section>
  </>;
}

function StopAll() {
  const [sure, setSure] = useState(false);
  const action = useAction();
  if (!sure) return <button onClick={() => setSure(true)}>Parar todos os agentes</button>;
  return <div className="row"><span>Parar todos agora?</span><button className="danger" disabled={action.busy} onClick={() => void action.run(() => api.stopAll()).then(() => setSure(false))}>Parar todos</button><button onClick={() => setSure(false)}>Voltar</button><Problem text={action.error} /></div>;
}

function Halted() {
  const action = useAction();
  return <section className="card row spread">
    <p>Você parou todos os agentes. Nada começa até você retomar, e cada um continua de onde parou.</p>
    <Problem text={action.error} />
    <button className="primary" disabled={action.busy} onClick={() => void action.run(() => api.resumeAll())}>Retomar os agentes</button>
  </section>;
}

function AddProject({ onAdded }: { onAdded: (id: string) => void }) {
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const action = useAction();
  const pick = async () => {
    const folder = await bridge.pickFolder();
    if (folder) { setPath(folder); setName(folder.split(/[\\/]/).filter(Boolean).at(-1) ?? ""); }
  };
  if (!path) return <button className="primary" onClick={() => void pick()}>Adicionar projeto</button>;
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void action.run(async () => onAdded(await api.addProject({ name, path }))); }}>
    <p className="path">{path}</p>
    <Field label="Nome"><input value={name} onChange={(e) => setName(e.target.value)} autoFocus /></Field>
    <Problem text={action.error} />
    <div className="row"><button className="primary" disabled={action.busy}>Adicionar</button><button type="button" onClick={() => setPath("")}>Cancelar</button></div>
  </form>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
