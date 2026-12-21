import type { ReactNode } from "react";

export const Field = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => (
  <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
);
export const Problem = ({ text }: { text: string | undefined }) => (text ? <p className="problem" role="alert">{text}</p> : null);
export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;
export const Tag = ({ tone = "", children }: { tone?: string; children: ReactNode }) => <span className={`tag ${tone}`}>{children}</span>;
export const tone = (state: string): string =>
  ["blocked", "auth_expired", "limit_reached", "crashed", "stalled", "idle"].includes(state) ? "warn" : ["active", "awaiting_merge", "working", "running_command"].includes(state) ? "on" : ["done", "ok"].includes(state) ? "good" : "";

export function Checks({ options, value, onChange }: { options: { id: string; name: string }[]; value: string[]; onChange: (v: string[]) => void }) {
  return <div className="checks">{options.map((o) => (
    <label key={o.id}><input type="checkbox" checked={value.includes(o.id)} onChange={(e) => onChange(e.target.checked ? [...value, o.id] : value.filter((x) => x !== o.id))} />{o.name}</label>
  ))}</div>;
}
