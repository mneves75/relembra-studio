import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openSqliteStore, type SqliteStore } from "relembra/sqlite";
import { ensurePrivateDir } from "../security/vault.js";

const stmtCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** Reuses prepared SQLite statements per connection without holding closed databases alive. */
export function cachedStmt(db: DatabaseSync, sql: string): StatementSync {
  let perDb = stmtCache.get(db);
  if (!perDb) {
    perDb = new Map();
    stmtCache.set(db, perDb);
  }
  let stmt = perDb.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    perDb.set(sql, stmt);
  }
  return stmt;
}

export interface StudioDatabaseOptions {
  readonly dbPath: string;
  readonly vaultDir: string;
  readonly busyTimeoutMs?: number | undefined;
}

export interface StudioDatabase {
  readonly db: DatabaseSync;
  readonly relembraStore: SqliteStore;
  readonly dbPath: string;
  readonly vaultDir: string;
  readonly defaultAccountId: string;
  walCheckpointTruncate(): readonly [number, number, number];
  checkIntegrity(): {
    readonly dbOk: boolean;
    readonly ftsOk: boolean;
    readonly foreignKeys: number;
    readonly recursiveTriggers: number;
    readonly secureDelete: number;
    readonly sqliteVersion: string;
    readonly fts5SecureDeleteSafe: boolean;
  };
  close(): Promise<void>;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const UNSEEN_ESCAPE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
const FTS_TOKEN_RE = /[\p{L}\p{N}_]+/gu;
const FTS_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);

function resolveSchemaPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "sql", "schema.sql"),
    join(here, "..", "sql", "schema.sql"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`sql/schema.sql not found in ${candidates.join(", ")}`);
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function escapeXmlEvidence(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(UNSEEN_ESCAPE_RE, (ch) => {
      const hex = (ch.codePointAt(0) ?? 0).toString(16).padStart(4, "0");
      return `\\u{${hex}}`;
    });
}

export function tokenizeSearchQuery(rawQuery: string): string[] {
  const matches = rawQuery.match(FTS_TOKEN_RE) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of matches) {
    const clean = m.trim();
    if (clean === "" || FTS_OPERATORS.has(clean.toUpperCase())) continue;
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(clean);
      if (out.length >= 32) break;
    }
  }
  return out;
}

export function buildSafeFtsQuery(rawQuery: string, mode: "or" | "and" = "or"): string {
  const tokens = tokenizeSearchQuery(rawQuery);
  if (tokens.length === 0) return "";
  const quoted = tokens.map((t) => `"${t.replace(/"/g, '""')}"`);
  return quoted.join(mode === "and" ? " AND " : " OR ");
}

function assertPragma(db: DatabaseSync, pragma: string, expected: string | number): void {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
  const val = row?.[pragma];
  if (val !== expected) {
    throw new Error(`SQLite PRAGMA ${pragma} must be ${String(expected)}, got ${String(val)}`);
  }
}

export function openStudioDatabase(options: StudioDatabaseOptions): StudioDatabase {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  ensurePrivateDir(dirname(options.dbPath));
  ensurePrivateDir(options.vaultDir);

  // Open Layer 3 relembra store FIRST so its schema_version/wal_scrub migrations initialize cleanly.
  const relembraStore = openSqliteStore({ path: options.dbPath, busyTimeoutMs });

  let opened: DatabaseSync | undefined;
  try {
    const db = new DatabaseSync(options.dbPath, { defensive: true });
    opened = db;
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA secure_delete = ON");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA recursive_triggers = ON");

    assertPragma(db, "journal_mode", "wal");
    assertPragma(db, "synchronous", 2);
    assertPragma(db, "secure_delete", 1);
    assertPragma(db, "foreign_keys", 1);
    assertPragma(db, "recursive_triggers", 1);

    const hasStudioSchema = db
      .prepare(
        "SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'artifact'",
      )
      .get() as { cnt: number };

    if (hasStudioSchema.cnt === 0) {
      const schemaSql = readFileSync(resolveSchemaPath(), "utf8");
      db.exec(schemaSql);
    } else {
      const hasRequestHash = db.prepare(
        "SELECT 1 FROM pragma_table_info('ingest_job') WHERE name = 'request_hash'",
      );
      if (!hasRequestHash.get()) {
        db.exec("BEGIN IMMEDIATE");
        try {
          if (!hasRequestHash.get()) db.exec("ALTER TABLE ingest_job ADD COLUMN request_hash TEXT");
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      }
      // Idempotent upgrade: ensure v_clean_room_items never promotes item.clean_room_tier = 'unknown'.
      const viewRow = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'v_clean_room_items'",
        )
        .get() as { sql: string | null } | undefined;
      if (
        viewRow?.sql?.includes("i.clean_room_tier <> 'unknown'") ||
        !viewRow?.sql?.includes("= 'standard'")
      ) {
        db.exec(`
          DROP VIEW IF EXISTS v_clean_room_items;
          CREATE VIEW v_clean_room_items AS
          SELECT
            i.*,
            a.modality AS artifact_modality,
            a.canonical_key AS artifact_canonical_key,
            a.freshness_status AS artifact_freshness_status,
            COALESCE(i.license_spdx, a.license_spdx) AS artifact_license_spdx,
            COALESCE(i.clean_room_tier, 'unknown') AS artifact_clean_room_tier
          FROM item i
          LEFT JOIN artifact a ON a.id = i.artifact_id
          LEFT JOIN scope_policy sp ON sp.scope = i.scope
          WHERE i.deleted_at IS NULL
            AND i.branch_status = 'canonical'
            AND (a.id IS NULL OR a.deleted_at IS NULL)
            AND NOT (
              COALESCE(sp.clean_room_mode, 'standard') = 'standard'
              AND a.id IS NOT NULL
              AND a.modality IN ('github_repo', 'local_doc')
              AND COALESCE(i.clean_room_tier, 'unknown') IN ('unlicensed', 'proprietary', 'unknown')
            )
            AND NOT (
              COALESCE(sp.clean_room_mode, 'standard') = 'strict_mit'
              AND (
                (
                  a.id IS NOT NULL
                  AND a.modality IN ('github_repo', 'local_doc')
                  AND (
                    COALESCE(i.clean_room_tier, 'unknown') IN ('unlicensed', 'proprietary', 'unknown')
                    OR (
                      COALESCE(i.clean_room_tier, 'unknown') NOT IN ('permissive', 'owner_authored')
                      AND i.kind <> 'github_release'
                    )
                  )
                )
                OR (i.kind IN ('github_ast_map', 'github_doc') AND a.id IS NULL)
              )
            );
        `);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS security_audit_event (
          id         TEXT PRIMARY KEY,
          at         INTEGER NOT NULL,
          actor      TEXT NOT NULL,
          event_type TEXT NOT NULL,
          scope      TEXT,
          outcome    TEXT NOT NULL,
          detail     TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_security_audit_at
          ON security_audit_event(at DESC);
      `);
    }

    const defaultAccountId = "acc_studio_default";
    db.prepare(
      `INSERT OR IGNORE INTO source_account(id, source, account_label, default_scope, account_kind, owner_note, created_at)
       VALUES (?, 'studio', 'local-default', 'research/global', 'research', 'Default local account', ?)`,
    ).run(defaultAccountId, Date.now());

    return {
      db,
      relembraStore,
      dbPath: options.dbPath,
      vaultDir: options.vaultDir,
      defaultAccountId,

      walCheckpointTruncate() {
        const res = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
          busy: number;
          log: number;
          checkpointed: number;
        };
        return [res.busy, res.log, res.checkpointed];
      },

      checkIntegrity() {
        const ic = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
        let ftsOk = true;
        try {
          db.exec("INSERT INTO item_fts(item_fts, rank) VALUES('integrity-check', 1)");
          db.exec("INSERT INTO span_fts(span_fts, rank) VALUES('integrity-check', 1)");
          db.exec("INSERT INTO item_trigram(item_trigram, rank) VALUES('integrity-check', 1)");
        } catch {
          ftsOk = false;
        }
        const fk = (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number })
          .foreign_keys;
        const rt = (db.prepare("PRAGMA recursive_triggers").get() as { recursive_triggers: number })
          .recursive_triggers;
        const sd = (db.prepare("PRAGMA secure_delete").get() as { secure_delete: number })
          .secure_delete;
        const verRow = db.prepare("SELECT sqlite_version() AS v").get() as { v: string };
        const sqliteVersion = String(verRow.v);
        const parts = sqliteVersion.split(".").map((n) => Number.parseInt(n, 10));
        const major = parts[0] ?? 0;
        const minor = parts[1] ?? 0;
        const fts5SecureDeleteSafe = major > 3 || (major === 3 && minor >= 54);
        return {
          dbOk: ic.integrity_check === "ok",
          ftsOk,
          foreignKeys: fk,
          recursiveTriggers: rt,
          secureDelete: sd,
          sqliteVersion,
          fts5SecureDeleteSafe,
        };
      },

      async close() {
        let firstErr: unknown;
        try {
          db.close();
        } catch (err) {
          firstErr = err;
        }
        await relembraStore.close();
        if (firstErr !== undefined) throw firstErr;
      },
    };
  } catch (err) {
    // Opening is synchronous. Start draining the other connection even if this one failed.
    void relembraStore.close().catch(() => {});
    opened?.close();
    throw err;
  }
}
