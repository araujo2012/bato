import { contextBridge, ipcRenderer } from "electron";

const on = (channel: string) => (listener: (value: unknown) => void) => {
  const handler = (_: unknown, value: unknown) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.removeListener(channel, handler); };
};
contextBridge.exposeInMainWorld("bato", {
  call: (name: string, args: unknown[]) => ipcRenderer.invoke("api", name, args),
  pickFolder: () => ipcRenderer.invoke("pick-folder"),
  onChanged: on("changed"),
  terminal: {
    login: (accountId: string) => ipcRenderer.invoke("terminal:login", accountId),
    write: (id: string, data: string) => ipcRenderer.send("terminal:write", id, data),
    resize: (id: string, cols: number, rows: number) => ipcRenderer.send("terminal:resize", id, cols, rows),
    close: (id: string) => ipcRenderer.send("terminal:close", id),
    onData: on("terminal:data"),
    onExit: on("terminal:exit"),
  },
});
