import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

export type Value = SQLInputValue | boolean | undefined;
export type Row = Readonly<Record<string, Value>>;

/** The ways Studio talks to SQLite. Each one is prepared once and kept. */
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
      const columns = Object.keys(row);
      const sql = `INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
      return Number(prepared(sql).run(...bind(Object.values(row))).lastInsertRowid);
    },

    update(table, id, row) {
      const set = Object.entries(row).filter(([, value]) => value !== undefined);
      const sql = `UPDATE ${table} SET ${set.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`;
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
