import { useState } from "react";
import type { HumanRequest } from "../api.ts";
import { api, useAction } from "./bridge.ts";
import { time } from "./labels.ts";
import type { Page } from "./main.tsx";
import { Problem } from "./parts.tsx";

/** What waits for the user. Notices about accounts are solved in the accounts page. */
export function Requests({ requests, go }: { requests: HumanRequest[]; go: (p: Page) => void }) {
  if (requests.length === 0) return null;
  return <section><h2>Precisa de você</h2>{requests.map((r) => <Request key={r.id} request={r} go={go} />)}</section>;
}

function Request({ request: r, go }: { request: HumanRequest; go: (p: Page) => void }) {
  const [text, setText] = useState("");
  const action = useAction();
  const options = JSON.parse(r.options) as string[];
  const answer = (value: string) => void action.run(() => api.answer(r.id, value));
  return <article className="card ask">
    <p className="muted">{r.task_id ?? "Aviso"}, {time(r.at)}</p>
    <p className="question">{r.question}</p>
    {r.account_id ? <button onClick={() => go({ at: "accounts" })}>Ver contas</button>
      : !r.task_id ? <button disabled={action.busy} onClick={() => answer("Entendi")}>Entendi</button>
        : <>
          {options.length > 0 && <div className="row">{options.map((o) => <button key={o} disabled={action.busy} onClick={() => answer(o)}>{o}</button>)}</div>}
          <form className="row" onSubmit={(e) => { e.preventDefault(); answer(text); }}>
            <input aria-label="Sua resposta" placeholder="Sua resposta" value={text} onChange={(e) => setText(e.target.value)} />
            <button className="primary" disabled={action.busy || !text.trim()}>Responder</button>
          </form>
        </>}
    <Problem text={action.error} />
  </article>;
}
