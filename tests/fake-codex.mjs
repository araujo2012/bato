// Stands in for `codex exec --json`: same events, no model. FAKE:<mode> in the prompt chooses what it does.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const settings = args.flatMap((a, i) => (args[i - 1] === "-c" ? [a] : []));
const at = args.indexOf("resume");
const thread = at >= 0 ? args[at + 1] : randomUUID();
const call = async (name, a) => {
  const url = /"url" = "([^"]+)"/.exec(settings.find((s) => s.startsWith("mcp_servers.bato=")))[1];
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: `Bearer ${process.env.BATO_TOKEN}` };
  const r = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: a } }) });
  return (await r.json()).result.content[0].text;
};
let prompt = "";
process.stdin.setEncoding("utf8").on("data", (d) => (prompt += d)).on("end", async () => {
  const mode = /FAKE:(\w+)/.exec(prompt)?.[1];
  if (mode === "logged_out") { process.stderr.write("Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n"); process.exit(1); }
  out({ type: "thread.started", thread_id: thread, args, env: Object.keys(process.env), dir: process.env.CODEX_HOME, prompt });
  out({ type: "turn.started" });
  if (mode === "limit") { out({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } }); process.exit(1); }
  if (mode === "crash") process.exit(3);
  if (mode === "command") {
    out({ type: "item.started", item: { id: "item_1", type: "command_execution", command: "sleep", status: "in_progress" } });
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
    out({ type: "item.updated", item: { id: "child", type: "fake_child", pid: child.pid } });
    return setTimeout(() => {}, 60000);
  }
  if (mode === "deliver") {
    const task = /T-\d+/.exec(prompt)[0];
    out({ type: "item.started", item: { id: "item_2", type: "mcp_tool_call", server: "bato", tool: "pass_baton", status: "in_progress" } });
    const text = await call("pass_baton", { task_id: task, reason: "done", done_so_far: "all", expected: "merge", to_agent: "p-guardian" });
    out({ type: "item.completed", item: { id: "item_2", type: "mcp_tool_call", server: "bato", tool: "pass_baton", status: "completed", result: text } });
  }
  out({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "ok" } });
  out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } });
});
