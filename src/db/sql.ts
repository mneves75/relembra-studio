import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

export type Value = SQLInputValue | boolean | undefined;
export type Row = Readonly<Record<string, Value>>;

/** The ways Studio talks to SQLite. A statement is prepared once and kept. */
export interface Sql {
  all<T>(sql: string, ...values: readonly Value[]): T[];
  get<T>(sql: string, ...values: readonly Value[]): T | undefined;
  /** Returns how many rows changed. */
  run(sql: string, ...values: readonly Value[]): number;
  /** Returns the rowid of the new row. */
  insert(table: string, row: Row): number;
  /** Changes the columns that are not `undefined` here. `null` clears one. */
  update(table: string, id: string, row: Row): void;
  /** Everything or nothing. Inside another transaction it becomes part of that one. */
  transaction<T>(work: () => T): T;
}

export const newId = (prefix: string) => `${prefix}_${randomUUID()}`;

/** Compares with a list of any length, passed as one value: `list(scopes)`. */
export const IN = "IN (SELECT value FROM json_each(?))";
export const list = (values: Iterable<string | number>) => JSON.stringify([...values]);

/** `a.canonical_key AS canonicalKey, …`, so that rows arrive in the shape of their type. */
export const columns = (alias: string, names: string) =>
  names
    .trim()
    .split(/\s+/)
    .map((name) => {
      const property = name.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
      return `${alias}.${name} AS ${property}`;
    })
    .join(", ");

const bind = (values: readonly Value[]): SQLInputValue[] =>
  values.map((v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v));

export function createSql(db: DatabaseSync): Sql {
  const statements = new Map<string, StatementSync>();
  const prepared = (sql: string) => {
    const known = statements.get(sql);
    if (known) return known;
    const statement = db.prepare(sql);
    statements.set(sql, statement);
    return statement;
  };

  return {
    all: <T>(sql: string, ...values: readonly Value[]) => prepared(sql).all(...bind(values)) as T[],
    get: <T>(sql: string, ...values: readonly Value[]) =>
      prepared(sql).get(...bind(values)) as T | undefined,
    run: (sql, ...values) => Number(prepared(sql).run(...bind(values)).changes),

    insert(table, row) {
      const names = Object.keys(row);
      const sql = `INSERT INTO ${table}(${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
      return Number(prepared(sql).run(...bind(Object.values(row))).lastInsertRowid);
    },

    update(table, id, row) {
      const set = Object.entries(row).filter(([, value]) => value !== undefined);
      const sql = `UPDATE ${table} SET ${set.map(([name]) => `${name} = ?`).join(", ")} WHERE id = ?`;
      prepared(sql).run(...bind(set.map(([, value]) => value)), id);
    },

    transaction(work) {
      if (db.isTransaction) return work();
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        // A failed COMMIT may already have ended it.
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}
