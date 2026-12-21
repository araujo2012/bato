// Stands in for the Claude Code program: same messages, no model. FAKE_MODE (in the prompt) chooses what it does.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const session = args.includes("--resume") ? after("--resume") : after("--session-id");
const result = (o = {}) => out({ type: "result", subtype: "success", is_error: false, result: "ok", usage: { output_tokens: 1 }, total_cost_usd: 0, ...o });
const say = (content, more = {}) => out({ type: "assistant", message: { content }, ...more });
const call = async (name, a) => {
  const config = JSON.parse(after("--mcp-config")).mcpServers.bato;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", Authorization: config.headers.Authorization.replace("${BATO_TOKEN}", process.env.BATO_TOKEN) };
  const r = await fetch(config.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: a } }) });
  return (await r.json()).result.content[0].text;
};
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request") return result({ subtype: "error_during_execution", is_error: true, result: undefined });
  const text = m.message.content[0].text;
  const mode = /FAKE:(\w+)/.exec(text)?.[1];
  out({ type: "system", subtype: "init", session_id: session, args, env: Object.keys(process.env), dir: process.env.CLAUDE_CONFIG_DIR, prompt: text });
  if (mode === "logged_out") { say([{ type: "text", text: "Not logged in" }], { error: "authentication_failed" }); return result({ is_error: true, result: "Not logged in · Please run /login" }); }
  if (mode === "limit") { say([{ type: "text", text: "limit" }], { error: "rate_limit" }); return result({ is_error: true, result: "limit" }); }
  if (mode === "crash") process.exit(3);
  if (mode === "command") {
    say([{ type: "tool_use", name: "Bash", id: "1", input: {} }]);
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
    return out({ type: "system", subtype: "child", pid: child.pid });
  }
  if (mode === "deliver") {
    const task = /T-\d+/.exec(text)[0];
    const baton = { task_id: task, reason: "done", done_so_far: "all", expected: "merge" };
    return result({ result: await call("pass_baton", { ...baton, to_agent: "p-guardian" }) });
  }
  say([{ type: "text", text: "ok" }]);
  result();
});
process.stdin.on("end", () => process.exit(0));
