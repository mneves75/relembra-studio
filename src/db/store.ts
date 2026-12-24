import {
  type Clock,
  createRelembra,
  type EgressFilter,
  identityEgress,
  MemoryNotFoundError,
  OpConflictError,
  systemClock,
  type Trust,
} from "relembra";
import { docCanonicalKey } from "../docs/path.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import { formatMmSs, sha256Hex } from "../text.js";
import type { Artifact, CleanRoomTier, ItemKind, SpanHit, StudioPrincipal } from "../types.js";
import type { StudioDatabase } from "./database.js";
import { governance } from "./governance.js";
import { markdownPassages, type Passage } from "./passages.js";
import { columns, createSql, IN, list, newId, type Sql, type Value } from "./sql.js";
import { insertSpans } from "./terms.js";

export interface StudioHubOptions {
  readonly studioDb: StudioDatabase;
  readonly clock?: Clock | undefined;
  readonly defaultEgressFilter?: EgressFilter | undefined;
}

/** What every part of the hub works with. */
export function createStore({
  studioDb,
  clock = systemClock,
  defaultEgressFilter: egress = identityEgress,
}: StudioHubOptions) {
  const sql = createSql(studioDb.db);
  const relembra = createRelembra<StudioPrincipal>({
    store: studioDb.relembraStore,
    policy: (principal) => principal,
    clock,
    egress,
  });
  return { studioDb, sql, clock, egress, relembra, ...governance({ sql, clock }) };
}

export type Store = ReturnType<typeof createStore>;

// ------------------------------------------------------------------------------------ artifacts

export const ARTIFACT = columns(
  "a",
  `id scope modality canonical_key canonical_url title author_or_channel published_at
   first_ingested_at last_fetched_at last_checked_at freshness_ttl_days freshness_status
   http_etag http_last_modified file_sha256 repo_full_name repo_default_branch repo_commit_sha
   license_spdx clean_room_tier duration_ms doi_or_arxiv trust current_item_id`,
);

export const artifactById = (sql: Sql, id: string) =>
  sql.get<Artifact>(
    `SELECT ${ARTIFACT} FROM artifact a WHERE a.id = ? AND a.deleted_at IS NULL`,
    id,
  );

export interface ArtifactRef {
  readonly artifactId?: string | undefined;
  readonly scope?: string | undefined;
  readonly docPath?: string | undefined;
}

/** A source by id, or a document by path. One outside `scopes` answers like a missing one. */
export function resolveArtifact(sql: Sql, ref: ArtifactRef, scopes: readonly string[]): Artifact {
  const id = ref.artifactId?.trim();
  const scope = ref.scope?.trim();
  const key = id || !ref.docPath?.trim() ? null : docCanonicalKey(ref.docPath);
  const found = sql.get<Artifact>(
    `SELECT ${ARTIFACT} FROM artifact a
     WHERE a.${id ? "id" : "canonical_key"} = ? AND a.deleted_at IS NULL AND a.scope ${IN}
     ORDER BY a.scope LIMIT 1`,
    id || key,
    list(id || !scope ? scopes : scopes.filter((known) => known === scope)),
  );
  if (!found) throw new MemoryNotFoundError();
  return found;
}

/** Marks sources as reused. A source nobody uses again is what the "Reuso" area shows. */
export function markUsed(sql: Sql, artifactIds: Iterable<string>, now: number): void {
  sql.run(`UPDATE artifact SET used_at = ? WHERE id ${IN}`, now, list(artifactIds));
}

/** Nothing may be saved under a key while its purge is running. */
export function assertNotPurging(sql: Sql, scope: string, canonicalKey: string): void {
  const running = sql.get(
    `SELECT 1 FROM deletion_ledger WHERE scope = ? AND reason = 'owner_purge' AND status <> 'done'
     AND status = 'running' AND proof_json ->> '$.canonicalKey' = ?`,
    scope,
    canonicalKey,
  );
  if (running) throw new OpConflictError();
}

// -------------------------------------------------------------------------------- reading spans

const SPAN_HIT = [
  "s.seq, s.id AS spanId, i.id AS itemId, a.id AS artifactId, i.kind AS itemKind",
  "i.git_commit_sha AS repoCommitSha, COALESCE(i.license_spdx, a.license_spdx) AS licenseSpdx",
  columns("a", "scope modality title canonical_url canonical_key repo_full_name freshness_status"),
  columns("i", "clean_room_tier trust revision"),
  columns(
    "s",
    "ordinal section_path page_number time_start_ms time_end_ms file_path symbol_name text",
  ),
].join(", ");

type SpanText = Omit<SpanHit, "citation" | "score">;

function citationOf(span: SpanText): string {
  const { modality, canonicalKey, sectionPath, repoFullName, repoCommitSha, filePath } = span;
  if (modality === "pdf_paper" && span.pageNumber !== null) {
    return `[pdf · ${canonicalKey}#p.${span.pageNumber}]`;
  }
  if (modality === "video" && span.timeStartMs !== null) {
    return `[vídeo · @${formatMmSs(span.timeStartMs)}]`;
  }
  if (modality === "github_repo" && repoFullName && repoCommitSha) {
    const symbol = span.symbolName ? `#${span.symbolName}` : "";
    const place = filePath ? `:${filePath}${symbol}` : "";
    return `[github · ${repoFullName}@${repoCommitSha.slice(0, 7)}${place}]`;
  }
  return `[${modality} · ${sectionPath ?? canonicalKey}]`;
}

/** Spans by row number. `where` is a condition on `span s`, `item i` and `artifact a`. */
export function readSpans(sql: Sql, where: string, ...values: readonly Value[]) {
  const rows = sql.all<SpanText & { readonly seq: number }>(
    `SELECT ${SPAN_HIT} FROM artifact a
     JOIN item i ON i.artifact_id = a.id JOIN span s ON s.item_id = i.id WHERE ${where}`,
    ...values,
  );
  return new Map(rows.map(({ seq, ...span }) => [seq, { ...span, citation: citationOf(span) }]));
}

// ------------------------------------------------------------------------------ writing content

export function assertValidWhySaved(raw: string): string {
  if (typeof raw !== "string" || !raw.isWellFormed()) {
    throw new TypeError("whySaved must be a well-formed string");
  }
  if (raw.replace(/[\s\u200b]+/g, "").length < 12) {
    throw new RangeError(
      "whySaved must contain at least 12 non-whitespace characters (anti-firehose rule)",
    );
  }
  return raw.trim();
}

/** Removes secrets from everything about to be stored, and counts them. */
export function createRedactor() {
  let blocked = 0;
  return {
    clean(text: string): string {
      const { redactedText, findingsCount } = scanAndRedactSecrets(text);
      blocked += findingsCount;
      return redactedText;
    },
    get blocked() {
      return blocked;
    },
  };
}

/** Each write is known by who made it and the id they gave it, so a retry is recognized. */
export function assertUnusedOp(sql: Sql, principalId: string, opId: string): void {
  const used = "SELECT 1 FROM capture_event WHERE principal_id = ? AND op_id = ?";
  if (sql.get(used, principalId, opId)) throw new OpConflictError();
}

export function recordCapture(
  { sql }: Store,
  principal: StudioPrincipal,
  capture: {
    readonly artifactId: string;
    readonly opId: string;
    readonly ref: string;
    readonly why: string;
    readonly taskContext?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly at: number;
  },
): void {
  const { agent, harness, model, host } = principal.provenance;
  sql.insert("capture_event", {
    id: newId("cap"),
    artifact_id: capture.artifactId,
    principal_id: principal.id,
    op_id: capture.opId,
    raw_submitted_ref: capture.ref,
    why_saved: capture.why,
    task_context: capture.taskContext,
    tags_json: capture.tags && JSON.stringify(capture.tags),
    agent,
    harness,
    model,
    host,
    captured_at: capture.at,
  });
}

/** Drafts reserve numbers too, also after they are retired. See docs/formal/ItemRevision.tla. */
export const nextRevision = (sql: Sql, artifactId: string, kind: ItemKind): number =>
  sql.get<{ next: number }>(
    "SELECT COALESCE(max(revision), 0) + 1 AS next FROM item WHERE artifact_id = ? AND kind = ?",
    artifactId,
    kind,
  )?.next ?? 1;

export const headOf = (sql: Sql, artifactId: string, kind: ItemKind) =>
  sql.get<{ id: string; revision: number }>(
    `SELECT id, revision FROM item
     WHERE artifact_id = ? AND kind = ? AND branch_status = 'canonical'`,
    artifactId,
    kind,
  );

/**
 * Adds the next revision of one kind of content. It becomes the current one and its passages can be
 * found, unless it is a draft.
 */
export function addRevision(
  sql: Sql,
  revision: {
    readonly artifactId: string;
    readonly kind: ItemKind;
    readonly draft?: boolean;
    readonly title: string;
    readonly text: string;
    readonly passages?: readonly Passage[] | undefined;
    readonly author: string | null;
    readonly licenseSpdx: string | null;
    readonly cleanRoomTier: CleanRoomTier;
    readonly trust: Trust;
    readonly commitSha?: string | undefined;
    readonly envelopeId?: string | undefined;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    readonly at: number;
  },
) {
  const { artifactId, kind, draft = false, title, text } = revision;
  const number = nextRevision(sql, artifactId, kind);
  const superseded = draft ? undefined : headOf(sql, artifactId, kind)?.id;
  if (superseded) sql.update("item", superseded, { branch_status: "superseded_branch" });
  const id = newId("itm");
  sql.insert("item", {
    id,
    artifact_id: artifactId,
    kind,
    revision: number,
    branch_status: draft ? "draft" : "canonical",
    ingested_at: revision.at,
    clean_room_tier: revision.cleanRoomTier,
    license_spdx: revision.licenseSpdx,
    trust: revision.trust,
    supersedes_id: superseded,
    envelope_id: revision.envelopeId,
    author_raw: revision.author,
    git_commit_sha: revision.commitSha,
    title,
    text_hash: sha256Hex(text),
    text,
    metadata_json: revision.metadata && JSON.stringify(revision.metadata),
  });
  const passages = draft ? [] : (revision.passages ?? markdownPassages(title, text));
  return { id, number, superseded, spanCount: insertSpans(sql, id, passages) };
}
