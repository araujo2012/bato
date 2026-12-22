import { useState } from "react";
import { api, useAction, useData } from "./bridge.ts";
import { STATE, time } from "./labels.ts";
import type { Page } from "./main.tsx";
import { Empty, Problem, Tag, tone } from "./parts.tsx";

/** Talking with the Interlocutor: the idea becomes a plan, and the plan becomes tasks when the user confirms it. */
export function ChatPage({ project, go }: { project: string; go: (p: Page) => void }) {
  const { data, error } = useData(() => api.chat(project), [project]);
  const [text, setText] = useState("");
  const action = useAction();
  const send = () => void action.run(() => api.say(project, text)).then((ok) => { if (ok) setText(""); });
  const drafts = data?.plan.filter((t) => t.state === "draft") ?? [];
  return <>
    <header className="row spread">
      <div><h1>Conversa</h1><p>Conte o que você quer. O Interlocutor transforma a ideia em tasks, e elas só começam quando você confirmar.</p></div>
      {data?.conversation && <button disabled={action.busy} onClick={() => void action.run(() => api.newConversation(project))}>Nova conversa</button>}
    </header>
    <Problem text={error} />
    <section className="chat">
      {data?.messages.length === 0 && <Empty>Por exemplo: “Quero que os relatórios possam ser exportados em CSV”.</Empty>}
      {data?.messages.map((m) => <p key={m.id} className={`bubble ${m.author}`}><span className="muted">{m.author === "user" ? "Você" : "Interlocutor"}, {time(m.at)}</span>{m.text}</p>)}
      {data?.working && <p className="muted">O Interlocutor está trabalhando…</p>}
    </section>
    {!!data?.plan.length && <section>
      <h2>Plano</h2>
      <ul className="list">{data.plan.map((t) => <li key={t.id}><button onClick={() => go({ at: "task", project: t.project_id, task: t.id })}>
        <span className="id">{t.id}</span><strong>{t.title}</strong>{t.project_id !== project && <Tag>{data.others.find((o) => o.id === t.project_id)?.name ?? t.project_id}</Tag>}<span className="muted">{(JSON.parse(t.areas) as string[]).join(", ")}</span><Tag tone={tone(t.state)}>{STATE[t.state]}</Tag>
      </button></li>)}</ul>
      {drafts.length > 0 && <button className="primary" disabled={action.busy || data.working} onClick={() => void action.run(() => api.confirmPlan(project, data.conversation!))}>Confirmar {drafts.length === 1 ? "a task" : `as ${drafts.length} tasks`}</button>}
    </section>}
    <form className="row" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea aria-label="Mensagem" rows={3} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); }} placeholder="Escreva para o Interlocutor" />
      <button className="primary" disabled={action.busy || !text.trim()}>Enviar</button>
    </form>
    <Problem text={action.error} />
    <Others project={project} allowed={data?.allowed ?? []} others={data?.others ?? []} />
  </>;
}

/** For work that spans two projects, the user lets this conversation create tasks in the other one too. */
function Others({ project, allowed, others }: { project: string; allowed: string[]; others: { id: string; name: string }[] }) {
  const [chosen, choose] = useState("");
  const action = useAction();
  const left = others.filter((o) => !allowed.includes(o.id));
  if (others.length === 0) return null;
  return <section>
    <h2>Outros projetos</h2>
    <p className="muted">{allowed.length ? `Esta conversa também cria tasks em: ${allowed.map((id) => others.find((o) => o.id === id)?.name ?? id).join(", ")}.` : "Se o pedido envolve outro projeto, como um backend e o app que o usa, autorize-o aqui. Cada projeto faz o seu merge."}</p>
    {left.length > 0 && <form className="row" onSubmit={(e) => { e.preventDefault(); void action.run(() => api.allowProject(project, chosen || left[0]!.id)); }}>
      <select aria-label="Projeto" value={chosen || left[0]!.id} onChange={(e) => choose(e.target.value)}>{left.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>
      <button disabled={action.busy}>Autorizar nesta conversa</button>
    </form>}
    <Problem text={action.error} />
  </section>;
}
