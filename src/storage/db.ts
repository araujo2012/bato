import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { MIGRATIONS } from "./migrations.ts";

export type Param = SQLInputValue;

/** Thin wrapper over SQLite: cached statements, migrations and transactions. */
export class Db {
  readonly #raw: DatabaseSync;
  readonly #cache = new Map<string, StatementSync>();
  #inTx = false;

  constructor(path = ":memory:") {
    this.#raw = new DatabaseSync(path);
    this.#raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.#migrate();
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#cache.get(sql);
    if (!statement) this.#cache.set(sql, (statement = this.#raw.prepare(sql)));
    return statement;
  }

  run(sql: string, ...params: Param[]): number {
    return Number(this.#prepare(sql).run(...params).changes);
  }

  get<T>(sql: string, ...params: Param[]): T | undefined {
    return this.#prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: Param[]): T[] {
    return this.#prepare(sql).all(...params) as T[];
  }

  /** Runs `fn` atomically. A nested call joins the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.#inTx) return fn();
    // IMMEDIATE takes the write lock first, so what `fn` reads cannot change before it writes.
    this.#raw.exec("BEGIN IMMEDIATE");
    this.#inTx = true;
    try {
      const result = fn();
      this.#raw.exec("COMMIT");
      return result;
    } catch (error) {
      this.#raw.exec("ROLLBACK");
      throw error;
    } finally {
      this.#inTx = false;
    }
  }

  close(): void {
    this.#cache.clear();
    this.#raw.close();
  }

  #migrate(): void {
    const current = this.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
    if (current > MIGRATIONS.length) throw new Error("This database was created by a newer version of Bato");
    MIGRATIONS.slice(current).forEach((sql, i) => {
      this.tx(() => this.#raw.exec(`${sql}; PRAGMA user_version = ${current + i + 1};`));
    });
  }
}
