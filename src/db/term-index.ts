import type { DatabaseSync, StatementSync } from "node:sqlite";
import { documentTerms } from "relembra";

export interface ExtractedSpanTerms {
  readonly dl: number;
  readonly exact: ReadonlyMap<string, number>;
  readonly stems: ReadonlyMap<string, number>;
}

export interface IndexSpanInput {
  readonly spanSeq: number;
  readonly spanId: string;
  readonly scope: string;
  readonly artifactId: string;
  readonly itemId: string;
  readonly contextHeader: string | null | undefined;
  readonly text: string;
  readonly modality: string;
  readonly itemKind: string;
  readonly cleanRoomTier: string;
  readonly freshnessStatus: string;
  readonly branchStatus: string;
  readonly ingestedAt: number;
  readonly isDeleted?: number | undefined;
}

const metaStmtCache = new WeakMap<
  DatabaseSync,
  {
    readonly upsertMeta: StatementSync;
    readonly deletePostings: StatementSync;
    readonly batchInserts: Map<number, StatementSync>;
  }
>();

function getCaches(db: DatabaseSync) {
  let c = metaStmtCache.get(db);
  if (!c) {
    c = {
      upsertMeta: db.prepare(
        `INSERT INTO span_doc_meta(
           span_seq, span_id, scope, artifact_id, item_id, dl,
           modality, item_kind, clean_room_tier, freshness_status, branch_status, ingested_at, is_deleted
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(span_seq) DO UPDATE SET
           dl = excluded.dl,
           freshness_status = excluded.freshness_status,
           branch_status = excluded.branch_status,
           clean_room_tier = excluded.clean_room_tier,
           is_deleted = excluded.is_deleted`,
      ),
      deletePostings: db.prepare("DELETE FROM span_term_posting WHERE span_seq = ?"),
      batchInserts: new Map<number, StatementSync>(),
    };
    metaStmtCache.set(db, c);
  }
  return c;
}

function getBatchInsert(db: DatabaseSync, tupleCount: number): StatementSync {
  const caches = getCaches(db);
  let stmt = caches.batchInserts.get(tupleCount);
  if (!stmt) {
    const placeholders = Array.from({ length: tupleCount }, () => "(?, ?, ?, ?, ?)").join(",");
    stmt = db.prepare(
      `INSERT INTO span_term_posting(scope, kind, term, span_seq, tf) VALUES ${placeholders}`,
    );
    caches.batchInserts.set(tupleCount, stmt);
  }
  return stmt;
}

/** Extracts normalized exact/stem term frequencies and effective length matching Studio BM25. */
export function extractSpanPostingTerms(
  contextHeader: string | null | undefined,
  text: string,
): ExtractedSpanTerms {
  const fullText = `${contextHeader ?? ""} ${text}`;
  const dt = documentTerms(fullText);
  const exact = new Map<string, number>();
  const stems = new Map<string, number>();
  for (const [k, v] of dt.exact) exact.set(k, v.kept || v.all);
  for (const [k, v] of dt.stems) stems.set(k, v.kept || v.all);
  return {
    dl: Math.max(1, dt.lengthKept || dt.lengthAll),
    exact,
    stems,
  };
}

/** Indexes one span's integer-keyed metadata and deduplicated ('b'|'e'|'s') term postings in batch. */
export function indexSpanRow(db: DatabaseSync, input: IndexSpanInput): void {
  const caches = getCaches(db);
  const { dl, exact, stems } = extractSpanPostingTerms(input.contextHeader, input.text);
  caches.upsertMeta.run(
    input.spanSeq,
    input.spanId,
    input.scope,
    input.artifactId,
    input.itemId,
    dl,
    input.modality,
    input.itemKind,
    input.cleanRoomTier,
    input.freshnessStatus,
    input.branchStatus,
    input.ingestedAt,
    input.isDeleted ?? 0,
  );
  caches.deletePostings.run(input.spanSeq);

  const rows: (string | number)[] = [];
  for (const [term, tf] of exact) {
    if (stems.get(term) === tf) {
      rows.push(input.scope, "b", term, input.spanSeq, tf);
    } else {
      rows.push(input.scope, "e", term, input.spanSeq, tf);
    }
  }
  for (const [term, tf] of stems) {
    if (exact.get(term) !== tf) {
      rows.push(input.scope, "s", term, input.spanSeq, tf);
    }
  }

  const MAX_BATCH = 48;
  let offset = 0;
  const totalTuples = rows.length / 5;
  while (offset < totalTuples) {
    const batchCount = Math.min(MAX_BATCH, totalTuples - offset);
    const slice = rows.slice(offset * 5, (offset + batchCount) * 5);
    getBatchInsert(db, batchCount).run(...slice);
    offset += batchCount;
  }
}

/** Populates missing inverted-index rows for any spans created before schema v3.3. */
export function backfillTermIndex(db: DatabaseSync): number {
  const missing = db
    .prepare(
      `SELECT
         s.seq AS span_seq,
         s.id AS span_id,
         s.scope,
         i.artifact_id,
         s.item_id,
         s.context_header,
         s.text,
         a.modality,
         i.kind AS item_kind,
         CASE WHEN i.clean_room_tier <> 'unknown' THEN i.clean_room_tier ELSE COALESCE(a.clean_room_tier, 'unknown') END AS clean_room_tier,
         a.freshness_status,
         i.branch_status,
         i.ingested_at,
         CASE WHEN a.deleted_at IS NOT NULL OR i.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS is_deleted
       FROM span s
       JOIN item i ON i.id = s.item_id AND i.scope = s.scope
       JOIN artifact a ON a.id = i.artifact_id AND a.scope = s.scope
       LEFT JOIN span_doc_meta m ON m.span_seq = s.seq
       WHERE m.span_seq IS NULL`,
    )
    .all() as {
    span_seq: number;
    span_id: string;
    scope: string;
    artifact_id: string;
    item_id: string;
    context_header: string | null;
    text: string;
    modality: string;
    item_kind: string;
    clean_room_tier: string;
    freshness_status: string;
    branch_status: string;
    ingested_at: number;
    is_deleted: number;
  }[];
  if (missing.length === 0) return 0;

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of missing) {
      indexSpanRow(db, {
        spanSeq: row.span_seq,
        spanId: row.span_id,
        scope: row.scope,
        artifactId: row.artifact_id,
        itemId: row.item_id,
        contextHeader: row.context_header,
        text: row.text,
        modality: row.modality,
        itemKind: row.item_kind,
        cleanRoomTier: row.clean_room_tier,
        freshnessStatus: row.freshness_status,
        branchStatus: row.branch_status,
        ingestedAt: row.ingested_at,
        isDeleted: row.is_deleted,
      });
    }
    db.exec("COMMIT");
    return missing.length;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
