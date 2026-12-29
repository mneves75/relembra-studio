import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { IngestJobRunner } from "../connectors/runner.js";
import { sha256Hex } from "../db/chunker.js";
import { assertValidWhySaved } from "../db/hub.js";
import { normalizeDocPath } from "../docs/path.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import type { StudioPrincipal } from "../types.js";

export type ExternalDbFormat = "etch" | "engram" | "claude-mem" | "specmem";

export interface ImportDbOptions {
  readonly format: ExternalDbFormat;
  readonly sourceDbPath: string;
  readonly scope: string;
  readonly whySaved: string;
  readonly dryRun?: boolean | undefined;
  readonly replayLedgerPath?: string | undefined;
}

export interface ImportDbResult {
  readonly format: ExternalDbFormat;
  readonly scope: string;
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly imported: number;
  readonly skippedReplay: number;
  readonly failed: number;
  readonly redactedCount: number;
  readonly hashes: readonly string[];
}

interface ExtractedRecord {
  readonly sourceId: string;
  readonly title: string;
  readonly text: string;
}

const FORMAT_TABLES: Readonly<Record<ExternalDbFormat, readonly string[]>> = {
  etch: ["memories", "entries", "notes"],
  engram: ["observations", "memories"],
  "claude-mem": ["observations", "session_summaries", "memories"],
  specmem: ["memories", "entries", "facts"],
};

const ID_COLS = ["id", "memory_id", "key", "rowid"];
const TITLE_COLS = ["title", "name", "subject", "topic"];
const TEXT_COLS = ["text", "content", "body", "observation", "narrative", "summary", "value"];
const PASSWORD_KV_RE = /\b(?:password|passwd|pwd)\s*[:=]\s*\S+/gi;

function scrubText(raw: string): { readonly text: string; readonly redacted: boolean } {
  const first = scanAndRedactSecrets(raw);
  let redactedCount = first.findingsCount;
  const cleaned = first.redactedText.replace(PASSWORD_KV_RE, () => {
    redactedCount += 1;
    return "[REDACTED:password]";
  });
  return { text: cleaned, redacted: redactedCount > 0 };
}

function readHashLedger(ledgerPath: string): Set<string> {
  const st = lstatSync(ledgerPath, { throwIfNoEntry: false });
  if (!st) return new Set();
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new RangeError("replay ledger must be a regular file");
  }
  const parsed = JSON.parse(readFileSync(ledgerPath, "utf8")) as { hashes?: unknown };
  if (!Array.isArray(parsed.hashes)) return new Set();
  return new Set(parsed.hashes.filter((h): h is string => typeof h === "string"));
}

function writeHashLedger(ledgerPath: string, hashes: ReadonlySet<string>): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  const fd = openSync(ledgerPath, flags, 0o600);
  try {
    writeSync(
      fd,
      JSON.stringify({ version: 1, hashes: [...hashes].sort() }, null, 2),
      undefined,
      "utf8",
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(ledgerPath, 0o600);
}

function pickColumn(cols: ReadonlySet<string>, candidates: readonly string[]): string | undefined {
  for (const c of candidates) {
    if (cols.has(c)) return c;
  }
  return undefined;
}

function extractRecords(sourceDbPath: string, format: ExternalDbFormat): ExtractedRecord[] {
  const db = new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
      .all() as { name: string }[];
    const tableSet = new Set(tables.map((t) => t.name));
    const preferred = FORMAT_TABLES[format];
    const records: ExtractedRecord[] = [];
    for (const table of preferred) {
      if (!tableSet.has(table)) continue;
      const colRows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[];
      const cols = new Set(colRows.map((c) => c.name));
      const textCol = pickColumn(cols, TEXT_COLS);
      if (!textCol) continue;
      const idCol = pickColumn(cols, ID_COLS);
      const titleCol = pickColumn(cols, TITLE_COLS);
      const selectCols = [
        idCol ? `CAST("${idCol}" AS TEXT) AS src_id` : "CAST(rowid AS TEXT) AS src_id",
        titleCol ? `CAST("${titleCol}" AS TEXT) AS src_title` : "'' AS src_title",
        `CAST("${textCol}" AS TEXT) AS src_text`,
      ].join(", ");
      const rows = db.prepare(`SELECT ${selectCols} FROM "${table}"`).all() as {
        src_id: string | null;
        src_title: string | null;
        src_text: string | null;
      }[];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] as {
          src_id: string | null;
          src_title: string | null;
          src_text: string | null;
        };
        const text = (row.src_text ?? "").trim();
        if (!text) continue;
        records.push({
          sourceId: `${table}:${row.src_id ?? String(i + 1)}`,
          title: (row.src_title ?? "").trim() || `${format} import ${row.src_id ?? String(i + 1)}`,
          text,
        });
      }
    }
    return records;
  } finally {
    db.close();
  }
}

/**
 * Imports records from an external SQLite memory database (etch, engram, claude-mem, specmem)
 * strictly read-only into Layer 1 only, scrubbing secrets and suppressing replays with a
 * hash-only 0600 ledger. Never writes directly into Layer 3 `memories`.
 */
export async function importExternalMemoryDb(
  runner: IngestJobRunner,
  principal: StudioPrincipal,
  options: ImportDbOptions,
): Promise<ImportDbResult> {
  const whySaved = assertValidWhySaved(options.whySaved);
  const dryRun = options.dryRun ?? false;
  const records = extractRecords(options.sourceDbPath, options.format);
  const ledger = options.replayLedgerPath
    ? readHashLedger(options.replayLedgerPath)
    : new Set<string>();

  let imported = 0;
  let skippedReplay = 0;
  let failed = 0;
  let redactedCount = 0;
  const recordedHashes: string[] = [];

  for (const rec of records) {
    const normalized = rec.text.replace(/\r\n/g, "\n").trim();
    const hash = sha256Hex(`${options.format}\0${options.scope}\0${rec.sourceId}\0${normalized}`);
    if (ledger.has(hash)) {
      skippedReplay += 1;
      continue;
    }
    const scrubbedText = scrubText(normalized);
    const scrubbedTitle = scrubText(rec.title);
    if (scrubbedText.redacted || scrubbedTitle.redacted) {
      redactedCount += 1;
    }
    if (!dryRun) {
      const docPath = normalizeDocPath(`imports/${options.format}/${hash.slice(0, 16)}.md`);
      const res = await runner.submitAndWait(principal, {
        scope: options.scope,
        opId: `import_${options.format}_${hash.slice(0, 24)}`,
        modality: "agent_note",
        docPath,
        title: scrubbedTitle.text,
        text: scrubbedText.text,
        whySaved,
      });
      if (res.job.state === "completed" && res.artifact !== undefined) {
        imported += 1;
        ledger.add(hash);
        recordedHashes.push(hash);
      } else {
        failed += 1;
      }
    } else {
      imported += 1;
      recordedHashes.push(hash);
    }
  }

  if (!dryRun && options.replayLedgerPath) {
    writeHashLedger(options.replayLedgerPath, ledger);
  }

  return {
    format: options.format,
    scope: options.scope,
    dryRun,
    scanned: records.length,
    imported,
    skippedReplay,
    failed,
    redactedCount,
    hashes: recordedHashes,
  };
}
