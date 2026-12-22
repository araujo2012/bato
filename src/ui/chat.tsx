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
      <ul className="list">{data.plan.map((t) => <li key={t.id}><button onClick={() => go({ at: "task", project, task: t.id })}>
        <span className="id">{t.id}</span><strong>{t.title}</strong><span className="muted">{(JSON.parse(t.areas) as string[]).join(", ")}</span><Tag tone={tone(t.state)}>{STATE[t.state]}</Tag>
      </button></li>)}</ul>
      {drafts.length > 0 && <button className="primary" disabled={action.busy || data.working} onClick={() => void action.run(() => api.confirmPlan(project, data.conversation!))}>Confirmar {drafts.length === 1 ? "a task" : `as ${drafts.length} tasks`}</button>}
    </section>}
    <form className="row" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea aria-label="Mensagem" rows={3} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(); }} placeholder="Escreva para o Interlocutor" />
      <button className="primary" disabled={action.busy || !text.trim()}>Enviar</button>
    </form>
    <Problem text={action.error} />
  </>;
}
