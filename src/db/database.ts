import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openSqliteStore, type SqliteStore } from "relembra/sqlite";
import { ensurePrivateDir } from "../security/vault.js";
import { backfillTermIndex } from "./term-index.js";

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

const L2_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS session_log (
  id                  TEXT PRIMARY KEY,
  scope               TEXT NOT NULL,
  external_session_id TEXT NOT NULL,
  agent_name          TEXT,
  started_at          INTEGER NOT NULL,
  ended_at            INTEGER,
  turn_count          INTEGER NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  preview             TEXT NOT NULL DEFAULT '',
  deleted_at          INTEGER,
  UNIQUE (scope, external_session_id)
);

CREATE INDEX IF NOT EXISTS session_log_scope_time
  ON session_log(scope, deleted_at, started_at DESC);

CREATE TRIGGER IF NOT EXISTS session_log_scope_immutable
BEFORE UPDATE OF scope ON session_log
WHEN NEW.scope <> OLD.scope
BEGIN
  SELECT RAISE(ABORT, 'session_log scope is immutable');
END;

CREATE TABLE IF NOT EXISTS session_turn (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session_log(id) ON DELETE CASCADE,
  scope      TEXT NOT NULL,
  turn_index INTEGER NOT NULL CHECK (turn_index >= 0),
  role       TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (session_id, turn_index)
);

CREATE INDEX IF NOT EXISTS session_turn_scope_session
  ON session_turn(scope, session_id, turn_index);

CREATE TRIGGER IF NOT EXISTS session_turn_scope_guard_insert
BEFORE INSERT ON session_turn
WHEN NEW.scope <> (SELECT scope FROM session_log WHERE id = NEW.session_id)
BEGIN
  SELECT RAISE(ABORT, 'session_turn scope does not match session_log scope');
END;

CREATE TRIGGER IF NOT EXISTS session_turn_immutable_update
BEFORE UPDATE ON session_turn
BEGIN
  SELECT RAISE(ABORT, 'session_turn is immutable');
END;

CREATE VIRTUAL TABLE IF NOT EXISTS session_turn_fts USING fts5(
  content,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS session_turn_fts_ai AFTER INSERT ON session_turn
WHEN EXISTS (SELECT 1 FROM session_log WHERE id = new.session_id AND deleted_at IS NULL)
BEGIN
  INSERT INTO session_turn_fts(rowid, content) VALUES (new.seq, new.content);
END;

CREATE TRIGGER IF NOT EXISTS session_turn_fts_ad AFTER DELETE ON session_turn
BEGIN
  DELETE FROM session_turn_fts WHERE rowid = old.seq;
END;

CREATE TRIGGER IF NOT EXISTS session_log_hide_fts_au
AFTER UPDATE OF deleted_at ON session_log
WHEN NEW.deleted_at IS NOT NULL
BEGIN
  DELETE FROM session_turn_fts WHERE rowid IN (SELECT seq FROM session_turn WHERE session_id = NEW.id);
END;
`;

const V32_CHECK_TABLES: readonly {
  readonly name: string;
  readonly marker: string;
  readonly columns: string;
  readonly createV32: string;
  readonly postSql?: string;
}[] = [
  {
    name: "deletion_target",
    marker: "'session_log'",
    columns: "id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at",
    createV32: `CREATE TABLE deletion_target_v32 (
      id          TEXT PRIMARY KEY,
      ledger_id   TEXT NOT NULL REFERENCES deletion_ledger(id) ON DELETE CASCADE,
      target_kind TEXT NOT NULL CHECK (target_kind IN (
        'envelope','envelope_key','item','span','attachment',
        'fts','span_fts','session_log','fact',
        'relembra_memory','citation','eval','wal_truncate','carrier','backup',
        'artifact','capture_event','ingest_job','dossier','comparison','unresolved_link'
      )),
      target_id   TEXT NOT NULL,
      state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN (
        'pending','hidden','unindexed','envelope_shredded','wal_purged','purged','unsupported','failed'
      )),
      proof_kind  TEXT CHECK (proof_kind IS NULL OR proof_kind IN (
        'search','scan','vacuum','wal_checkpoint_truncate','key_zeroized','relembra_redact','rebuild','restore','provider','none'
      )),
      detail      TEXT,
      updated_at  INTEGER NOT NULL,
      UNIQUE (ledger_id, target_kind, target_id)
    )`,
  },
  {
    name: "eval_question",
    marker: "'unknown_unknown_rule'",
    columns:
      "id, question, answer_gold, as_of, cutoff_at, future_only, valid_from, valid_to, category, difficulty, source_scope, split, notes, created_at",
    createV32: `CREATE TABLE eval_question_v32 (
      id           TEXT PRIMARY KEY,
      question     TEXT NOT NULL,
      answer_gold  TEXT NOT NULL,
      as_of        INTEGER,
      cutoff_at    INTEGER,
      future_only  INTEGER NOT NULL DEFAULT 0 CHECK (future_only IN (0,1)),
      valid_from   INTEGER,
      valid_to     INTEGER,
      category     TEXT NOT NULL CHECK (category IN (
        'extraction','multi_session','temporal','update','abstention','citation','aggregation','contradiction',
        'video_visual','repo_architecture','freshness','comparison','clean_room','unknown_unknown_rule','multi_session_foraging'
      )),
      difficulty   TEXT NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy','medium','hard')),
      source_scope TEXT,
      split        TEXT NOT NULL DEFAULT 'dev' CHECK (split IN ('dev','test','holdout','synthetic')),
      notes        TEXT,
      created_at   INTEGER NOT NULL
    )`,
  },
  {
    name: "audit_read",
    marker: "'session_append'",
    columns: "id, at, actor, action, scope, query_hash, result_count, egress, detail",
    createV32: `CREATE TABLE audit_read_v32 (
      id           TEXT PRIMARY KEY,
      at           INTEGER NOT NULL,
      actor        TEXT NOT NULL,
      action       TEXT NOT NULL CHECK (action IN (
        'search','ask','brief','timeline','export','mcp_call','shred',
        'ingest','compare','dossier_read','dossier_compile','refresh_check','license_block','ssrf_block',
        'describe','session_append','session_search','session_read','session_purge'
      )),
      scope        TEXT NOT NULL,
      query_hash   TEXT,
      result_count INTEGER,
      egress       INTEGER NOT NULL DEFAULT 0 CHECK (egress IN (0,1)),
      detail       TEXT
    )`,
    postSql: "CREATE INDEX IF NOT EXISTS audit_read_at ON audit_read(at, scope)",
  },
];

function migrateStudio31To32(db: DatabaseSync): void {
  const factCols = db.prepare("PRAGMA table_info(fact)").all() as { name: string }[];
  if (factCols.length > 0 && !factCols.some((c) => c.name === "subject_name")) {
    db.exec("ALTER TABLE fact ADD COLUMN subject_name TEXT NOT NULL DEFAULT 'knowledge-fact'");
  }

  const rebuildSpecs = V32_CHECK_TABLES.filter((spec) => {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(spec.name) as { sql: string } | undefined;
    return row !== undefined && !row.sql.includes(spec.marker);
  });

  if (rebuildSpecs.length > 0) {
    // PRAGMA foreign_keys must be toggled outside a transaction in SQLite.
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      for (const spec of rebuildSpecs) {
        db.exec(spec.createV32);
        db.exec(
          `INSERT INTO ${spec.name}_v32 (${spec.columns}) SELECT ${spec.columns} FROM ${spec.name}`,
        );
        db.exec(`DROP TABLE ${spec.name}`);
        db.exec(`ALTER TABLE ${spec.name}_v32 RENAME TO ${spec.name}`);
        if (spec.postSql) db.exec(spec.postSql);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }

  const hadSessionFts =
    (
      db
        .prepare(
          "SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'session_turn_fts'",
        )
        .get() as { cnt: number }
    ).cnt > 0;
  db.exec(L2_MIGRATION_SQL);
  if (!hadSessionFts) {
    db.exec("INSERT INTO session_turn_fts(session_turn_fts, rank) VALUES('secure-delete', 1)");
  }
  db.prepare(
    `INSERT INTO schema_meta(key, value) VALUES ('schema_version', '3.2')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run();

  const fkIssues = db.prepare("PRAGMA foreign_key_check").all();
  if (fkIssues.length > 0) {
    throw new Error(
      `v3.1->v3.2 migration foreign_key_check failed: ${JSON.stringify(fkIssues[0])}`,
    );
  }
}

const TERM_INDEX_DDL = `
CREATE TABLE IF NOT EXISTS span_doc_meta (
  span_seq         INTEGER PRIMARY KEY REFERENCES span(seq) ON DELETE CASCADE,
  span_id          TEXT NOT NULL UNIQUE,
  scope            TEXT NOT NULL,
  artifact_id      TEXT NOT NULL,
  item_id          TEXT NOT NULL,
  dl               INTEGER NOT NULL CHECK (dl >= 1),
  modality         TEXT NOT NULL,
  item_kind        TEXT NOT NULL,
  clean_room_tier  TEXT NOT NULL,
  freshness_status TEXT NOT NULL,
  branch_status    TEXT NOT NULL,
  ingested_at      INTEGER NOT NULL,
  is_deleted       INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0,1))
);

CREATE INDEX IF NOT EXISTS span_doc_meta_agg
  ON span_doc_meta(scope, is_deleted, branch_status, clean_room_tier, modality, freshness_status, item_kind, dl);

CREATE INDEX IF NOT EXISTS span_doc_meta_item
  ON span_doc_meta(item_id);

CREATE INDEX IF NOT EXISTS span_doc_meta_art
  ON span_doc_meta(artifact_id);

CREATE TRIGGER IF NOT EXISTS span_doc_meta_artifact_au
AFTER UPDATE OF freshness_status, deleted_at, clean_room_tier ON artifact
WHEN OLD.freshness_status <> NEW.freshness_status
  OR COALESCE(OLD.deleted_at, -1) <> COALESCE(NEW.deleted_at, -1)
  OR OLD.clean_room_tier <> NEW.clean_room_tier
BEGIN
  UPDATE span_doc_meta
  SET freshness_status = NEW.freshness_status,
      is_deleted = CASE WHEN NEW.deleted_at IS NOT NULL THEN 1 ELSE 0 END,
      clean_room_tier = COALESCE(
        (SELECT CASE WHEN i.clean_room_tier <> 'unknown' THEN i.clean_room_tier ELSE COALESCE(NEW.clean_room_tier, 'unknown') END
         FROM item i WHERE i.id = span_doc_meta.item_id),
        COALESCE(NEW.clean_room_tier, 'unknown')
      )
  WHERE artifact_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS span_doc_meta_item_au
AFTER UPDATE OF branch_status, deleted_at, clean_room_tier ON item
WHEN OLD.branch_status <> NEW.branch_status
  OR COALESCE(OLD.deleted_at, -1) <> COALESCE(NEW.deleted_at, -1)
  OR OLD.clean_room_tier <> NEW.clean_room_tier
BEGIN
  UPDATE span_doc_meta
  SET branch_status = NEW.branch_status,
      is_deleted = CASE WHEN NEW.deleted_at IS NOT NULL THEN 1 ELSE is_deleted END,
      clean_room_tier = CASE
        WHEN NEW.clean_room_tier <> 'unknown' THEN NEW.clean_room_tier
        ELSE COALESCE((SELECT a.clean_room_tier FROM artifact a WHERE a.id = span_doc_meta.artifact_id), 'unknown')
      END
  WHERE item_id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS span_term_posting (
  scope    TEXT NOT NULL,
  kind     TEXT NOT NULL CHECK (kind IN ('e','s','b')),
  term     TEXT NOT NULL,
  span_seq INTEGER NOT NULL REFERENCES span(seq) ON DELETE CASCADE,
  tf       INTEGER NOT NULL CHECK (tf >= 1),
  PRIMARY KEY (scope, kind, term, span_seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS span_term_posting_seq
  ON span_term_posting(span_seq);
`;

function migrateStudio32To33(db: DatabaseSync): void {
  const metaCols = db.prepare("PRAGMA table_info(span_doc_meta)").all() as { name: string }[];
  if (metaCols.length > 0 && !metaCols.some((c) => c.name === "span_seq")) {
    db.exec("DROP TABLE IF EXISTS span_term_posting");
    db.exec("DROP TABLE IF EXISTS span_doc_meta");
  }
  db.exec(TERM_INDEX_DDL);
  backfillTermIndex(db);
  db.prepare(
    `INSERT INTO schema_meta(key, value) VALUES ('schema_version', '3.3')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run();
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

  const db = new DatabaseSync(options.dbPath, { defensive: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA secure_delete = ON");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec("PRAGMA temp_store = MEMORY");
    db.exec("PRAGMA cache_size = -16384");
    db.exec("PRAGMA mmap_size = 67108864");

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
      const verRow = db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      const hasSessionLog =
        (
          db
            .prepare(
              "SELECT count(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'session_log'",
            )
            .get() as { cnt: number }
        ).cnt > 0;
      if ((verRow?.value !== "3.2" && verRow?.value !== "3.3") || !hasSessionLog) {
        migrateStudio31To32(db);
      }
      const postVerRow = db
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      const hasTermSeq =
        (
          db
            .prepare(
              "SELECT count(*) AS cnt FROM pragma_table_info('span_doc_meta') WHERE name = 'span_seq'",
            )
            .get() as { cnt: number }
        ).cnt > 0;
      if (postVerRow?.value !== "3.3" || !hasTermSeq) {
        migrateStudio32To33(db);
      }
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
          db.exec("INSERT INTO span_fts(span_fts, rank) VALUES('integrity-check', 1)");
          db.exec(
            "INSERT INTO session_turn_fts(session_turn_fts, rank) VALUES('integrity-check', 1)",
          );
        } catch {
          ftsOk = false;
        }
        const fk = (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number })
          .foreign_keys;
        const rt = (db.prepare("PRAGMA recursive_triggers").get() as { recursive_triggers: number })
          .recursive_triggers;
        const sd = (db.prepare("PRAGMA secure_delete").get() as { secure_delete: number })
          .secure_delete;
        return {
          dbOk: ic.integrity_check === "ok",
          ftsOk,
          foreignKeys: fk,
          recursiveTriggers: rt,
          secureDelete: sd,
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
    db.close();
    throw err;
  }
}
