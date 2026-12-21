import { createHash, randomBytes } from "node:crypto";
import type { Core } from "../core/types.ts";

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");

/** A new token for each turn. Only its hash is stored, and the previous one stops working. */
export function issueToken(c: Core, sessionId: string): string {
  const token = randomBytes(32).toString("base64url");
  c.db.run("UPDATE session SET token_hash = ? WHERE id = ?", hash(token), sessionId);
  return token;
}

/** The session that is calling. A token is only good while its turn is active. */
export function sessionOf(c: Core, token: string): string | undefined {
  return c.db.get<{ id: string }>("SELECT id FROM session WHERE token_hash = ? AND turn_active = 1", hash(token))?.id;
}
