import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, shell } from "electron";
import { checkClaudeAuth, claudeLogin, ClaudeCodeRuntime } from "../adapters/claude-code.ts";
import { checkCodexAuth, codexLogin, CodexRuntime } from "../adapters/codex.ts";
import { createApi, READS } from "../api.ts";
import { BatoApp } from "../app.ts";
import { CoreError } from "../core/errors.ts";
import { getAccount } from "../core/projects.ts";
import { GitHub } from "../git/host.ts";
import { LiveLog } from "../live.ts";
import { Terminals } from "./terminals.ts";

if (process.env["BATO_DATA"]) app.setPath("userData", process.env["BATO_DATA"]);
if (!app.requestSingleInstanceLock()) app.quit();

const root = app.getAppPath();
let window: BrowserWindow | undefined;
const send = (channel: string, value?: unknown) => { if (window && !window.isDestroyed()) window.webContents.send(channel, value); };

let scheduled: NodeJS.Timeout | undefined;
/** Several changes close together become one refresh. */
const changed = () => { scheduled ??= setTimeout(() => { scheduled = undefined; send("changed"); }, 150); };

async function main(): Promise<void> {
  await app.whenReady();
  const dataDir = join(app.getPath("userData"), "data");
  const live = new LiveLog(join(dataDir, "sessions"));
  const onMessage = (id: string, m: Record<string, unknown>) => { live.add(id, m); changed(); };
  const claude = new ClaudeCodeRuntime({ deny: [dataDir], onMessage });
  const codex = new CodexRuntime({ deny: [dataDir], onMessage });
  claude.onEvent(changed);
  codex.onEvent(changed);
  const bato = new BatoApp({ dataDir, promptsDir: join(root, "prompts"), runtimes: { claude, codex }, git: { worktreesDir: join(app.getPath("userData"), "worktrees"), cacheDir: join(app.getPath("userData"), "cache"), host: new GitHub() }, onError: (e) => console.error(e) });
  await bato.start();
  const api = createApi(bato, live, (a) => (a.cli === "claude" ? checkClaudeAuth(a.dir) : a.cli === "codex" ? checkCodexAuth(a.dir) : Promise.resolve("unknown")));
  const terminals = new Terminals();

  /** Only the page of the app may ask for anything. */
  const trusted = (e: IpcMainEvent | IpcMainInvokeEvent) => e.sender === window?.webContents && e.senderFrame === window.webContents.mainFrame;
  ipcMain.handle("api", async (e, name: string, args: unknown[]) => {
    if (!trusted(e) || !Object.hasOwn(api, name)) return { error: "Pedido recusado" };
    try {
      const value = await (api[name as keyof typeof api] as (...a: unknown[]) => unknown)(...args);
      if (!READS.has(name)) changed();
      return { value };
    } catch (error) {
      if (!(error instanceof CoreError)) console.error(error);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });
  ipcMain.handle("pick-folder", async (e) => (trusted(e) ? (await dialog.showOpenDialog(window!, { properties: ["openDirectory"] })).filePaths[0] : undefined));
  ipcMain.handle("terminal:login", (e, accountId: string) => {
    if (!trusted(e)) return { error: "Pedido recusado" };
    try {
      const account = getAccount(bato.core, accountId);
      const login = account.cli === "claude" ? claudeLogin(account.dir) : account.cli === "codex" ? codexLogin(account.dir) : undefined;
      if (!login) return { error: "Esta conta não tem login" };
      return { value: terminals.open(login, (id, data) => send("terminal:data", { id, data }), (id) => send("terminal:exit", { id })) };
    } catch (error) {
      return { error: String(error) };
    }
  });
  ipcMain.on("terminal:write", (e, id: string, data: string) => { if (trusted(e)) terminals.write(id, data); });
  ipcMain.on("terminal:resize", (e, id: string, cols: number, rows: number) => { if (trusted(e)) terminals.resize(id, cols, rows); });
  ipcMain.on("terminal:close", (e, id: string) => { if (trusted(e)) terminals.close(id); });

  const open = () => {
    window = new BrowserWindow({
      width: 1200, height: 800, minWidth: 820, minHeight: 560, title: "Bato",
      webPreferences: { preload: join(import.meta.dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    // The window never leaves the app. Links open in the browser.
    window.webContents.setWindowOpenHandler(({ url }) => { if (url.startsWith("https://")) void shell.openExternal(url); return { action: "deny" }; });
    window.webContents.on("will-navigate", (e) => e.preventDefault());
    void window.loadFile(join(root, "dist/ui/index.html"));
  };
  open();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) open(); });
  app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });

  let closing = false;
  app.on("before-quit", (e) => {
    if (closing) return;
    closing = true;
    e.preventDefault();
    terminals.closeAll();
    void Promise.allSettled([claude.stopAll(), codex.stopAll()]).then(() => bato.close()).finally(() => app.quit());
  });
}
void main().catch((e: unknown) => { console.error(e); app.exit(1); });
