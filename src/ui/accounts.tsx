import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import type { Account } from "../core/types.ts";
import { api, bridge, unwrap, useAction } from "./bridge.ts";
import { ACCOUNT } from "./labels.ts";
import { Empty, Field, Problem, Tag, tone } from "./parts.tsx";

const CLI: Record<string, string> = { claude: "Claude Code", codex: "Codex" };

export function AccountsPage({ accounts }: { accounts: Account[] }) {
  const [login, setLogin] = useState<Account>();
  return <>
    <header><h1>Contas</h1><p>Cada conta tem uma pasta própria. O login acontece no programa oficial, e o Bato nunca lê as suas credenciais.</p></header>
    {accounts.length === 0 && <Empty>Nenhuma conta ainda.</Empty>}
    <ul className="list">{accounts.map((a) => <Row key={a.id} account={a} onLogin={() => setLogin(a)} />)}</ul>
    {login && <Login key={login.id} account={login} onClose={() => setLogin(undefined)} />}
    <NewAccount />
  </>;
}

function Row({ account: a, onLogin }: { account: Account; onLogin: () => void }) {
  const action = useAction();
  return <li className="line">
    <strong>{a.name}</strong><span className="muted">{CLI[a.cli] ?? a.cli}</span><Tag tone={tone(a.status)}>{ACCOUNT[a.status]}</Tag>
    <Problem text={action.error} />
    {a.status === "limit_reached" && <button disabled={action.busy} onClick={() => void action.run(() => api.resumeAccount(a.id))}>Limite renovado</button>}
    {a.status === "auth_expired" && a.cli === "claude" && <button className="primary" onClick={onLogin}>Entrar</button>}
    {a.cli === "codex" && <span className="muted">login em breve</span>}
  </li>;
}

function Login({ account, onClose }: { account: Account; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("Siga os passos do programa oficial abaixo.");
  useEffect(() => {
    const term = new Terminal({ fontSize: 13, cursorBlink: true });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current!);
    fit.fit();
    let id: string | undefined, closed = false;
    const early: { id: string; data: string }[] = [];
    const offs = [
      bridge.terminal.onData((e) => { if (!id) early.push(e); else if (e.id === id) term.write(e.data); }),
      bridge.terminal.onExit((e) => {
        if (e.id !== id) return;
        setStatus("Conferindo o login…");
        api.checkAccount(account.id).then((r) => {
          if (closed) return;
          if (r === "ok") onClose(); else setStatus("O login não foi concluído. Feche e tente de novo.");
        }, (err: Error) => setStatus(err.message));
      }),
    ];
    bridge.terminal.login(account.id).then((r) => {
      id = unwrap(r);
      if (closed) return bridge.terminal.close(id);
      for (const e of early) if (e.id === id) term.write(e.data);
      bridge.terminal.resize(id, term.cols, term.rows);
      term.onData((d) => bridge.terminal.write(id!, d));
      term.focus();
    }).catch((e: Error) => setStatus(e.message));
    return () => { closed = true; offs.forEach((off) => off()); if (id) bridge.terminal.close(id); term.dispose(); };
  }, [account.id]);
  return <section className="card"><div className="row spread"><h2>Entrar em {account.name}</h2><button onClick={onClose}>Fechar</button></div><p>{status}</p><div className="terminal" ref={box} /></section>;
}

function NewAccount() {
  const [name, setName] = useState("");
  const [cli, setCli] = useState<"claude" | "codex">("claude");
  const action = useAction();
  return <form className="card" onSubmit={(e) => { e.preventDefault(); void action.run(() => api.addAccount({ name, cli })).then((ok) => ok && setName("")); }}>
    <h2>Nova conta</h2>
    <Field label="Nome" hint="Só para você reconhecer, como Pessoal ou Trabalho"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
    <Field label="Programa"><select value={cli} onChange={(e) => setCli(e.target.value as "claude" | "codex")}><option value="claude">Claude Code</option><option value="codex">Codex</option></select></Field>
    <Problem text={action.error} />
    <button className="primary" disabled={action.busy || !name.trim()}>Criar conta</button>
  </form>;
}
