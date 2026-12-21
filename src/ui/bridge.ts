import { useCallback, useEffect, useRef, useState } from "react";
import type { Remote } from "../api.ts";
import { refusal } from "./labels.ts";

type Off = () => void;
type Answer<T> = { value: T } | { error: string };
interface Bridge {
  call(name: string, args: unknown[]): Promise<Answer<unknown>>;
  pickFolder(): Promise<string | undefined>;
  onChanged(listener: () => void): Off;
  terminal: {
    login(accountId: string): Promise<Answer<string>>;
    write(id: string, data: string): void;
    resize(id: string, cols: number, rows: number): void;
    close(id: string): void;
    onData(listener: (e: { id: string; data: string }) => void): Off;
    onExit(listener: (e: { id: string }) => void): Off;
  };
}
export const bridge = (window as unknown as { bato: Bridge }).bato;

export const unwrap = <T,>(a: Answer<T>): T => {
  if ("error" in a) throw new Error(refusal(a.error));
  return a.value;
};

/** The functions of the app, called as if they were here. */
export const api = new Proxy({} as Remote, {
  get: (_, name: string) => async (...args: unknown[]) => unwrap(await bridge.call(name, args)),
});

// Reading does not announce a change, so a refresh cannot start another one.
const listeners = new Set<Off>();
bridge.onChanged(() => { for (const l of listeners) l(); });

/** Loads data and keeps it up to date. */
export function useData<T>(load: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string | undefined } {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const turn = useRef(0);
  const refresh = useCallback(() => {
    const mine = ++turn.current;
    load().then((data) => { if (mine === turn.current) setState({ data }); }, (e: Error) => { if (mine === turn.current) setState((s) => ({ ...s, error: e.message })); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    setState({});
    refresh();
    listeners.add(refresh);
    return () => { listeners.delete(refresh); turn.current++; };
  }, [refresh]);
  return { data: state.data, error: state.error };
}

/** Runs an action, blocks a second click and shows what went wrong. */
export function useAction(): { busy: boolean; error: string | undefined; run: (action: () => Promise<unknown>) => Promise<boolean> } {
  const [state, setState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setState({ busy: true });
    try {
      await action();
      setState({ busy: false });
      return true;
    } catch (e) {
      setState({ busy: false, error: (e as Error).message });
      return false;
    }
  }, []);
  return { busy: state.busy, error: state.error, run };
}
