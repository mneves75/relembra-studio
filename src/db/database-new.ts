import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openSqliteStore, type SqliteStore } from "relembra/sqlite";
import { ensurePrivateDir } from "../security/vault.js";
import { prepareLibrary } from "./upgrade.js";

export interface StudioDatabaseOptions {
  readonly dbPath: string;
  readonly vaultDir: string;
  readonly busyTimeoutMs?: number | undefined;
}

export interface StudioDatabase {
  readonly db: DatabaseSync;
  /** relembra's own connection to the same file. */
  readonly relembraStore: SqliteStore;
  readonly dbPath: string;
  readonly vaultDir: string;
  /** `[busy, log, checkpointed]`: all zero once nothing is left in the log. */
  walCheckpointTruncate(): readonly [number, number, number];
  checkIntegrity(): { readonly dbOk: boolean; readonly ftsOk: boolean };
  close(): Promise<void>;
}

/** Durable commits, no trace of deleted content, and references that hold. */
const PRAGMAS = {
  journal_mode: "wal",
  synchronous: 2,
  secure_delete: 1,
  foreign_keys: 1,
  recursive_triggers: 1,
};

export function openStudioDatabase(options: StudioDatabaseOptions): StudioDatabase {
  const { dbPath, vaultDir, busyTimeoutMs = 5_000 } = options;
  ensurePrivateDir(dirname(dbPath));
  ensurePrivateDir(vaultDir);

  const relembraStore = openSqliteStore({ path: dbPath, busyTimeoutMs });
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { defensive: true });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    for (const [name, value] of Object.entries(PRAGMAS)) {
      db.exec(`PRAGMA ${name} = ${value}`);
      const actual = db.prepare(`PRAGMA ${name}`).get()?.[name];
      if (actual !== value) throw new Error(`SQLite kept ${name} at ${actual} instead of ${value}`);
    }
    prepareLibrary(db, dbPath);
    return studioDatabase(db, relembraStore, dbPath, vaultDir);
  } catch (err) {
    // Opening is synchronous. Start draining the other connection even if this one failed.
    void relembraStore.close().catch(() => {});
    db?.close();
    throw err;
  }
}

function studioDatabase(
  db: DatabaseSync,
  relembraStore: SqliteStore,
  dbPath: string,
  vaultDir: string,
): StudioDatabase {
  return {
    db,
    relembraStore,
    dbPath,
    vaultDir,

    walCheckpointTruncate() {
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy: number;
        log: number;
        checkpointed: number;
      };
      return [row.busy, row.log, row.checkpointed];
    },

    checkIntegrity() {
      const file = db.prepare("PRAGMA integrity_check").get()?.["integrity_check"];
      let ftsOk: boolean;
      try {
        db.exec("INSERT INTO span_fts(span_fts, rank) VALUES ('integrity-check', 1)");
        // The index has no text to compare with, so also check that every span is in it.
        const missing = `SELECT (SELECT count(*) FROM span) - (SELECT count(*) FROM span_fts) AS n`;
        ftsOk = db.prepare(missing).get()?.["n"] === 0;
      } catch {
        ftsOk = false;
      }
      return { dbOk: file === "ok", ftsOk };
    },

    async close() {
      try {
        db.close();
      } finally {
        await relembraStore.close();
      }
    },
  };
}
