import { chmodSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { passageCleaner, REDACTED, scanAndRedactSecrets } from "../security/secrets.js";
import { createSql, type Sql } from "./sql.js";
import { refreshIndex } from "./terms.js";

/** The library as it was, kept beside the upgraded one until the first purge. */
export const oldLibraryCopy = (dbPath: string) => `${dbPath}.schema-3.1.bak`;

/** Every copy an upgrade left beside the library, also one that was cut short. */
export function oldLibraryCopies(dbPath: string): string[] {
  const name = basename(dbPath);
  const isCopy = (file: string) =>
    file.startsWith(`${name}.`) &&
    /^(schema-3\.1\.bak|\d+\.tmp)$/.test(file.slice(name.length + 1));
  const dir = dirname(dbPath);
  return readdirSync(dir)
    .filter(isCopy)
    .map((file) => join(dir, file));
}

const createSchema = (db: DatabaseSync) =>
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));

function schemaVersion(sql: Sql): string | undefined {
  const known = sql.get(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'",
  );
  return known
    ? sql.get<{ value: string }>("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        ?.value
    : undefined;
}

/** Leaves the library on this release's schema with its search index filled, or changes nothing. */
export function prepareLibrary(db: DatabaseSync, dbPath: string): void {
  const sql = createSql(db);
  if (schemaVersion(sql) === undefined) {
    sql.transaction(() => {
      if (schemaVersion(sql) === undefined) createSchema(db);
    });
  }
  if (schemaVersion(sql) === "3.1") upgradeFrom31(db, sql, dbPath);
  const version = schemaVersion(sql);
  if (version !== "4") {
    throw new Error(`This library uses schema ${version}. This release of Studio opens schema 4.`);
  }
  refreshIndex(sql);
}

// Every table of schema 3.1, by name: relembra and the member directory have theirs in the same file.
const COPIED = [
  "scope_policy",
  "artifact",
  "item",
  "span",
  "capture_event",
  "ingest_job",
  "fact",
  "dossier",
  "dossier_claim",
  "dossier_claim_source",
  "comparison_matrix",
  "comparison_cell",
  "deletion_ledger",
  "audit_read",
  "security_audit_event",
];
const READ_ONCE = [
  "schema_meta",
  "entity",
  "citation",
  "memory_citation_bridge",
  "artifact_usage",
  "derived_purge_trail",
];
/** Held what no release reads any more, or what other rows say too. */
const DROPPED = [
  "source_account",
  "vault_envelope",
  "span_embedding",
  "unresolved_link",
  "deletion_target",
  "eval_result",
  "eval_run",
  "eval_evidence",
  "eval_question",
];
/** No release of Studio ever wrote one of these. */
const ALWAYS_EMPTY = [
  "ingest_run",
  "conversation",
  "participant",
  "participant_identifier",
  "participant_merge",
  "participant_entity_link",
  "entity_alias",
  "entity_mention",
  "attachment_ticket",
  "attachment",
];
const VIEWS = [
  "item_live",
  "fact_current",
  "v_clean_room_items",
  "v_clean_room_spans",
  "v_cemetery_stats",
];
const SEARCH_INDEXES = ["item_fts", "span_fts", "item_trigram"];
const SHARED_INDEX_NAMES = ["capture_event_artifact", "comparison_cell_item", "audit_read_at"];

/** What stops an upgrade, as a query that finds the rows this one would lose or misread. */
const REFUSALS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    ALWAYS_EMPTY.map((table) => [`rows in "${table}"`, `SELECT 1 FROM ${table}`]),
  ),
  "text that belongs to no source": "SELECT 1 FROM item WHERE artifact_id IS NULL",
  "a hidden revision of a source that is not hidden": `
    SELECT 1 FROM item i JOIN artifact a ON a.id = i.artifact_id
    WHERE i.deleted_at IS NOT NULL AND a.deleted_at IS NULL AND i.branch_status <> 'draft'`,
  "a fact without the passage it came from": "SELECT 1 FROM fact WHERE source_span_id IS NULL",
  "a GitHub source without a commit":
    "SELECT 1 FROM artifact WHERE modality = 'github_repo' AND repo_commit_sha IS NULL",
  "a snapshot without a matching revision": `SELECT 1 FROM artifact a WHERE snapshot_envelope_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM item i WHERE i.artifact_id = a.id AND i.envelope_id = a.snapshot_envelope_id)`,
  "a fact with unsupported status or missing text": `SELECT 1 FROM fact
    WHERE status NOT IN ('proposed','accepted','rejected') OR object_text IS NULL`,
  "an accepted fact without a memory": `SELECT 1 FROM fact f WHERE status = 'accepted'
    AND NOT EXISTS (SELECT 1 FROM memory_citation_bridge b
      WHERE b.item_id = f.source_item_id AND b.fact_id = f.id AND b.relembra_memory_id IS NOT NULL)`,
  "an invalid erasure record": `SELECT 1 FROM deletion_ledger WHERE reason IS NULL
    OR reason NOT IN ('owner_purge_plan','owner_purge','pending_fact_promotion')
    OR (reason <> 'owner_purge_plan' AND (proof_json IS NULL OR NOT json_valid(proof_json)))`,
};

const fromBridge = (column: string) =>
  `(SELECT ${column} FROM old_memory_citation_bridge
    WHERE item_id = o.source_item_id AND fact_id = o.id)`;

/** Columns whose value is not simply the one of the same name. `o` is the old row. */
const CHANGED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  artifact: {
    title: "COALESCE(o.title, o.canonical_key)",
    last_fetched_at: "COALESCE(o.last_fetched_at, o.first_ingested_at)",
    last_checked_at: "COALESCE(o.last_checked_at, o.last_fetched_at, o.first_ingested_at)",
    file_sha256: "CASE o.modality WHEN 'pdf_paper' THEN o.snapshot_sha256 END",
    used_at:
      "(SELECT max(at) FROM old_artifact_usage WHERE scope = o.scope AND artifact_id = o.id)",
  },
  item: {
    branch_status: `CASE WHEN o.branch_status = 'draft' AND o.deleted_at IS NOT NULL
      THEN 'retired_draft' ELSE o.branch_status END`,
    title: `COALESCE(o.context_header,
      (SELECT COALESCE(title, canonical_key) FROM old_artifact WHERE id = o.artifact_id))`,
    text: "COALESCE(o.text, '')",
  },
  span: {
    ...Object.fromEntries(
      ["text", "section_path", "file_path", "symbol_name"].map((column) => [
        column,
        `CASE WHEN o.id IN (SELECT id FROM clean_passage)
          THEN (SELECT ${column} FROM clean_passage WHERE id = o.id) ELSE o.${column} END`,
      ]),
    ),
    context_header: "COALESCE(o.context_header, '')",
    term_count: "1", // refreshIndex counts them
  },
  fact: {
    span_id: "o.source_span_id",
    subject: "(SELECT name FROM old_entity WHERE id = o.subject_entity_id)",
    text: "o.object_text",
    rationale: `(SELECT quote FROM old_citation
      WHERE owner_kind = 'fact' AND owner_id = o.id AND quote <> o.object_text)`,
    memory_id: fromBridge("relembra_memory_id"),
    decided_by: fromBridge("promoted_by"),
    decided_at: fromBridge("promoted_at"),
  },
  dossier: {
    source_purged_at: `CASE WHEN o.stale_reason = 'source_purged'
      OR EXISTS (SELECT 1 FROM lost_claim WHERE dossier_id = o.id) THEN o.updated_at END`,
  },
  dossier_claim: {
    // A stale claim no longer says whether its sources had supported or contradicted it.
    claim_status: `CASE WHEN o.claim_status IN ('supported', 'contradicted')
      THEN o.claim_status ELSE 'stale' END`,
  },
  comparison_matrix: {
    source_purged_at: `CASE WHEN o.stale_reason IN ('source_deleted', 'artifact_or_cell_deleted')
      THEN o.updated_at END`,
  },
  deletion_ledger: {
    status: `CASE
      WHEN o.status = 'pending' THEN 'partial'
      WHEN o.status = 'failed' THEN 'partial'
      ELSE o.status END`,
    // Releases before 0.10 did not write the operation or the source into a promotion.
    proof_json: `CASE o.reason
      WHEN 'pending_fact_promotion' THEN json_set(o.proof_json,
        '$.opId', COALESCE(json_extract(o.proof_json, '$.opId'),
          'promote_' || json_extract(o.proof_json, '$.factId')),
        '$.artifactId', COALESCE(json_extract(o.proof_json, '$.artifactId'),
          (SELECT artifact_id FROM old_item WHERE id = json_extract(o.proof_json, '$.itemId'))))
      ELSE o.proof_json END`,
  },
};

/** Rows left behind on purpose. */
const KEPT: Readonly<Record<string, string>> = {
  // 0.11 left the text of these claims in place when it erased the source they came from.
  dossier_claim: "o.id NOT IN (SELECT id FROM lost_claim)",
  dossier_claim_source: "o.claim_id NOT IN (SELECT id FROM lost_claim)",
  // A plan was valid for five minutes.
  deletion_ledger: "o.reason <> 'owner_purge_plan'",
};

function upgradeFrom31(db: DatabaseSync, sql: Sql, dbPath: string): void {
  for (const [what, found] of Object.entries(REFUSALS)) {
    if (sql.get(`${found} LIMIT 1`)) {
      throw new Error(
        `This library has ${what}, which this release cannot bring along. Nothing was changed: it still opens with Studio 0.11.0.`,
      );
    }
  }

  const copy = `${dbPath}.${process.pid}.tmp`;
  rmSync(copy, { force: true });
  sql.run("VACUUM INTO ?", copy);
  chmodSync(copy, 0o600);

  // References follow the names again once the new tables exist, so nothing may rewrite them now.
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
  try {
    sql.transaction(() => {
      if (schemaVersion(sql) !== "3.1") return; // Another process was faster.
      rebuild(db, sql);
      renameSync(copy, oldLibraryCopy(dbPath));
    });
  } finally {
    db.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON");
    rmSync(copy, { force: true });
  }
  db.exec("VACUUM");
}

/**
 * Up to 0.11, passages were cut before their secrets were removed, so parts of a private key could
 * stay in them, and nobody looked at the headings and names they are cited by.
 */
function cleanPassages(db: DatabaseSync, sql: Sql): void {
  db.exec(`CREATE TEMP TABLE clean_passage(
    id TEXT PRIMARY KEY, text TEXT, section_path TEXT, file_path TEXT, symbol_name TEXT)`);
  const items = "SELECT id, text FROM old_item WHERE instr(text, ?) > 0";
  const spans =
    "SELECT id, text, section_path, file_path, symbol_name FROM old_span WHERE item_id = ?";
  type Passage = { readonly id: string; readonly text: string } & Record<string, string | null>;
  for (const item of sql.all<{ id: string; text: string }>(items, REDACTED)) {
    const clean = passageCleaner(item.text);
    for (const { id, text, ...names } of sql.all<Passage>(spans, item.id)) {
      const cleanNames = Object.entries(names).map(([column, name]) => [
        column,
        name && scanAndRedactSecrets(name).redactedText,
      ]);
      sql.insert("clean_passage", { id, text: clean(text), ...Object.fromEntries(cleanNames) });
    }
  }
}

function rebuild(db: DatabaseSync, sql: Sql): void {
  const hasRequestHash =
    "SELECT 1 FROM pragma_table_info('ingest_job') WHERE name = 'request_hash'";
  if (!sql.get(hasRequestHash)) db.exec("ALTER TABLE ingest_job ADD COLUMN request_hash TEXT");

  for (const view of VIEWS) db.exec(`DROP VIEW IF EXISTS ${view}`);
  for (const index of SEARCH_INDEXES) db.exec(`DROP TABLE ${index}`);
  const old = [...COPIED, ...READ_ONCE];
  for (const table of old) db.exec(`ALTER TABLE ${table} RENAME TO old_${table}`);
  for (const index of SHARED_INDEX_NAMES) db.exec(`DROP INDEX ${index}`);
  createSchema(db);

  // A claim whose source was erased, whole or in part.
  db.exec(`CREATE TEMP TABLE lost_claim AS
    SELECT id, dossier_id FROM old_dossier_claim c
    WHERE id IN (SELECT derived_id FROM old_derived_purge_trail WHERE derived_kind = 'dossier_claim')
       OR NOT EXISTS (SELECT 1 FROM old_dossier_claim_source WHERE claim_id = c.id)`);
  cleanPassages(db, sql);
  for (const table of COPIED) {
    const columns = sql
      .all<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)
      .map(({ name }) => name);
    const values = columns.map((name) => CHANGED[table]?.[name] ?? `o.${name}`);
    db.exec(`INSERT INTO ${table}(${columns.join(", ")})
      SELECT ${values.join(", ")} FROM old_${table} o WHERE ${KEPT[table] ?? "TRUE"} ORDER BY o.rowid`);
  }
  db.exec("DROP TABLE lost_claim; DROP TABLE clean_passage");

  // Old purge receipts sometimes recorded an operation before its memory ID was known.
  db.exec(`UPDATE deletion_ledger AS d SET proof_json = json_set(proof_json, '$.memoryIds', (
    SELECT json_group_array(id) FROM (
      SELECT value AS id FROM json_each(d.proof_json, '$.memoryIds')
      UNION
      SELECT op.memory_id FROM json_each(d.proof_json, '$.opRefs') ref
      JOIN ops op ON op.principal_id = ref.value ->> '$.principalId' AND op.op_id = ref.value ->> '$.opId'
      WHERE op.memory_id IS NOT NULL
      UNION
      SELECT target_id FROM deletion_target WHERE ledger_id = d.id AND state = 'failed'
        AND target_kind = 'relembra_memory' AND target_id NOT GLOB 'prom_*'
    )
  ), '$.envelopeIds', (
    SELECT json_group_array(id) FROM (
      SELECT value AS id FROM json_each(d.proof_json, '$.envelopeIds')
      UNION
      SELECT target_id FROM deletion_target WHERE ledger_id = d.id AND state = 'failed'
        AND target_kind = 'envelope'
    )
  )) WHERE reason = 'owner_purge' AND status <> 'done'`);

  for (const table of old) db.exec(`DROP TABLE old_${table}`);
  for (const table of [...DROPPED, ...ALWAYS_EMPTY]) db.exec(`DROP TABLE ${table}`);
  for (const table of COPIED) {
    if (sql.get(`PRAGMA foreign_key_check(${table})`)) {
      throw new Error(
        `The upgrade would leave broken references in "${table}". Nothing was changed.`,
      );
    }
  }
}
