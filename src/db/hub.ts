import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  BudgetError,
  type Clock,
  createRelembra,
  documentTerms,
  EgressDeniedError,
  type EgressFilter,
  identityEgress,
  MemoryNotFoundError,
  OpConflictError,
  type Relembra,
  ScopeDeniedError,
  systemClock,
  type Trust,
} from "relembra";
import { formatIsoDateUtc } from "../docs/date.js";
import { computeLineDiff } from "../docs/diff.js";
import { docCanonicalKey, docPathFromCanonicalKey, normalizeDocPath } from "../docs/path.js";
import { redactUrlSecrets } from "../security/canonicalize.js";
import {
  canPrincipalViewJob,
  isCleanRoomVisible,
  resolveSpdxAndTier,
  strictestCleanRoomMode,
} from "../security/policy.js";
import { sanitizeDiagnosticMessage, scanAndRedactSecrets } from "../security/secrets.js";
import { openEnvelope, sealEnvelope, shredEnvelope } from "../security/vault.js";
import type {
  Artifact,
  ArtifactRevisionEntry,
  AttachmentTicketRecord,
  AuditReadEntry,
  BackupErasureReplayResult,
  CaptureEvent,
  CemeteryStat,
  CleanRoomMode,
  CleanRoomTier,
  ComparisonCellInput,
  ComparisonMatrixRecord,
  DocumentDiffResult,
  DocumentDraftSummary,
  DossierClaimInput,
  DossierRecord,
  Embedder,
  ErasureTombstone,
  FreshnessStatus,
  IngestJob,
  ItemKind,
  LivingDocumentSummary,
  Modality,
  PartialPurgeResumeResult,
  PurgePlan,
  PurgeReceipt,
  RecallDossierHit,
  RecallExplain,
  RecallExplainNearMiss,
  RecallInput,
  RecallMemoryHit,
  RecallPendingCounts,
  RecallResult,
  ScopePolicy,
  SearchResult,
  SecurityAuditEvent,
  SetScopePolicyInput,
  SnapshotFormat,
  SpanHit,
  StudioPrincipal,
} from "../types.js";
import { type BuiltSpan, chunkStructuredMarkdown, formatMmSs, sha256Hex } from "./chunker.js";
import {
  buildSafeFtsQuery,
  cachedStmt,
  escapeXmlEvidence,
  type StudioDatabase,
  tokenizeSearchQuery,
  utf8Bytes,
} from "./database.js";

const TRUST_RANK: Readonly<Record<Trust, number>> = { untrusted: 0, agent: 1, owner: 2 };
const K1 = 1.2;
const B = 0.75;
const RRF_K = 60;
const MAX_OPEN_DRAFTS_PER_ARTIFACT = 20;
const MAX_OPEN_DRAFTS_PER_SCOPE = 100;

export function assertValidWhySaved(raw: string): string {
  if (typeof raw !== "string" || !raw.isWellFormed()) {
    throw new TypeError("whySaved must be a well-formed string");
  }
  const meaningful = raw.replace(/[\t\n\r\u00a0\u200b\ufeff ]+/g, "");
  if (meaningful.length < 12) {
    throw new RangeError(
      "whySaved must contain at least 12 non-whitespace characters (anti-firehose rule)",
    );
  }
  return raw.trim();
}

const EXPLICIT_SOURCE_DATE_SQL = `CASE
  WHEN i.sent_at IS NULL THEN NULL
  WHEN json_valid(i.metadata_json) AND json_extract(i.metadata_json, '$.hasExplicitSourceDate') = 1 THEN i.sent_at
  WHEN json_valid(i.metadata_json) AND json_extract(i.metadata_json, '$.hasExplicitSourceDate') = 0 THEN NULL
  WHEN i.sent_at <> i.ingested_at THEN i.sent_at
  ELSE NULL
END`;

const RECALL_MODALITIES = new Set<string>([
  "web_article",
  "link",
  "pdf_paper",
  "video",
  "github_repo",
  "local_doc",
  "agent_note",
]);
const RECALL_FRESHNESS = new Set<string>(["fresh_only", "all"]);
const RECALL_CLEAN_ROOM_MODES = new Set<string>(["strict_mit", "standard", "unrestricted"]);

function resolveExplicitItemSourceDate(
  sentAt: number | null,
  ingestedAt: number,
  metadataJson: string | null,
): number | null {
  if (sentAt === null) return null;
  if (metadataJson) {
    try {
      const parsed = JSON.parse(metadataJson) as { hasExplicitSourceDate?: unknown };
      if (parsed.hasExplicitSourceDate === true) return sentAt;
      if (parsed.hasExplicitSourceDate === false) return null;
    } catch {
      // Malformed legacy metadata falls back to comparing sent_at and ingested_at.
    }
  }
  return sentAt !== ingestedAt ? sentAt : null;
}

export interface UnresolvedLinkInput {
  readonly rawTarget: string;
  readonly targetKind: "wikilink" | "url" | "github_repo" | "arxiv" | "doi" | "path";
  readonly canonicalTargetKey?: string | undefined;
}

export interface AttachmentWriteInput {
  readonly id?: string | undefined;
  readonly sha256: string;
  readonly mime: string;
  readonly bytes: number;
  readonly filename: string;
  readonly kind: "image" | "audio" | "video" | "pdf" | "document" | "other";
  readonly textExtracted?: string | undefined;
  readonly extractor: string;
  readonly rawData?: Buffer | undefined;
}

export interface SubItemInput {
  readonly itemKind: ItemKind;
  readonly text: string;
  readonly contextHeader?: string | undefined;
  readonly parserVersion?: string | undefined;
  readonly spans: readonly BuiltSpan[];
  readonly attachments?: readonly AttachmentWriteInput[] | undefined;
}

export interface StoredCapture {
  readonly artifact: Artifact;
  readonly captureEvent: CaptureEvent;
  readonly deduped: boolean;
  readonly revision: number;
  readonly secretsBlocked: number;
  readonly spanCount: number;
}

export interface IngestExtractedArtifactInput {
  readonly opId: string;
  readonly scope: string;
  readonly modality: Modality;
  readonly canonicalKey: string;
  readonly canonicalUrl?: string | null | undefined;
  readonly rawSubmittedRef: string;
  readonly whySaved: string;
  readonly taskContext?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly title: string;
  readonly authorOrChannel?: string | undefined;
  readonly publishedAt?: number | undefined;
  readonly httpStatus?: number | undefined;
  readonly httpEtag?: string | null | undefined;
  readonly httpLastModified?: string | null | undefined;
  readonly snapshotContent?: Buffer | string | undefined;
  readonly snapshotFormat?: SnapshotFormat | undefined;
  readonly repoFullName?: string | undefined;
  readonly repoDefaultBranch?: string | undefined;
  readonly repoCommitSha?: string | undefined;
  readonly repoArchived?: boolean | undefined;
  readonly licenseSpdx?: string | undefined;
  readonly declaredCleanRoomTier?: CleanRoomTier | undefined;
  readonly durationMs?: number | undefined;
  readonly doiOrArxiv?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly expectedRevision?: number | undefined;
  readonly items: readonly SubItemInput[];
  readonly unresolvedLinks?: readonly UnresolvedLinkInput[] | undefined;
  readonly extractorUsed: string;
  readonly ssrfPolicyOk: boolean;
}

export interface SearchQueryInput {
  readonly query: string;
  readonly scopes?: readonly string[] | undefined;
  readonly modality?: Modality | undefined;
  readonly freshness?: "fresh_only" | "all" | undefined;
  readonly asOf?: number | undefined;
  readonly limit?: number | undefined;
  readonly maxPerArtifact?: number | undefined;
  readonly minScore?: number | undefined;
  readonly mode?: "lexical" | "semantic" | "hybrid" | undefined;
  readonly cleanRoomMode?: CleanRoomMode | undefined;
}

export interface ProposedFactRow {
  readonly id: string;
  readonly scope: string;
  readonly subjectName: string;
  readonly predicate: string;
  readonly objectText: string;
  readonly status: string;
  readonly sourceItemId: string | null;
  readonly sourceSpanId: string | null;
  readonly createdAt: number;
}

export interface StudioHubOptions {
  readonly studioDb: StudioDatabase;
  readonly clock?: Clock | undefined;
  readonly embedder?: Embedder | undefined;
  readonly defaultEgressFilter?: EgressFilter | undefined;
}

function quantizeInt8(vec: Int8Array, other: Int8Array): number {
  const len = Math.min(vec.length, other.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i++) {
    const a = vec[i] ?? 0;
    const b = other[i] ?? 0;
    dot += a * b;
    na += a * a;
    nb += b * b;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

export function buildSpanCitation(row: {
  readonly modality: Modality;
  readonly canonicalKey: string;
  readonly sectionPath: string | null;
  readonly pageNumber: number | null;
  readonly timeStartMs: number | null;
  readonly repoFullName: string | null;
  readonly repoCommitSha: string | null;
  readonly filePath: string | null;
  readonly symbolName: string | null;
}): string {
  if (row.modality === "pdf_paper" && row.pageNumber !== null) {
    return `[pdf · ${row.canonicalKey}#p.${row.pageNumber}]`;
  }
  if (row.modality === "video" && row.timeStartMs !== null) {
    const sec = row.sectionPath?.includes("slide=") ? ` · ${row.sectionPath.split(":").pop()}` : "";
    return `[vídeo · @${formatMmSs(row.timeStartMs)}${sec}]`;
  }
  if (row.modality === "github_repo" && row.repoFullName && row.repoCommitSha) {
    const sha7 = row.repoCommitSha.slice(0, 7);
    if (row.filePath) {
      return `[github · ${row.repoFullName}@${sha7}:${row.filePath}${row.symbolName ? `#${row.symbolName}` : ""}]`;
    }
    return `[github · ${row.repoFullName}@${sha7}]`;
  }
  return `[${row.modality} · ${row.sectionPath ?? row.canonicalKey}]`;
}

const DENIAL_EVENT_TYPES = new Set(["auth_denied", "host_origin_denied", "launch_code_denied"]);
// Rate-limited like the denials but never pruned with them: it takes a valid owner or agent token
// to cause one, so a flood of anonymous denials must not push it out of the trail.
const RATE_LIMITED_EVENT_TYPES = new Set([
  ...DENIAL_EVENT_TYPES,
  "local_credential_on_public_origin",
]);
const DENIAL_WINDOW_MS = 60_000;
const MAX_DENIAL_PER_WINDOW = 10;
const MAX_DENIAL_ROWS = 500;

// Every hub in this process must recognize active promotion UUIDs during recovery.
const inProcessPromotions = new Set<string>();

class FactReviewConflict extends OpConflictError {
  constructor(promoting: boolean) {
    super();
    this.message = promoting
      ? "This fact is being promoted. Wait for completion. After a crash, stop other writers before using POST /api/purge/resume as owner. This also resumes unfinished purges."
      : "This fact has already been decided.";
  }
}

// Resolve duplicate slugs only among readable scopes, with exact IDs taking precedence.
function scopedSelection(scopes: string[], key?: string) {
  const filter = `WHERE scope IN (${scopes.map(() => "?").join(", ")})`;
  return key === undefined
    ? { where: `${filter} ORDER BY updated_at DESC`, params: scopes }
    : {
        where: `${filter} AND (id = ? OR slug = ?) ORDER BY (id = ?) DESC, scope ASC LIMIT 1`,
        params: [...scopes, key, key, key],
      };
}

function parseProofJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function toIngestJob(r: Record<string, unknown>): IngestJob {
  return {
    taskId: r["task_id"] as string,
    scope: r["scope"] as string,
    principalId: r["principal_id"] as string,
    opId: r["op_id"] as string,
    artifactId: (r["artifact_id"] as string | null) ?? null,
    captureEventId: (r["capture_event_id"] as string | null) ?? null,
    submittedUrl: (r["submitted_url"] as string | null) ?? null,
    modality: r["modality"] as IngestJob["modality"],
    state: r["state"] as IngestJob["state"],
    progressPct: r["progress_pct"] as number,
    stage: (r["stage"] as string | null) ?? null,
    retriable: r["retriable"] === 1,
    attempts: r["attempts"] as number,
    maxAttempts: r["max_attempts"] as number,
    extractorUsed: (r["extractor_used"] as string | null) ?? null,
    ssrfPolicyOk: r["ssrf_policy_ok"] === 1,
    errorCode: (r["error_code"] as string | null) ?? null,
    errorDetail: (r["error_detail"] as string | null) ?? null,
    resultJson: (r["result_json"] as string | null) ?? null,
    createdAt: r["created_at"] as number,
    updatedAt: r["updated_at"] as number,
    expiresAt: r["expires_at"] as number,
  };
}

export class StudioHub {
  readonly db: StudioDatabase["db"];
  readonly relembra: Relembra<StudioPrincipal>;
  private readonly studioDb: StudioDatabase;
  private readonly clock: Clock;
  private readonly embedder: Embedder | undefined;
  private readonly defaultEgress: EgressFilter;
  private readonly inProcessPurges = new Set<string>();
  private readonly denialWindow = new Map<string, { windowStart: number; count: number }>();

  constructor(options: StudioHubOptions) {
    this.studioDb = options.studioDb;
    this.db = options.studioDb.db;
    this.clock = options.clock ?? systemClock;
    this.embedder = options.embedder;
    this.defaultEgress = options.defaultEgressFilter ?? identityEgress;
    this.relembra = createRelembra<StudioPrincipal>({
      store: options.studioDb.relembraStore,
      policy: (principal) => ({
        id: principal.id,
        readable: [...principal.readable],
        writable: [...principal.writable],
        promotable: [...principal.promotable],
        owned: [...principal.owned],
        pinnable: [...principal.pinnable],
        trustCeiling: principal.trustCeiling,
      }),
      clock: this.clock,
      egress: this.defaultEgress,
    });
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore unwind rollback failure
        }
      }
      throw err;
    }
  }

  private requireReadableScopes(
    principal: StudioPrincipal,
    requested?: readonly string[] | undefined,
  ): string[] {
    if (requested === undefined || requested.length === 0) {
      return [...new Set(principal.readable)];
    }
    const unique = [...new Set(requested)];
    for (const s of unique) {
      if (!principal.readable.includes(s)) throw new ScopeDeniedError("read");
    }
    return unique;
  }

  private requireWritableScope(principal: StudioPrincipal, scope: string): void {
    if (!principal.writable.includes(scope)) throw new ScopeDeniedError("write");
  }

  private requireOwnedScope(principal: StudioPrincipal, scope: string): void {
    if (!principal.owned.includes(scope)) throw new ScopeDeniedError("own");
  }

  private resolveScopePolicyRow(scope: string): ScopePolicy {
    return this.mapScopePolicy(
      scope,
      cachedStmt(this.db, "SELECT * FROM scope_policy WHERE scope = ?").get(scope),
    );
  }

  private readScopePolicies(scopes: string[]): ScopePolicy[] {
    if (scopes.length <= 1) return scopes.map((s) => this.resolveScopePolicyRow(s));
    const rows = cachedStmt(
      this.db,
      "SELECT * FROM scope_policy WHERE scope IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(scopes));
    const policies = new Map(rows.map((row) => [row["scope"], row]));
    return scopes.map((scope) => this.mapScopePolicy(scope, policies.get(scope)));
  }

  private mapScopePolicy(scope: string, row: Record<string, unknown> | undefined): ScopePolicy {
    if (!row) {
      const isClient = scope.startsWith("client/");
      return {
        scope,
        allowExternalFetch: !isClient,
        allowExternalApis: false,
        cleanRoomMode: isClient ? "strict_mit" : "standard",
        defaultFreshnessDays: 30,
        retentionDays: null,
        updatedAt: 0,
      };
    }
    return {
      scope: row["scope"] as string,
      allowExternalFetch: row["allow_external_fetch"] === 1,
      allowExternalApis: row["allow_external_apis"] === 1,
      cleanRoomMode: row["clean_room_mode"] as CleanRoomMode,
      defaultFreshnessDays: row["default_freshness_days"] as number,
      retentionDays: (row["retention_days"] as number | null) ?? null,
      updatedAt: row["updated_at"] as number,
    };
  }

  getScopePolicy(principal: StudioPrincipal, scope: string): ScopePolicy {
    if (!principal.readable.includes(scope) && !principal.owned.includes(scope)) {
      throw new ScopeDeniedError("read");
    }
    return this.resolveScopePolicyRow(scope);
  }

  listScopePolicies(principal: StudioPrincipal): ScopePolicy[] {
    const allowed = new Set([...principal.readable, ...principal.owned]);
    return this.readScopePolicies([...allowed].sort());
  }

  setScopePolicy(principal: StudioPrincipal, input: SetScopePolicyInput): ScopePolicy {
    this.requireOwnedScope(principal, input.scope);
    const existing = this.resolveScopePolicyRow(input.scope);
    const isClient = input.scope.startsWith("client/");
    const allowExternalFetch = input.allowExternalFetch ?? existing.allowExternalFetch;
    const allowExternalApis = input.allowExternalApis ?? existing.allowExternalApis;
    if (isClient && (allowExternalFetch || allowExternalApis)) {
      throw new ScopeDeniedError("own");
    }
    const cleanRoomMode = input.cleanRoomMode ?? existing.cleanRoomMode;
    const defaultFreshnessDays = input.defaultFreshnessDays ?? existing.defaultFreshnessDays;
    const retentionDays =
      input.retentionDays === undefined ? existing.retentionDays : input.retentionDays;
    const now = this.clock.now();

    this.db
      .prepare(
        `INSERT INTO scope_policy(scope, allow_external_fetch, allow_external_apis, clean_room_mode, default_freshness_days, retention_days, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET
           allow_external_fetch = excluded.allow_external_fetch,
           allow_external_apis = excluded.allow_external_apis,
           clean_room_mode = excluded.clean_room_mode,
           default_freshness_days = excluded.default_freshness_days,
           retention_days = excluded.retention_days,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.scope,
        allowExternalFetch ? 1 : 0,
        allowExternalApis ? 1 : 0,
        cleanRoomMode,
        defaultFreshnessDays,
        retentionDays,
        now,
      );

    this.recordSecurityEvent({
      actor: principal.id,
      eventType: "policy_updated",
      scope: input.scope,
      outcome: "ok",
      detail: `mode=${cleanRoomMode} fetch=${allowExternalFetch ? 1 : 0} apis=${allowExternalApis ? 1 : 0}`,
    });

    return this.resolveScopePolicyRow(input.scope);
  }

  recordSecurityEvent(entry: {
    readonly actor: string;
    readonly eventType: string;
    readonly scope?: string | null | undefined;
    readonly outcome: string;
    readonly detail?: string | null | undefined;
  }): void {
    const now = this.clock.now();
    const isDenial = DENIAL_EVENT_TYPES.has(entry.eventType);
    if (RATE_LIMITED_EVENT_TYPES.has(entry.eventType)) {
      const bucket = this.denialWindow.get(entry.eventType);
      if (!bucket || now - bucket.windowStart >= DENIAL_WINDOW_MS) {
        this.denialWindow.set(entry.eventType, { windowStart: now, count: 1 });
      } else {
        bucket.count += 1;
        if (bucket.count > MAX_DENIAL_PER_WINDOW) {
          return;
        }
      }
    }

    const safeDetail =
      entry.detail === undefined || entry.detail === null
        ? null
        : sanitizeDiagnosticMessage(entry.detail, 240);
    this.db
      .prepare(
        `INSERT INTO security_audit_event(id, at, actor, event_type, scope, outcome, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `sec_${randomUUID()}`,
        now,
        entry.actor,
        entry.eventType,
        entry.scope ?? null,
        entry.outcome,
        safeDetail,
      );

    if (isDenial) {
      this.db
        .prepare(
          `DELETE FROM security_audit_event
           WHERE id IN (
             SELECT id FROM security_audit_event
             WHERE event_type IN ('auth_denied', 'host_origin_denied', 'launch_code_denied')
             ORDER BY at DESC, id DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(MAX_DENIAL_ROWS);
    }
  }

  listSecurityEvents(principal: StudioPrincipal, limit = 100): SecurityAuditEvent[] {
    if (principal.actorKind !== "human" || principal.trustCeiling !== "owner") {
      return [];
    }
    const safeLimit = Math.max(1, Math.trunc(limit));
    const nonDenials = this.db
      .prepare(
        `SELECT * FROM security_audit_event
         WHERE event_type NOT IN ('auth_denied', 'host_origin_denied', 'launch_code_denied')
         ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(safeLimit) as Record<string, unknown>[];
    const denials = this.db
      .prepare(
        `SELECT * FROM security_audit_event
         WHERE event_type IN ('auth_denied', 'host_origin_denied', 'launch_code_denied')
         ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(safeLimit) as Record<string, unknown>[];

    let selected: Record<string, unknown>[];
    if (nonDenials.length + denials.length <= safeLimit) {
      selected = [...nonDenials, ...denials];
    } else {
      const keepNonDenials = Math.min(
        nonDenials.length,
        Math.max(Math.ceil(safeLimit * 0.6), safeLimit - denials.length),
      );
      const keepDenials = Math.max(0, safeLimit - keepNonDenials);
      selected = [...nonDenials.slice(0, keepNonDenials), ...denials.slice(0, keepDenials)];
    }

    selected.sort((a, b) => Number(b["at"]) - Number(a["at"]));
    return selected.map((r) => ({
      id: r["id"] as string,
      at: r["at"] as number,
      actor: r["actor"] as string,
      eventType: r["event_type"] as string,
      scope: (r["scope"] as string | null) ?? null,
      outcome: r["outcome"] as string,
      detail: (r["detail"] as string | null) ?? null,
    }));
  }

  /** Changes whenever another connection or process commits to this database. */
  externalVersion(): unknown {
    return this.db.prepare("PRAGMA data_version").get()?.["data_version"];
  }

  recordAudit(entry: {
    readonly actor: string;
    readonly action: string;
    readonly scope: string;
    readonly queryHash?: string | null | undefined;
    readonly resultCount?: number | null | undefined;
    readonly egress?: boolean | undefined;
    readonly detail?: string | null | undefined;
  }): string {
    const id = `aud_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO audit_read(id, at, actor, action, scope, query_hash, result_count, egress, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        this.clock.now(),
        entry.actor,
        entry.action,
        entry.scope,
        entry.queryHash ?? null,
        entry.resultCount ?? null,
        entry.egress ? 1 : 0,
        entry.detail ?? null,
      );
    return id;
  }

  /**
   * A scope's owner sees every reader's trail there. Anyone else sees only the rows they caused,
   * so sharing a scope never reveals what colleagues searched for.
   */
  listAuditReads(principal: StudioPrincipal, limit = 100): AuditReadEntry[] {
    const owned = [...new Set(principal.owned)];
    const readableOnly = [...new Set(principal.readable)].filter((s) => !owned.includes(s));
    const clauses: string[] = [];
    const params: string[] = [];
    if (owned.length > 0) {
      clauses.push(`scope IN (${owned.map(() => "?").join(", ")})`);
      params.push(...owned);
    }
    if (readableOnly.length > 0) {
      clauses.push(`(actor = ? AND scope IN (${readableOnly.map(() => "?").join(", ")}))`);
      params.push(principal.id, ...readableOnly);
    }
    if (clauses.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM audit_read WHERE ${clauses.join(" OR ")} ORDER BY at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      at: r["at"] as number,
      actor: r["actor"] as string,
      action: r["action"] as string,
      scope: r["scope"] as string,
      queryHash: (r["query_hash"] as string | null) ?? null,
      resultCount: (r["result_count"] as number | null) ?? null,
      egress: r["egress"] === 1,
      detail: (r["detail"] as string | null) ?? null,
    }));
  }

  /** Drafts and hidden rows reserve numbers too. See ItemRevision in docs/formal/README.md. */
  nextRevision(logicalId: string): number {
    const row = cachedStmt(
      this.db,
      "SELECT COALESCE(MAX(revision), 0) + 1 AS nextRev FROM item WHERE logical_id = ?",
    ).get(logicalId) as { nextRev: number };
    return row.nextRev;
  }

  /** `onStored` runs in the same transaction: if it throws, nothing is stored. */
  ingestExtractedArtifact(
    principal: StudioPrincipal,
    input: IngestExtractedArtifactInput,
    onStored?: (stored: StoredCapture) => void,
  ): StoredCapture {
    this.requireWritableScope(principal, input.scope);
    const whySaved = assertValidWhySaved(input.whySaved);
    if (
      input.publishedAt !== undefined &&
      (typeof input.publishedAt !== "number" ||
        !Number.isSafeInteger(input.publishedAt) ||
        !Number.isFinite(new Date(input.publishedAt).getTime()))
    ) {
      throw new RangeError("publishedAt must be a valid epoch timestamp in ms");
    }
    const now = this.clock.now();
    const { licenseSpdx, cleanRoomTier } = resolveSpdxAndTier(
      input.licenseSpdx,
      input.declaredCleanRoomTier ??
        (input.modality === "agent_note" || input.modality === "local_doc"
          ? "owner_authored"
          : undefined),
    );

    const effectiveTrust: Trust =
      input.modality === "agent_note" && TRUST_RANK[principal.trustCeiling] >= TRUST_RANK["agent"]
        ? "agent"
        : "untrusted";

    // Pre-ingest secret scanning over textual metadata, snapshot, and item text/spans/attachments
    let secretsBlocked = 0;
    const scanTextField = (val: string): string => {
      const res = scanAndRedactSecrets(val);
      secretsBlocked += res.findingsCount;
      return res.redactedText;
    };

    const safeTitle = scanTextField(input.title);
    const safeAuthor =
      input.authorOrChannel !== undefined ? scanTextField(input.authorOrChannel) : undefined;
    const safeRawRef = scanTextField(redactUrlSecrets(input.rawSubmittedRef));
    const safeTaskCtx =
      input.taskContext !== undefined ? scanTextField(input.taskContext) : undefined;
    const safeTags = input.tags !== undefined ? input.tags.map((t) => scanTextField(t)) : undefined;

    let safeSnapshotBuf: Buffer | undefined;
    if (input.snapshotContent !== undefined) {
      const isTextSnapshot =
        typeof input.snapshotContent === "string" ||
        input.snapshotFormat === undefined ||
        input.snapshotFormat === "singlefile_html" ||
        input.snapshotFormat === "markdown" ||
        input.snapshotFormat === "json";
      if (isTextSnapshot) {
        const asText =
          typeof input.snapshotContent === "string"
            ? input.snapshotContent
            : input.snapshotContent.toString("utf8");
        safeSnapshotBuf = Buffer.from(scanTextField(asText), "utf8");
      } else {
        safeSnapshotBuf = input.snapshotContent;
      }
    }

    const isDocKey = input.canonicalKey.startsWith("doc:");
    const cleanedItems = input.items.map((item) => {
      const cleanItemText = scanTextField(item.text);
      const cleanItemHeader =
        item.contextHeader !== undefined ? scanTextField(item.contextHeader) : undefined;
      const cleanedSpans = item.spans.map((sp) => {
        const cleanSpanText = scanTextField(sp.text);
        const cleanSpanHeader = scanTextField(sp.contextHeader);
        return {
          ...sp,
          text: cleanSpanText,
          contextHeader: cleanSpanHeader,
          textHash: sha256Hex(cleanSpanText),
        };
      });
      const cleanedAtts = item.attachments?.map((att) => ({
        ...att,
        ...(att.textExtracted !== undefined
          ? { textExtracted: scanTextField(att.textExtracted) }
          : {}),
      }));
      return {
        ...item,
        itemKind: isDocKey ? ("project_doc" as ItemKind) : item.itemKind,
        text: cleanItemText,
        contextHeader: cleanItemHeader,
        spans: cleanedSpans,
        attachments: cleanedAtts,
      };
    });

    const ttlDays =
      input.modality === "github_repo"
        ? 14
        : input.modality === "web_article"
          ? 60
          : input.modality === "pdf_paper" || input.modality === "video"
            ? 180
            : this.resolveScopePolicyRow(input.scope).defaultFreshnessDays;

    const createdEnvIds: string[] = [];
    try {
      return this.runImmediate(() => {
        const existingOp = this.db
          .prepare("SELECT * FROM capture_event WHERE principal_id = ? AND op_id = ?")
          .get(principal.id, input.opId) as Record<string, unknown> | undefined;

        if (existingOp) {
          if (existingOp["scope"] !== input.scope) throw new OpConflictError();
          const existingArt = this.readArtifactById(existingOp["artifact_id"] as string);
          if (!existingArt) throw new OpConflictError();
          if (existingArt.canonicalKey !== input.canonicalKey) throw new OpConflictError();
          const stored = {
            artifact: existingArt,
            captureEvent: this.mapCaptureEvent(existingOp),
            deduped: true,
            revision: 1,
            secretsBlocked: 0,
            spanCount: 0,
          };
          onStored?.(stored);
          return stored;
        }

        // Fence concurrent ingestion of the same (scope, canonicalKey) while executePurge is active
        const activePurges = this.db
          .prepare(
            "SELECT proof_json FROM deletion_ledger WHERE scope = ? AND reason = 'owner_purge' AND status = 'running'",
          )
          .all(input.scope) as { proof_json: string | null }[];
        for (const ap of activePurges) {
          if (!ap.proof_json) continue;
          try {
            const parsed = JSON.parse(ap.proof_json) as { canonicalKey?: string };
            if (parsed.canonicalKey === input.canonicalKey) {
              throw new OpConflictError();
            }
          } catch (err) {
            if (err instanceof OpConflictError) throw err;
          }
        }

        const existingArtifactRow = this.db
          .prepare(
            "SELECT * FROM artifact WHERE scope = ? AND canonical_key = ? AND deleted_at IS NULL",
          )
          .get(input.scope, input.canonicalKey) as Record<string, unknown> | undefined;

        if (input.expectedRevision !== undefined) {
          if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
            throw new RangeError("expectedRevision must be a non-negative integer");
          }
          const primaryKindCheck = cleanedItems[0]?.itemKind;
          let currentHeadRev = 0;
          if (existingArtifactRow && primaryKindCheck !== undefined) {
            const logicalHead = this.db
              .prepare(
                `SELECT revision FROM item
                 WHERE logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
              )
              .get(`${input.scope}::${input.canonicalKey}::${primaryKindCheck}`) as
              | { revision: number }
              | undefined;
            if (logicalHead) {
              currentHeadRev = logicalHead.revision;
            } else if (existingArtifactRow["current_item_id"]) {
              const artHead = this.db
                .prepare(
                  `SELECT revision FROM item
                   WHERE id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
                )
                .get(existingArtifactRow["current_item_id"] as string) as
                | { revision: number }
                | undefined;
              currentHeadRev = artHead?.revision ?? 0;
            }
          }
          if (currentHeadRev !== input.expectedRevision) {
            throw new OpConflictError();
          }
        }

        let envelopeId: string | null = null;
        let snapshotSha256: string | null = null;
        if (safeSnapshotBuf !== undefined) {
          const envId = `env_${randomUUID().replace(/-/g, "")}`;
          const sealed = sealEnvelope(this.studioDb.vaultDir, envId, safeSnapshotBuf);
          createdEnvIds.push(envId);
          envelopeId = envId;
          snapshotSha256 = sha256Hex(safeSnapshotBuf);
          this.db
            .prepare(
              `INSERT INTO vault_envelope(
                 id, scope, source, account_id, key_id, cipher, vault_path,
                 ciphertext_sha256, plaintext_bytes, raw_archive_retained, created_at
               ) VALUES (?, ?, ?, ?, ?, 'aes-256-gcm', ?, ?, ?, 1, ?)`,
            )
            .run(
              envId,
              input.scope,
              input.modality,
              this.studioDb.defaultAccountId,
              sealed.keyId,
              sealed.vaultPath,
              sealed.ciphertextSha256,
              sealed.plaintextBytes,
              now,
            );
        }

        let artifactId: string;
        if (existingArtifactRow) {
          artifactId = existingArtifactRow["id"] as string;
        } else {
          artifactId = `art_${randomUUID()}`;
          this.db
            .prepare(
              `INSERT INTO artifact(
                 id, scope, modality, canonical_key, canonical_url, title, author_or_channel,
                 published_at, first_ingested_at, last_fetched_at, last_checked_at,
                 freshness_ttl_days, freshness_status, http_status, http_etag, http_last_modified,
                 snapshot_envelope_id, snapshot_sha256, snapshot_format,
                 repo_full_name, repo_default_branch, repo_commit_sha, repo_archived,
                 license_spdx, clean_room_tier, duration_ms, doi_or_arxiv, trust, metadata_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'fresh', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              artifactId,
              input.scope,
              input.modality,
              input.canonicalKey,
              input.canonicalUrl ?? null,
              safeTitle,
              safeAuthor ?? null,
              input.publishedAt ?? null,
              now,
              now,
              now,
              ttlDays,
              input.httpStatus ?? null,
              input.httpEtag ?? null,
              input.httpLastModified ?? null,
              envelopeId,
              snapshotSha256,
              input.snapshotFormat ?? null,
              input.repoFullName ?? null,
              input.repoDefaultBranch ?? null,
              input.repoCommitSha ?? null,
              input.repoArchived === undefined ? null : input.repoArchived ? 1 : 0,
              licenseSpdx,
              cleanRoomTier,
              input.durationMs ?? null,
              input.doiOrArxiv ?? null,
              effectiveTrust,
              input.metadata === undefined ? null : JSON.stringify(input.metadata),
            );
        }

        const captureId = `cap_${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO capture_event(
               id, scope, artifact_id, principal_id, op_id, raw_submitted_ref,
               why_saved, task_context, tags_json, agent, harness, model, host, captured_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            captureId,
            input.scope,
            artifactId,
            principal.id,
            input.opId,
            safeRawRef,
            scanTextField(whySaved),
            safeTaskCtx ?? null,
            safeTags === undefined ? null : JSON.stringify(safeTags),
            principal.provenance.agent,
            principal.provenance.harness,
            principal.provenance.model,
            principal.provenance.host,
            now,
          );

        let maxRevision = 1;
        let totalSpans = 0;
        let primaryItemId: string | null = null;

        // ItemRevision.tla: drafts and hidden rows reserve numbers, but only a live
        // canonical head can be superseded. Both lookups use unique indexes.
        const advanceRevision = this.db.prepare(
          `SELECT COALESCE(MAX(revision), 0) + 1 AS nextRevision,
                  (SELECT id FROM item WHERE logical_id = ?
                   AND branch_status = 'canonical' AND deleted_at IS NULL) AS supersedesId
           FROM item WHERE logical_id = ?`,
        );
        const primaryKind = cleanedItems[0]?.itemKind;
        for (const subItem of cleanedItems) {
          const logicalId = `${input.scope}::${input.canonicalKey}::${subItem.itemKind}`;
          const { nextRevision, supersedesId } = advanceRevision.get(logicalId, logicalId) as {
            nextRevision: number;
            supersedesId: string | null;
          };
          maxRevision = Math.max(maxRevision, nextRevision);

          if (supersedesId !== null) {
            this.db
              .prepare("UPDATE item SET branch_status = 'superseded_branch' WHERE id = ?")
              .run(supersedesId);
          }

          const itemId = `itm_${randomUUID()}`;
          if (subItem.itemKind === primaryKind) primaryItemId = itemId;
          const itemTextHash = sha256Hex(subItem.text);
          this.db
            .prepare(
              `INSERT INTO item(
               id, scope, artifact_id, logical_id, revision, supersedes_id, branch_status,
               source, account_id, envelope_id, synthetic_key, id_quality, kind,
               author_raw, source_url, git_commit_sha, sent_at, ingested_at,
               text, context_header, text_hash, raw_ref, raw_sha256, parser_version,
               license_spdx, clean_room_tier, trust, metadata_json
             ) VALUES (?, ?, ?, ?, ?, ?, 'canonical', ?, ?, ?, ?, 'synthetic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              itemId,
              input.scope,
              artifactId,
              logicalId,
              nextRevision,
              supersedesId,
              input.modality,
              this.studioDb.defaultAccountId,
              envelopeId,
              `${input.canonicalKey}:${subItem.itemKind}:${itemId}`,
              subItem.itemKind,
              safeAuthor ?? null,
              input.canonicalUrl ?? null,
              input.repoCommitSha ?? null,
              input.publishedAt ?? null,
              now,
              subItem.text,
              subItem.contextHeader ?? safeTitle,
              itemTextHash,
              safeRawRef,
              snapshotSha256 ?? itemTextHash,
              subItem.parserVersion ?? input.extractorUsed,
              licenseSpdx,
              cleanRoomTier,
              effectiveTrust,
              JSON.stringify({
                hasExplicitSourceDate:
                  input.publishedAt !== undefined && input.publishedAt !== null,
              }),
            );

          const attMap = new Map<string, string>();
          for (const att of subItem.attachments ?? []) {
            const attId = `att_${randomUUID()}`;
            let attEnvId: string | null = null;
            if (att.rawData) {
              attEnvId = `env_${randomUUID().replace(/-/g, "")}`;
              const sealed = sealEnvelope(this.studioDb.vaultDir, attEnvId, att.rawData);
              createdEnvIds.push(attEnvId);
              this.db
                .prepare(
                  `INSERT INTO vault_envelope(
                   id, scope, source, account_id, key_id, cipher, vault_path,
                   ciphertext_sha256, plaintext_bytes, raw_archive_retained, created_at
                 ) VALUES (?, ?, ?, ?, ?, 'aes-256-gcm', ?, ?, ?, 1, ?)`,
                )
                .run(
                  attEnvId,
                  input.scope,
                  att.kind,
                  this.studioDb.defaultAccountId,
                  sealed.keyId,
                  sealed.vaultPath,
                  sealed.ciphertextSha256,
                  sealed.plaintextBytes,
                  now,
                );
            }
            this.db
              .prepare(
                `INSERT INTO attachment(
                 id, item_id, envelope_id, sha256, mime, bytes, filename, kind, text_extracted, extractor
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                attId,
                itemId,
                attEnvId,
                att.sha256,
                att.mime,
                att.bytes,
                att.filename,
                att.kind,
                att.textExtracted ?? null,
                att.extractor,
              );
            if (att.id) attMap.set(att.id, attId);
            attMap.set(attId, attId);
          }

          const spansToInsert =
            subItem.spans.length > 0
              ? subItem.spans
              : chunkStructuredMarkdown({
                  title: safeTitle,
                  text: subItem.text,
                });

          const insertSpan = this.db.prepare(
            `INSERT INTO span(
             id, scope, item_id, ordinal, start_offset, end_offset, text, context_header,
             text_hash, section_path, time_start_ms, time_end_ms, page_number,
             file_path, symbol_name, keyframe_attachment_id, parser_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );

          for (let idx = 0; idx < spansToInsert.length; idx++) {
            const sp = spansToInsert[idx] as BuiltSpan;
            const spanId = `spn_${randomUUID()}`;
            insertSpan.run(
              spanId,
              input.scope,
              itemId,
              idx,
              sp.startOffset,
              sp.endOffset,
              sp.text,
              sp.contextHeader,
              sp.textHash,
              sp.sectionPath,
              sp.timeStartMs,
              sp.timeEndMs,
              sp.pageNumber,
              sp.filePath,
              sp.symbolName,
              sp.keyframeAttachmentId ? (attMap.get(sp.keyframeAttachmentId) ?? null) : null,
              subItem.parserVersion ?? input.extractorUsed,
            );
            totalSpans += 1;
          }

          if (input.unresolvedLinks && input.unresolvedLinks.length > 0) {
            const insertLink = this.db.prepare(
              `INSERT OR IGNORE INTO unresolved_link(
               id, scope, from_item_id, raw_target, target_kind, canonical_target_key, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const ul of input.unresolvedLinks) {
              insertLink.run(
                `lnk_${randomUUID()}`,
                input.scope,
                itemId,
                ul.rawTarget,
                ul.targetKind,
                ul.canonicalTargetKey ?? null,
                now,
              );
            }
          }
        }

        if (existingArtifactRow) {
          this.db
            .prepare(
              `UPDATE artifact
             SET title = ?, author_or_channel = COALESCE(?, author_or_channel),
                 published_at = ?,
                 last_fetched_at = ?, last_checked_at = ?, freshness_status = 'fresh',
                 http_status = COALESCE(?, http_status),
                 http_etag = COALESCE(?, http_etag),
                 http_last_modified = COALESCE(?, http_last_modified),
                 snapshot_envelope_id = COALESCE(?, snapshot_envelope_id),
                 snapshot_sha256 = COALESCE(?, snapshot_sha256),
                 snapshot_format = COALESCE(?, snapshot_format),
                 repo_commit_sha = COALESCE(?, repo_commit_sha),
                 license_spdx = ?, clean_room_tier = ?,
                 trust = CASE WHEN canonical_key LIKE 'doc:%' THEN ? ELSE trust END,
                 current_item_id = COALESCE(?, current_item_id)
             WHERE id = ?`,
            )
            .run(
              safeTitle,
              safeAuthor ?? null,
              input.publishedAt ?? null,
              now,
              now,
              input.httpStatus ?? null,
              input.httpEtag ?? null,
              input.httpLastModified ?? null,
              envelopeId,
              snapshotSha256,
              input.snapshotFormat ?? null,
              input.repoCommitSha ?? null,
              licenseSpdx,
              cleanRoomTier,
              effectiveTrust,
              primaryItemId,
              artifactId,
            );
        } else if (primaryItemId !== null) {
          this.db
            .prepare("UPDATE artifact SET current_item_id = ? WHERE id = ?")
            .run(primaryItemId, artifactId);
        }

        if (secretsBlocked > 0) {
          this.recordAudit({
            actor: principal.id,
            action: "ingest",
            scope: input.scope,
            resultCount: secretsBlocked,
            detail: `redacted ${secretsBlocked} pre-ingest secrets`,
          });
        }

        const artifact = this.readArtifactById(artifactId) as Artifact;
        const capRow = this.db
          .prepare("SELECT * FROM capture_event WHERE id = ?")
          .get(captureId) as Record<string, unknown>;
        const stored = {
          artifact,
          captureEvent: this.mapCaptureEvent(capRow),
          deduped: false,
          revision: maxRevision,
          secretsBlocked,
          spanCount: totalSpans,
        };
        onStored?.(stored);
        return stored;
      });
    } catch (err) {
      for (const eid of createdEnvIds) {
        try {
          shredEnvelope(this.studioDb.vaultDir, eid);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
  }

  private readArtifactById(id: string): Artifact | undefined {
    const row = this.db
      .prepare("SELECT * FROM artifact WHERE id = ? AND deleted_at IS NULL")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapArtifact(row) : undefined;
  }

  private mapArtifact(r: Record<string, unknown>): Artifact {
    return {
      id: r["id"] as string,
      scope: r["scope"] as string,
      modality: r["modality"] as Modality,
      canonicalKey: r["canonical_key"] as string,
      canonicalUrl: (r["canonical_url"] as string | null) ?? null,
      title: (r["title"] as string | null) ?? null,
      authorOrChannel: (r["author_or_channel"] as string | null) ?? null,
      publishedAt: (r["published_at"] as number | null) ?? null,
      firstIngestedAt: r["first_ingested_at"] as number,
      lastFetchedAt: (r["last_fetched_at"] as number | null) ?? null,
      lastCheckedAt: (r["last_checked_at"] as number | null) ?? null,
      freshnessTtlDays: r["freshness_ttl_days"] as number,
      freshnessStatus: r["freshness_status"] as FreshnessStatus,
      httpStatus: (r["http_status"] as number | null) ?? null,
      httpEtag: (r["http_etag"] as string | null) ?? null,
      httpLastModified: (r["http_last_modified"] as string | null) ?? null,
      snapshotEnvelopeId: (r["snapshot_envelope_id"] as string | null) ?? null,
      snapshotSha256: (r["snapshot_sha256"] as string | null) ?? null,
      snapshotFormat: (r["snapshot_format"] as SnapshotFormat | null) ?? null,
      repoFullName: (r["repo_full_name"] as string | null) ?? null,
      repoDefaultBranch: (r["repo_default_branch"] as string | null) ?? null,
      repoCommitSha: (r["repo_commit_sha"] as string | null) ?? null,
      repoArchived: r["repo_archived"] === null ? null : r["repo_archived"] === 1,
      licenseSpdx: (r["license_spdx"] as string | null) ?? null,
      cleanRoomTier: r["clean_room_tier"] as CleanRoomTier,
      durationMs: (r["duration_ms"] as number | null) ?? null,
      doiOrArxiv: (r["doi_or_arxiv"] as string | null) ?? null,
      trust: r["trust"] as Trust,
      currentItemId: (r["current_item_id"] as string | null) ?? null,
      metadata:
        r["metadata_json"] === null
          ? null
          : (JSON.parse(r["metadata_json"] as string) as Record<string, unknown>),
    };
  }

  private mapCaptureEvent(r: Record<string, unknown>): CaptureEvent {
    return {
      id: r["id"] as string,
      scope: r["scope"] as string,
      artifactId: r["artifact_id"] as string,
      principalId: r["principal_id"] as string,
      opId: r["op_id"] as string,
      rawSubmittedRef: r["raw_submitted_ref"] as string,
      whySaved: r["why_saved"] as string,
      taskContext: (r["task_context"] as string | null) ?? null,
      tags: r["tags_json"] === null ? [] : (JSON.parse(r["tags_json"] as string) as string[]),
      capturedAt: r["captured_at"] as number,
    };
  }

  artifactForJob(principal: StudioPrincipal, job: IngestJob): Artifact | undefined {
    if (!job.artifactId || !principal.readable.includes(job.scope)) return undefined;
    const artifact = this.readArtifactById(job.artifactId);
    return artifact?.scope === job.scope ? artifact : undefined;
  }

  listArtifactSummaries(principal: StudioPrincipal, limit = 100) {
    const scopes = this.requireReadableScopes(principal);
    if (scopes.length === 0) return [];
    const rows = cachedStmt(
      this.db,
      `SELECT id, scope, modality, canonical_key, title, license_spdx, clean_room_tier, freshness_status, first_ingested_at
       FROM artifact
       WHERE scope IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
       ORDER BY first_ingested_at DESC
       LIMIT ?`,
    ).all(JSON.stringify(scopes), limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      scope: r["scope"] as string,
      modality: r["modality"] as Modality,
      canonicalKey: r["canonical_key"] as string,
      title: (r["title"] as string | null) ?? null,
      licenseSpdx: (r["license_spdx"] as string | null) ?? null,
      cleanRoomTier: r["clean_room_tier"] as CleanRoomTier,
      freshnessStatus: r["freshness_status"] as FreshnessStatus,
      firstIngestedAt: r["first_ingested_at"] as number,
    }));
  }

  listArtifacts(
    principal: StudioPrincipal,
    options?: {
      readonly scopes?: readonly string[] | undefined;
      readonly limit?: number | undefined;
    },
  ): Artifact[] {
    const scopes = this.requireReadableScopes(principal, options?.scopes);
    if (scopes.length === 0) return [];
    const rows = cachedStmt(
      this.db,
      `SELECT * FROM artifact WHERE scope IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL ORDER BY first_ingested_at DESC LIMIT ?`,
    ).all(JSON.stringify(scopes), options?.limit ?? 100) as Record<string, unknown>[];
    return rows.map((r) => this.mapArtifact(r));
  }

  listJobSummaries(principal: StudioPrincipal, limit = 100) {
    const scopes = this.requireReadableScopes(principal);
    if (scopes.length === 0) return [];
    const rows = cachedStmt(
      this.db,
      `SELECT task_id, scope, principal_id, submitted_url, modality, state, progress_pct, error_code, error_detail, stage
       FROM ingest_job
       WHERE scope IN (SELECT value FROM json_each(?))
       ORDER BY updated_at DESC
       LIMIT ?`,
    ).all(JSON.stringify(scopes), limit) as Record<string, unknown>[];
    return rows
      .filter((r) =>
        canPrincipalViewJob(principal, r["scope"] as string, r["principal_id"] as string),
      )
      .map((r) => ({
        taskId: r["task_id"] as string,
        scope: r["scope"] as string,
        submittedUrl: (r["submitted_url"] as string | null) ?? null,
        modality: r["modality"] as IngestJob["modality"],
        state: r["state"] as IngestJob["state"],
        progressPct: r["progress_pct"] as number,
        errorCode: (r["error_code"] as string | null) ?? null,
        errorDetail: (r["error_detail"] as string | null) ?? null,
        stage: (r["stage"] as string | null) ?? null,
      }));
  }

  listJobs(principal: StudioPrincipal, limit = 100): IngestJob[] {
    const scopes = this.requireReadableScopes(principal);
    if (scopes.length === 0) return [];
    const rows = cachedStmt(
      this.db,
      `SELECT * FROM ingest_job WHERE scope IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT ?`,
    ).all(JSON.stringify(scopes), limit) as Record<string, unknown>[];
    return rows
      .filter((r) =>
        canPrincipalViewJob(principal, r["scope"] as string, r["principal_id"] as string),
      )
      .map(toIngestJob);
  }

  private async scoreAuthorizedSpans(
    principal: StudioPrincipal,
    input: SearchQueryInput & {
      readonly altQueries?: readonly string[] | undefined;
      readonly auditDetail?: string | undefined;
      readonly partitionCanonicalDocs?: boolean | undefined;
    },
  ): Promise<{
    readonly scopes: string[];
    readonly effectiveMode: CleanRoomMode;
    readonly queriesUsed: string[];
    readonly queriesEvaluated: { readonly query: string; readonly tokens: readonly string[] }[];
    readonly abstained: boolean;
    readonly abstainReason?: string | undefined;
    readonly hits: SpanHit[];
    readonly canonicalDocs: SpanHit[];
    readonly rawEvidence: SpanHit[];
    readonly nearMisses: SpanHit[];
  }> {
    const scopes = this.requireReadableScopes(principal, input.scopes);
    const scopeModes = this.readScopePolicies(scopes).map((p) => p.cleanRoomMode);
    const effectiveMode = strictestCleanRoomMode([
      principal.cleanRoomMode,
      ...scopeModes,
      ...(input.cleanRoomMode === undefined ? [] : [input.cleanRoomMode]),
    ]);

    if (input.mode === "semantic" && !this.embedder) {
      throw new Error("semantic_unavailable: no local Embedder is configured");
    }

    const limit = input.limit ?? 10;
    const maxPerArtifact = input.maxPerArtifact ?? 2;
    const minScore = input.minScore ?? 0;

    const rawQueries = [input.query, ...(input.altQueries ?? [])];
    const queriesUsed: string[] = [];
    const seenQueries = new Set<string>();
    for (const q of rawQueries) {
      const trimmed = q.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seenQueries.has(key)) continue;
      seenQueries.add(key);
      queriesUsed.push(trimmed);
    }

    const queriesEvaluated = queriesUsed.map((query) => ({
      query,
      tokens: tokenizeSearchQuery(query),
    }));
    const activeQueries = queriesEvaluated.filter((q) => q.tokens.length > 0);

    let exactKind: "artifact" | "doc" | undefined;
    let exactValue: string | undefined;
    const trimmedQuery = input.query.trim();
    if (/^art_[A-Za-z0-9_-]+$/.test(trimmedQuery)) {
      exactKind = "artifact";
      exactValue = trimmedQuery;
    } else if (trimmedQuery.startsWith("doc:")) {
      try {
        exactKind = "doc";
        exactValue = docCanonicalKey(trimmedQuery.slice(4));
      } catch {
        // Invalid doc: path falls through to normal lexical search.
      }
    }

    if (scopes.length === 0 || (!exactKind && activeQueries.length === 0)) {
      if (scopes.length > 0) {
        this.recordAudit({
          actor: principal.id,
          action: "search",
          scope: scopes[0] as string,
          queryHash: sha256Hex((queriesUsed.length > 0 ? queriesUsed : [input.query]).join("\0")),
          resultCount: 0,
          ...(input.auditDetail ? { detail: input.auditDetail } : {}),
        });
      }
      return {
        scopes,
        effectiveMode,
        queriesUsed: queriesUsed.length > 0 ? queriesUsed : [input.query],
        queriesEvaluated,
        abstained: true,
        abstainReason: "empty_query",
        hits: [],
        canonicalDocs: [],
        rawEvidence: [],
        nearMisses: [],
      };
    }

    // Fetch eligible spans STRICTLY filtered by scope, liveness, cutoff/asOf, modality, freshness,
    // and clean_room_mode BEFORE computing BM25 IDF/avgdl (zero cross-scope/license leak).
    const phScopes = scopes.map(() => "?").join(", ");
    const params: (string | number)[] = [...scopes];
    let filterSql = `s.scope IN (${phScopes}) AND a.deleted_at IS NULL AND i.deleted_at IS NULL`;

    if (input.asOf !== undefined) {
      filterSql += `
        AND i.ingested_at <= ?
        AND i.revision = (
          SELECT MAX(i2.revision)
          FROM item i2
          WHERE i2.logical_id = i.logical_id
            AND i2.branch_status <> 'draft'
            AND i2.deleted_at IS NULL
            AND i2.ingested_at <= ?
        )`;
      params.push(input.asOf, input.asOf);
    } else {
      filterSql += " AND i.branch_status = 'canonical'";
    }

    if (input.modality !== undefined) {
      filterSql += " AND a.modality = ?";
      params.push(input.modality);
    }
    if (input.freshness === "fresh_only") {
      filterSql += " AND a.freshness_status = 'fresh'";
    }

    const tierExpr = "COALESCE(i.clean_room_tier, 'unknown')";
    const cleanRoomSql =
      effectiveMode === "unrestricted"
        ? "1=1"
        : effectiveMode === "standard"
          ? `(a.modality NOT IN ('github_repo','local_doc') OR ${tierExpr} IN ('permissive','weak_copyleft','strong_copyleft','owner_authored'))`
          : `(a.modality NOT IN ('github_repo','local_doc')
              OR ${tierExpr} IN ('permissive','owner_authored')
              OR (${tierExpr} IN ('weak_copyleft','strong_copyleft') AND i.kind = 'github_release'))`;

    let exactHits: SpanHit[] = [];
    if (exactKind && exactValue !== undefined) {
      const exactSql = exactKind === "artifact" ? "a.id = ?" : "a.canonical_key = ?";
      const exactLimit = Math.max(1, Math.min(limit, maxPerArtifact));
      const exactRows = this.db
        .prepare(
          `SELECT
             s.id AS span_id,
             s.item_id,
             a.id AS artifact_id,
             s.scope,
             a.modality,
             i.kind AS item_kind,
             COALESCE(a.title, a.canonical_key) AS title,
             a.canonical_url,
             a.canonical_key,
             ${input.asOf !== undefined ? EXPLICIT_SOURCE_DATE_SQL : "a.published_at"} AS published_at,
             a.repo_full_name,
             i.git_commit_sha AS repo_commit_sha,
             COALESCE(i.license_spdx, a.license_spdx) AS license_spdx,
             ${tierExpr} AS clean_room_tier,
             a.freshness_status,
             i.trust,
             i.revision,
             i.ingested_at,
             s.ordinal,
             s.section_path,
             s.page_number,
             s.time_start_ms,
             s.time_end_ms,
             s.file_path,
             s.symbol_name,
             s.keyframe_attachment_id,
             s.text,
             s.context_header
           FROM span s
           JOIN item i ON i.id = s.item_id AND i.scope = s.scope
           JOIN artifact a ON a.id = i.artifact_id AND a.scope = s.scope
           WHERE ${filterSql} AND ${cleanRoomSql} AND ${exactSql}
           ORDER BY s.ordinal ASC, s.id ASC
           LIMIT ?`,
        )
        .all(...params, exactValue, exactLimit) as Record<string, unknown>[];

      exactHits = exactRows.map((row) => ({
        spanId: row["span_id"] as string,
        itemId: row["item_id"] as string,
        artifactId: row["artifact_id"] as string,
        scope: row["scope"] as string,
        modality: row["modality"] as Modality,
        itemKind: row["item_kind"] as ItemKind,
        title: row["title"] as string,
        canonicalUrl: (row["canonical_url"] as string | null) ?? null,
        canonicalKey: row["canonical_key"] as string,
        repoFullName: (row["repo_full_name"] as string | null) ?? null,
        repoCommitSha: (row["repo_commit_sha"] as string | null) ?? null,
        licenseSpdx: (row["license_spdx"] as string | null) ?? null,
        cleanRoomTier: row["clean_room_tier"] as CleanRoomTier,
        freshnessStatus: row["freshness_status"] as FreshnessStatus,
        trust: row["trust"] as Trust,
        revision: row["revision"] as number,
        ordinal: row["ordinal"] as number,
        sectionPath: (row["section_path"] as string | null) ?? null,
        pageNumber: (row["page_number"] as number | null) ?? null,
        timeStartMs: (row["time_start_ms"] as number | null) ?? null,
        timeEndMs: (row["time_end_ms"] as number | null) ?? null,
        filePath: (row["file_path"] as string | null) ?? null,
        symbolName: (row["symbol_name"] as string | null) ?? null,
        keyframeAttachmentId: (row["keyframe_attachment_id"] as string | null) ?? null,
        citation: buildSpanCitation({
          modality: row["modality"] as Modality,
          canonicalKey: row["canonical_key"] as string,
          sectionPath: (row["section_path"] as string | null) ?? null,
          pageNumber: (row["page_number"] as number | null) ?? null,
          timeStartMs: (row["time_start_ms"] as number | null) ?? null,
          repoFullName: (row["repo_full_name"] as string | null) ?? null,
          repoCommitSha: (row["repo_commit_sha"] as string | null) ?? null,
          filePath: (row["file_path"] as string | null) ?? null,
          symbolName: (row["symbol_name"] as string | null) ?? null,
        }),
        text: row["text"] as string,
        score: 1,
        publishedAt: (row["published_at"] as number | null) ?? null,
        ingestedAt: row["ingested_at"] as number,
      }));

      // Fast path only when no alternative queries need lexical fusion.
      if (queriesUsed.length <= 1 || activeQueries.length === 0) {
        this.recordAudit({
          actor: principal.id,
          action: "search",
          scope: scopes[0] as string,
          queryHash: sha256Hex((queriesUsed.length > 0 ? queriesUsed : [input.query]).join("\0")),
          resultCount: exactHits.length,
          ...(input.auditDetail ? { detail: input.auditDetail } : {}),
        });

        const canonicalDocs = input.partitionCanonicalDocs
          ? exactHits.filter((h) => h.canonicalKey.startsWith("doc:"))
          : [];
        const rawEvidence = input.partitionCanonicalDocs
          ? exactHits.filter((h) => !h.canonicalKey.startsWith("doc:"))
          : [];

        if (exactHits.length === 0) {
          return {
            scopes,
            effectiveMode,
            queriesUsed: queriesUsed.length > 0 ? queriesUsed : [input.query],
            queriesEvaluated,
            abstained: true,
            abstainReason: "no_matches",
            hits: [],
            canonicalDocs: [],
            rawEvidence: [],
            nearMisses: [],
          };
        }
        return {
          scopes,
          effectiveMode,
          queriesUsed: queriesUsed.length > 0 ? queriesUsed : [input.query],
          queriesEvaluated,
          abstained: false,
          hits: exactHits,
          canonicalDocs,
          rawEvidence,
          nearMisses: [],
        };
      }
    }

    const candidates = this.db
      .prepare(
        `SELECT
           s.id AS span_id,
           s.item_id,
           a.id AS artifact_id,
           s.scope,
           a.modality,
           i.kind AS item_kind,
           COALESCE(a.title, a.canonical_key) AS title,
           a.canonical_url,
           a.canonical_key,
           ${input.asOf !== undefined ? EXPLICIT_SOURCE_DATE_SQL : "a.published_at"} AS published_at,
           a.repo_full_name,
           i.git_commit_sha AS repo_commit_sha,
           COALESCE(i.license_spdx, a.license_spdx) AS license_spdx,
           ${tierExpr} AS clean_room_tier,
           a.freshness_status,
           i.trust,
           i.revision,
           i.ingested_at,
           s.ordinal,
           s.section_path,
           s.page_number,
           s.time_start_ms,
           s.time_end_ms,
           s.file_path,
           s.symbol_name,
           s.keyframe_attachment_id,
           s.text,
           s.context_header
         FROM span s
         JOIN item i ON i.id = s.item_id AND i.scope = s.scope
         JOIN artifact a ON a.id = i.artifact_id AND a.scope = s.scope
         WHERE ${filterSql} AND ${cleanRoomSql}`,
      )
      .all(...params) as Record<string, unknown>[];

    if (candidates.length === 0) {
      this.recordAudit({
        actor: principal.id,
        action: "search",
        scope: scopes[0] as string,
        queryHash: sha256Hex(queriesUsed.join("\0")),
        resultCount: 0,
        ...(input.auditDetail ? { detail: input.auditDetail } : {}),
      });
      return {
        scopes,
        effectiveMode,
        queriesUsed,
        queriesEvaluated,
        abstained: true,
        abstainReason: "no_candidates",
        hits: [],
        canonicalDocs: [],
        rawEvidence: [],
        nearMisses: [],
      };
    }

    // Tokenize every eligible span ONCE across all query variants.
    interface ScoredCandidate {
      readonly row: Record<string, unknown>;
      readonly dl: number;
      readonly exact: ReadonlyMap<string, number>;
      readonly stems: ReadonlyMap<string, number>;
      bm25: number;
    }

    const docs: ScoredCandidate[] = candidates.map((row) => {
      const fullText = `${row["context_header"] as string} ${row["text"] as string}`;
      const dt = documentTerms(fullText);
      const exact = new Map<string, number>();
      const stems = new Map<string, number>();
      for (const [k, v] of dt.exact) exact.set(k, v.kept || v.all);
      for (const [k, v] of dt.stems) stems.set(k, v.kept || v.all);
      return {
        row,
        dl: Math.max(1, dt.lengthKept || dt.lengthAll),
        exact,
        stems,
        bm25: 0,
      };
    });

    const n = docs.length;
    const avgdl = docs.reduce((s, d) => s + d.dl, 0) / n;
    const candidateIdSet = new Set(docs.map((d) => d.row["span_id"] as string));
    const isMultiQuery = activeQueries.length > 1;
    const rrfLexScores = new Map<string, number>();

    for (const aq of activeQueries) {
      const ftsQuery = buildSafeFtsQuery(aq.query, "or");
      const ftsMatchIds = new Set<string>();
      if (ftsQuery !== "" && input.asOf === undefined) {
        try {
          // Do not apply a global rank cutoff before clean-room/candidate filtering; blocked rows
          // could otherwise alter which authorized spans receive the FTS boost.
          const ftsRows = this.db
            .prepare(
              `SELECT s.id AS span_id FROM span_fts f
               JOIN span s ON s.seq = f.rowid
               JOIN v_clean_room_spans vcs ON vcs.id = s.id AND vcs.scope = s.scope
               WHERE span_fts MATCH ? AND vcs.scope IN (${phScopes})`,
            )
            .all(ftsQuery, ...scopes) as { span_id: string }[];
          for (const r of ftsRows) {
            if (candidateIdSet.has(r.span_id)) ftsMatchIds.add(r.span_id);
          }
        } catch {
          // Fallback smoothly to isolated tokenizer scoring below.
        }
      }

      const queryParsed = aq.tokens.map((t) => {
        const dt = documentTerms(t);
        const exact = [...dt.exact.keys()][0] ?? t.toLowerCase();
        const stem = [...dt.stems.keys()][0] ?? exact;
        return { exact, stem };
      });
      const idfExact = queryParsed.map((q) => {
        const df = docs.filter((d) => (d.exact.get(q.exact) ?? 0) > 0).length;
        return Math.log(1 + (n - df + 0.5) / (df + 0.5));
      });
      const idfStem = queryParsed.map((q) => {
        const df = docs.filter((d) => (d.stems.get(q.stem) ?? 0) > 0).length;
        return Math.log(1 + (n - df + 0.5) / (df + 0.5));
      });

      const perQueryScores: { doc: ScoredCandidate; score: number }[] = [];
      for (const d of docs) {
        const norm = K1 * (1 - B + (B * d.dl) / avgdl);
        let s = 0;
        for (let i = 0; i < queryParsed.length; i++) {
          const qp = queryParsed[i] as { exact: string; stem: string };
          const ef = d.exact.get(qp.exact) ?? 0;
          if (ef > 0) {
            s += ((idfExact[i] as number) * ef * (K1 + 1)) / (ef + norm);
          } else {
            const sf = d.stems.get(qp.stem) ?? 0;
            if (sf > 0) s += 0.5 * (((idfStem[i] as number) * sf * (K1 + 1)) / (sf + norm));
          }
        }
        if (s > 0 && ftsMatchIds.has(d.row["span_id"] as string)) {
          s *= 1.05;
        }
        if (!isMultiQuery) {
          d.bm25 = s;
        } else if (s > 0) {
          perQueryScores.push({ doc: d, score: s });
        }
      }

      if (isMultiQuery) {
        perQueryScores.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          const idA = a.doc.row["span_id"] as string;
          const idB = b.doc.row["span_id"] as string;
          return idA < idB ? -1 : 1;
        });
        for (const [idx, entry] of perQueryScores.entries()) {
          const sid = entry.doc.row["span_id"] as string;
          rrfLexScores.set(sid, (rrfLexScores.get(sid) ?? 0) + 1 / (RRF_K + idx + 1));
          if (entry.score > entry.doc.bm25) entry.doc.bm25 = entry.score;
        }
      }
    }

    // Optional quantized int8 semantic similarity + RRF fusion
    const semanticScores = new Map<string, number>();
    if ((input.mode === "semantic" || input.mode === "hybrid") && this.embedder) {
      const [qVec] = await this.embedder.embed([input.query]);
      if (qVec) {
        const spanIds = docs.map((d) => d.row["span_id"] as string);
        const vecRows = this.db
          .prepare(
            `SELECT span_id, vector_blob FROM span_embedding
             WHERE model_id = ? AND span_id IN (${spanIds.map(() => "?").join(", ")})`,
          )
          .all(this.embedder.modelId, ...spanIds) as { span_id: string; vector_blob: Uint8Array }[];
        for (const vr of vecRows) {
          const vec = new Int8Array(
            vr.vector_blob.buffer,
            vr.vector_blob.byteOffset,
            vr.vector_blob.byteLength,
          );
          semanticScores.set(vr.span_id, quantizeInt8(qVec, vec));
        }
      }
    }

    const lexPositive = docs.filter((d) => d.bm25 > 0).sort((a, b) => b.bm25 - a.bm25);
    const lexRank = new Map<string, number>();
    for (const [idx, d] of lexPositive.entries()) {
      lexRank.set(d.row["span_id"] as string, idx + 1);
    }

    const semPositive =
      semanticScores.size > 0
        ? [...docs]
            .filter((d) => (semanticScores.get(d.row["span_id"] as string) ?? 0) > 0)
            .sort(
              (a, b) =>
                (semanticScores.get(b.row["span_id"] as string) ?? 0) -
                (semanticScores.get(a.row["span_id"] as string) ?? 0),
            )
        : [];
    const semRank = new Map<string, number>();
    for (const [idx, d] of semPositive.entries()) {
      semRank.set(d.row["span_id"] as string, idx + 1);
    }

    const scoredHits: SpanHit[] = docs
      .map((d) => {
        const spanId = d.row["span_id"] as string;
        const lr = lexRank.get(spanId);
        const sr = semRank.get(spanId);
        const score =
          input.mode === "semantic"
            ? (semanticScores.get(spanId) ?? 0)
            : sr !== undefined && lr !== undefined
              ? 1 / (RRF_K + lr) + 1 / (RRF_K + sr)
              : isMultiQuery
                ? (rrfLexScores.get(spanId) ?? 0)
                : d.bm25;

        return {
          spanId,
          itemId: d.row["item_id"] as string,
          artifactId: d.row["artifact_id"] as string,
          scope: d.row["scope"] as string,
          modality: d.row["modality"] as Modality,
          itemKind: d.row["item_kind"] as ItemKind,
          title: d.row["title"] as string,
          canonicalUrl: (d.row["canonical_url"] as string | null) ?? null,
          canonicalKey: d.row["canonical_key"] as string,
          repoFullName: (d.row["repo_full_name"] as string | null) ?? null,
          repoCommitSha: (d.row["repo_commit_sha"] as string | null) ?? null,
          licenseSpdx: (d.row["license_spdx"] as string | null) ?? null,
          cleanRoomTier: d.row["clean_room_tier"] as CleanRoomTier,
          freshnessStatus: d.row["freshness_status"] as FreshnessStatus,
          trust: d.row["trust"] as Trust,
          revision: d.row["revision"] as number,
          ordinal: d.row["ordinal"] as number,
          sectionPath: (d.row["section_path"] as string | null) ?? null,
          pageNumber: (d.row["page_number"] as number | null) ?? null,
          timeStartMs: (d.row["time_start_ms"] as number | null) ?? null,
          timeEndMs: (d.row["time_end_ms"] as number | null) ?? null,
          filePath: (d.row["file_path"] as string | null) ?? null,
          symbolName: (d.row["symbol_name"] as string | null) ?? null,
          keyframeAttachmentId: (d.row["keyframe_attachment_id"] as string | null) ?? null,
          citation: buildSpanCitation({
            modality: d.row["modality"] as Modality,
            canonicalKey: d.row["canonical_key"] as string,
            sectionPath: (d.row["section_path"] as string | null) ?? null,
            pageNumber: (d.row["page_number"] as number | null) ?? null,
            timeStartMs: (d.row["time_start_ms"] as number | null) ?? null,
            repoFullName: (d.row["repo_full_name"] as string | null) ?? null,
            repoCommitSha: (d.row["repo_commit_sha"] as string | null) ?? null,
            filePath: (d.row["file_path"] as string | null) ?? null,
            symbolName: (d.row["symbol_name"] as string | null) ?? null,
          }),
          text: d.row["text"] as string,
          score,
          publishedAt: (d.row["published_at"] as number | null) ?? null,
          ingestedAt: d.row["ingested_at"] as number,
        };
      })
      .sort((a, b) => b.score - a.score || (a.spanId < b.spanId ? -1 : 1));

    const passingRaw = scoredHits.filter((h) => h.score > minScore && h.score > 0);
    const passing: SpanHit[] = [];
    const seenPassing = new Set<string>();
    for (const h of [...exactHits, ...passingRaw]) {
      if (seenPassing.has(h.spanId)) continue;
      seenPassing.add(h.spanId);
      passing.push(h);
    }
    const selectCapped = (items: readonly SpanHit[]): SpanHit[] => {
      const out: SpanHit[] = [];
      const perArt = new Map<string, number>();
      for (const h of items) {
        const cnt = perArt.get(h.artifactId) ?? 0;
        if (cnt >= maxPerArtifact) continue;
        perArt.set(h.artifactId, cnt + 1);
        out.push(h);
        if (out.length >= limit) break;
      }
      return out;
    };

    const canonicalDocs = input.partitionCanonicalDocs
      ? selectCapped(passing.filter((h) => h.canonicalKey.startsWith("doc:")))
      : [];
    const rawEvidence = input.partitionCanonicalDocs
      ? selectCapped(passing.filter((h) => !h.canonicalKey.startsWith("doc:")))
      : [];
    const hits = input.partitionCanonicalDocs
      ? [...canonicalDocs, ...rawEvidence]
      : selectCapped(passing);

    const nearMisses = hits.length === 0 ? scoredHits.slice(0, 3) : [];
    const now = this.clock.now();
    // One transaction: every commit waits for the disk.
    this.runImmediate(() => {
      const recordUse = cachedStmt(
        this.db,
        "INSERT INTO artifact_usage(id, scope, artifact_id, action, actor_kind, at) VALUES (?, ?, ?, 'search_hit', ?, ?)",
      );
      const scopeOf = new Map(hits.map((h) => [h.artifactId, h.scope]));
      for (const [artifactId, scope] of scopeOf)
        recordUse.run(`use_${randomUUID()}`, scope, artifactId, principal.actorKind, now);
      this.recordAudit({
        actor: principal.id,
        action: "search",
        scope: scopes[0] as string,
        queryHash: sha256Hex(queriesUsed.join("\0")),
        resultCount: hits.length,
        ...(input.auditDetail ? { detail: input.auditDetail } : {}),
      });
    });

    if (hits.length === 0) {
      const topScored = scoredHits[0];
      return {
        scopes,
        effectiveMode,
        queriesUsed,
        queriesEvaluated,
        abstained: true,
        abstainReason:
          topScored !== undefined && topScored.score > 0 ? "below_min_score" : "no_matches",
        hits: [],
        canonicalDocs: [],
        rawEvidence: [],
        nearMisses,
      };
    }

    return {
      scopes,
      effectiveMode,
      queriesUsed,
      queriesEvaluated,
      abstained: false,
      hits,
      canonicalDocs,
      rawEvidence,
      nearMisses: [],
    };
  }

  async search(principal: StudioPrincipal, input: SearchQueryInput): Promise<SearchResult> {
    const res = await this.scoreAuthorizedSpans(principal, input);
    return {
      query: input.query,
      scopes: res.scopes,
      effectiveCleanRoomMode: res.effectiveMode,
      abstained: res.abstained,
      ...(res.abstainReason !== undefined ? { abstainReason: res.abstainReason } : {}),
      hits: res.hits,
      nearMisses: res.nearMisses,
    };
  }

  async recall(principal: StudioPrincipal, input: RecallInput): Promise<RecallResult> {
    if (typeof input.query !== "string" || input.query.trim() === "") {
      throw new RangeError("query must be a non-empty string");
    }
    if (input.query.length > 1000) {
      throw new RangeError("query must be at most 1000 characters");
    }
    if (input.altQueries !== undefined) {
      if (
        !Array.isArray(input.altQueries) ||
        input.altQueries.length === 0 ||
        input.altQueries.length > 3
      ) {
        throw new RangeError("altQueries must be a non-empty array of at most 3 strings");
      }
      for (const alt of input.altQueries) {
        if (typeof alt !== "string" || alt.trim() === "" || alt.length > 1000) {
          throw new RangeError("each altQuery must be a non-empty string of at most 1000 chars");
        }
      }
    }
    if (input.scopes !== undefined) {
      if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
        throw new RangeError("scopes must be a non-empty array of non-empty strings");
      }
      for (const sc of input.scopes) {
        if (typeof sc !== "string" || sc.trim() === "") {
          throw new RangeError("scopes must contain only non-empty strings");
        }
      }
    }
    const budgetBytes = input.budgetBytes ?? 9_500;
    if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 256 || budgetBytes > 1_000_000) {
      throw new RangeError("budgetBytes must be an integer between 256 and 1000000");
    }
    const limit = input.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new RangeError("limit must be an integer between 1 and 50");
    }
    const maxPerArtifact = input.maxPerArtifact ?? 2;
    if (!Number.isSafeInteger(maxPerArtifact) || maxPerArtifact < 1 || maxPerArtifact > 20) {
      throw new RangeError("maxPerArtifact must be an integer between 1 and 20");
    }
    if (input.freshness !== undefined && !RECALL_FRESHNESS.has(input.freshness)) {
      throw new RangeError("freshness must be 'fresh_only' or 'all'");
    }
    if (input.modality !== undefined && !RECALL_MODALITIES.has(input.modality)) {
      throw new RangeError(`invalid modality: ${String(input.modality)}`);
    }
    if (input.cleanRoomMode !== undefined && !RECALL_CLEAN_ROOM_MODES.has(input.cleanRoomMode)) {
      throw new RangeError(`invalid cleanRoomMode: ${String(input.cleanRoomMode)}`);
    }

    const layer1 = await this.scoreAuthorizedSpans(principal, {
      query: input.query,
      altQueries: input.altQueries,
      scopes: input.scopes,
      modality: input.modality,
      freshness: input.freshness,
      cleanRoomMode: input.cleanRoomMode,
      limit,
      maxPerArtifact: input.maxPerArtifact ?? 2,
      mode: "lexical",
      auditDetail: input.explain ? "recall_explain" : "recall",
      partitionCanonicalDocs: true,
    });

    const scopes = layer1.scopes;
    const queriesUsed = layer1.queriesUsed;
    const activeQueries = layer1.queriesEvaluated.filter((q) => q.tokens.length > 0);

    // Layer 3: load all live memories in authorized scopes, filter clean-room (bridge + pending
    // promotion ledger) BEFORE computing BM25/RRF scores, and apply trust ordering BEFORE truncation.
    const isSourceItemEligible = (
      itemId: string | null,
      row:
        | {
            readonly deleted_at: number | null;
            readonly art_id: string | null;
            readonly art_deleted_at: number | null;
            readonly modality: Modality | null;
            readonly kind: ItemKind | null;
            readonly clean_room_tier: CleanRoomTier | null;
          }
        | undefined,
    ): boolean => {
      if (itemId === null) return true;
      if (!row || row.deleted_at !== null) return false;
      if (row.art_id !== null && row.art_deleted_at !== null) return false;
      const isRepoLike = row.modality === "github_repo" || row.modality === "local_doc";
      return isCleanRoomVisible(
        layer1.effectiveMode,
        row.clean_room_tier ?? "unknown",
        (row.kind ?? "document") as ItemKind,
        isRepoLike,
      );
    };

    const bridgeCheckStmt = cachedStmt(
      this.db,
      `SELECT mcb.item_id, i.deleted_at, a.id AS art_id, a.deleted_at AS art_deleted_at,
              a.modality, i.kind, COALESCE(i.clean_room_tier, 'unknown') AS clean_room_tier
       FROM memory_citation_bridge mcb
       LEFT JOIN item i ON i.id = mcb.item_id
       LEFT JOIN artifact a ON a.id = i.artifact_id
       WHERE mcb.relembra_memory_id = ? AND mcb.relembra_scope = ? AND mcb.redacted_at IS NULL`,
    );
    const sourceItemByIdStmt = cachedStmt(
      this.db,
      `SELECT i.id AS item_id, i.deleted_at, a.id AS art_id, a.deleted_at AS art_deleted_at,
              a.modality, i.kind, COALESCE(i.clean_room_tier, 'unknown') AS clean_room_tier
       FROM item i
       LEFT JOIN artifact a ON a.id = i.artifact_id
       WHERE i.id = ?`,
    );

    const pendingPromoItemByOpKey = new Map<string, string>();
    const orphanMemoryIds = new Set<string>();
    if (scopes.length > 0) {
      const ph = scopes.map(() => "?").join(", ");
      const pendingRows = this.db
        .prepare(
          `SELECT scope, proof_json
           FROM deletion_ledger
           WHERE scope IN (${ph})
             AND reason = 'pending_fact_promotion'
             AND status IN ('running', 'pending', 'failed')`,
        )
        .all(...scopes) as { readonly scope: string; readonly proof_json: string | null }[];
      for (const row of pendingRows) {
        if (!row.proof_json) continue;
        try {
          const parsed = JSON.parse(row.proof_json) as {
            opId?: unknown;
            factId?: unknown;
            itemId?: unknown;
            orphanMemoryId?: unknown;
          };
          if (typeof parsed.orphanMemoryId === "string" && parsed.orphanMemoryId.length > 0) {
            orphanMemoryIds.add(parsed.orphanMemoryId);
          }
          const opId =
            typeof parsed.opId === "string"
              ? parsed.opId
              : typeof parsed.factId === "string"
                ? `promote_${parsed.factId}`
                : undefined;
          if (opId !== undefined && typeof parsed.itemId === "string") {
            pendingPromoItemByOpKey.set(`${row.scope}\0${opId}`, parsed.itemId);
          }
        } catch {
          // Malformed ledger entry cannot grant visibility.
        }
      }
    }

    type RelembraLiveMemory = Awaited<ReturnType<typeof this.relembra.recall>>[number];
    const memoryMap = new Map<string, RelembraLiveMemory>();
    if (scopes.length > 0 && activeQueries.length > 0) {
      for (const sc of scopes) {
        const recalled = await this.relembra.recall(principal, { scope: sc, limit: 100_000 });
        for (const mem of recalled) {
          if (mem.status === "live") memoryMap.set(mem.id, mem);
        }
      }
    }

    const eligibleMemories = [...memoryMap.values()].filter((mem) => {
      if (orphanMemoryIds.has(mem.id)) return false;
      const bridges = bridgeCheckStmt.all(mem.id, mem.scope) as {
        readonly item_id: string;
        readonly deleted_at: number | null;
        readonly art_id: string | null;
        readonly art_deleted_at: number | null;
        readonly modality: Modality | null;
        readonly kind: ItemKind | null;
        readonly clean_room_tier: CleanRoomTier | null;
      }[];
      if (!bridges.every((b) => isSourceItemEligible(b.item_id, b))) return false;
      const pendingItemId = pendingPromoItemByOpKey.get(
        `${mem.scope}\0${mem.revision.provenance.opId}`,
      );
      if (pendingItemId !== undefined) {
        const srcRow = sourceItemByIdStmt.get(pendingItemId) as
          | {
              readonly item_id: string;
              readonly deleted_at: number | null;
              readonly art_id: string | null;
              readonly art_deleted_at: number | null;
              readonly modality: Modality | null;
              readonly kind: ItemKind | null;
              readonly clean_room_tier: CleanRoomTier | null;
            }
          | undefined;
        if (!isSourceItemEligible(pendingItemId, srcRow)) return false;
      }
      return true;
    });

    const memScoreMap = new Map<string, number>();
    if (eligibleMemories.length > 0 && activeQueries.length > 0) {
      const mDocs = eligibleMemories.map((mem) => {
        const dt = documentTerms(mem.revision.text);
        const exact = new Map<string, number>();
        const stems = new Map<string, number>();
        for (const [k, v] of dt.exact) exact.set(k, v.kept || v.all);
        for (const [k, v] of dt.stems) stems.set(k, v.kept || v.all);
        return { mem, dl: Math.max(1, dt.lengthKept || dt.lengthAll), exact, stems };
      });
      const mn = mDocs.length;
      const mAvgdl = mDocs.reduce((s, d) => s + d.dl, 0) / mn;
      for (const aq of activeQueries) {
        const qp = aq.tokens.map((t) => {
          const dt = documentTerms(t);
          const exact = [...dt.exact.keys()][0] ?? t.toLowerCase();
          const stem = [...dt.stems.keys()][0] ?? exact;
          return { exact, stem };
        });
        const idfExact = qp.map((q) => {
          const df = mDocs.filter((d) => (d.exact.get(q.exact) ?? 0) > 0).length;
          return Math.log(1 + (mn - df + 0.5) / (df + 0.5));
        });
        const idfStem = qp.map((q) => {
          const df = mDocs.filter((d) => (d.stems.get(q.stem) ?? 0) > 0).length;
          return Math.log(1 + (mn - df + 0.5) / (df + 0.5));
        });
        const hitsForQ: { mem: RelembraLiveMemory; score: number }[] = [];
        for (const d of mDocs) {
          const norm = K1 * (1 - B + (B * d.dl) / mAvgdl);
          let s = 0;
          for (let i = 0; i < qp.length; i++) {
            const q = qp[i] as { exact: string; stem: string };
            const ef = d.exact.get(q.exact) ?? 0;
            if (ef > 0) {
              s += ((idfExact[i] as number) * ef * (K1 + 1)) / (ef + norm);
            } else {
              const sf = d.stems.get(q.stem) ?? 0;
              if (sf > 0) s += 0.5 * (((idfStem[i] as number) * sf * (K1 + 1)) / (sf + norm));
            }
          }
          if (s > 0) hitsForQ.push({ mem: d.mem, score: s });
        }
        hitsForQ.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (b.mem.seq !== a.mem.seq) return b.mem.seq - a.mem.seq;
          return a.mem.id < b.mem.id ? -1 : 1;
        });
        for (const [idx, h] of hitsForQ.entries()) {
          const add = activeQueries.length > 1 ? 1 / (RRF_K + idx + 1) : h.score;
          memScoreMap.set(h.mem.id, (memScoreMap.get(h.mem.id) ?? 0) + add);
        }
      }
    }

    const rankedMemories = eligibleMemories
      .filter((mem) => (memScoreMap.get(mem.id) ?? 0) > 0)
      .map((mem) => ({
        hit: {
          id: mem.id,
          scope: mem.scope,
          text: mem.revision.text,
          revision: mem.revision.number,
          trust: mem.revision.provenance.trust,
          pinned: mem.pinned,
          at: formatIsoDateUtc(mem.revision.at) ?? "",
          score: memScoreMap.get(mem.id) ?? 0,
        } satisfies RecallMemoryHit,
        seq: mem.seq,
      }))
      .sort((a, b) => {
        const trustDiff = TRUST_RANK[b.hit.trust] - TRUST_RANK[a.hit.trust];
        if (trustDiff !== 0) return trustDiff;
        if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score;
        if (b.seq !== a.seq) return b.seq - a.seq;
        return a.hit.id < b.hit.id ? -1 : 1;
      })
      .slice(0, limit)
      .map((entry) => entry.hit);

    // Layer 2: fresh dossiers strictly within authorized scopes and clean-room eligible sources.
    let rankedDossiers: RecallDossierHit[] = [];
    if (scopes.length > 0 && activeQueries.length > 0) {
      const dossierItemStmt = cachedStmt(
        this.db,
        `SELECT i.id AS item_id, i.deleted_at, a.id AS art_id, a.deleted_at AS art_deleted_at,
                a.modality, i.kind, COALESCE(i.clean_room_tier, 'unknown') AS clean_room_tier
         FROM item i
         LEFT JOIN artifact a ON a.id = i.artifact_id
         WHERE i.id = ?`,
      );
      const freshDossiers = this.readDossiers(scopes).filter((d) => {
        if (d.status !== "fresh") return false;
        for (const claim of d.claims) {
          for (const src of claim.sources) {
            const row = dossierItemStmt.get(src.itemId) as
              | {
                  readonly item_id: string;
                  readonly deleted_at: number | null;
                  readonly art_id: string | null;
                  readonly art_deleted_at: number | null;
                  readonly modality: Modality | null;
                  readonly kind: ItemKind | null;
                  readonly clean_room_tier: CleanRoomTier | null;
                }
              | undefined;
            if (!isSourceItemEligible(src.itemId, row)) return false;
          }
        }
        return true;
      });
      if (freshDossiers.length > 0) {
        const dDocs = freshDossiers.map((dossier) => {
          const text = [
            dossier.title,
            dossier.slug,
            dossier.bodyMarkdown,
            ...dossier.claims.map((c) => c.claimText),
          ].join(" ");
          const dt = documentTerms(text);
          const exact = new Map<string, number>();
          const stems = new Map<string, number>();
          for (const [k, v] of dt.exact) exact.set(k, v.kept || v.all);
          for (const [k, v] of dt.stems) stems.set(k, v.kept || v.all);
          return { dossier, dl: Math.max(1, dt.lengthKept || dt.lengthAll), exact, stems };
        });
        const dn = dDocs.length;
        const dAvgdl = dDocs.reduce((s, d) => s + d.dl, 0) / dn;
        const scoreMap = new Map<string, number>();
        for (const aq of activeQueries) {
          const qp = aq.tokens.map((t) => {
            const dt = documentTerms(t);
            const exact = [...dt.exact.keys()][0] ?? t.toLowerCase();
            const stem = [...dt.stems.keys()][0] ?? exact;
            return { exact, stem };
          });
          const idfExact = qp.map((q) => {
            const df = dDocs.filter((d) => (d.exact.get(q.exact) ?? 0) > 0).length;
            return Math.log(1 + (dn - df + 0.5) / (df + 0.5));
          });
          const idfStem = qp.map((q) => {
            const df = dDocs.filter((d) => (d.stems.get(q.stem) ?? 0) > 0).length;
            return Math.log(1 + (dn - df + 0.5) / (df + 0.5));
          });
          const hitsForQ: { id: string; score: number }[] = [];
          for (const d of dDocs) {
            const norm = K1 * (1 - B + (B * d.dl) / dAvgdl);
            let s = 0;
            for (let i = 0; i < qp.length; i++) {
              const q = qp[i] as { exact: string; stem: string };
              const ef = d.exact.get(q.exact) ?? 0;
              if (ef > 0) {
                s += ((idfExact[i] as number) * ef * (K1 + 1)) / (ef + norm);
              } else {
                const sf = d.stems.get(q.stem) ?? 0;
                if (sf > 0) s += 0.5 * (((idfStem[i] as number) * sf * (K1 + 1)) / (sf + norm));
              }
            }
            if (s > 0) hitsForQ.push({ id: d.dossier.id, score: s });
          }
          hitsForQ.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
          for (const [idx, h] of hitsForQ.entries()) {
            const add = activeQueries.length > 1 ? 1 / (RRF_K + idx + 1) : h.score;
            scoreMap.set(h.id, (scoreMap.get(h.id) ?? 0) + add);
          }
        }
        rankedDossiers = freshDossiers
          .filter((d) => (scoreMap.get(d.id) ?? 0) > 0)
          .map((d) => ({
            id: d.id,
            scope: d.scope,
            slug: d.slug,
            title: d.title,
            status: "fresh" as const,
            updatedAt: d.updatedAt,
            excerpt: d.bodyMarkdown.replace(/\s+/g, " ").trim().slice(0, 240),
            score: scoreMap.get(d.id) ?? 0,
          }))
          .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1))
          .slice(0, 3);
      }
    }

    // Authorized pending hints (counts only, clean-room filtered; never leak blocked or draft data).
    let pendingCounts: RecallPendingCounts = { openDrafts: 0, proposedFacts: 0 };
    if (scopes.length > 0) {
      const ph = scopes.map(() => "?").join(", ");
      const draftRows = this.db
        .prepare(
          `SELECT a.modality, i.kind, COALESCE(i.clean_room_tier, 'unknown') AS clean_room_tier
           FROM item i
           JOIN artifact a ON a.id = i.artifact_id
           WHERE i.scope IN (${ph})
             AND i.branch_status = 'draft'
             AND i.deleted_at IS NULL
             AND a.deleted_at IS NULL`,
        )
        .all(...scopes) as {
        readonly modality: Modality;
        readonly kind: ItemKind;
        readonly clean_room_tier: CleanRoomTier;
      }[];
      const openDrafts = draftRows.filter((r) => {
        const isRepoLike = r.modality === "github_repo" || r.modality === "local_doc";
        return isCleanRoomVisible(layer1.effectiveMode, r.clean_room_tier, r.kind, isRepoLike);
      }).length;

      const factRows = this.db
        .prepare(
          `SELECT f.source_item_id, i.deleted_at, a.id AS art_id, a.deleted_at AS art_deleted_at,
                  a.modality, i.kind, COALESCE(i.clean_room_tier, 'unknown') AS clean_room_tier
           FROM fact f
           LEFT JOIN item i ON i.id = f.source_item_id
           LEFT JOIN artifact a ON a.id = i.artifact_id
           WHERE f.scope IN (${ph}) AND f.status = 'proposed'`,
        )
        .all(...scopes) as {
        readonly source_item_id: string | null;
        readonly deleted_at: number | null;
        readonly art_id: string | null;
        readonly art_deleted_at: number | null;
        readonly modality: Modality | null;
        readonly kind: ItemKind | null;
        readonly clean_room_tier: CleanRoomTier | null;
      }[];
      const proposedFacts = factRows.filter((r) =>
        isSourceItemEligible(r.source_item_id, r),
      ).length;
      pendingCounts = { openDrafts, proposedFacts };
    }

    // Build byte-budgeted CaMeL XML and egress-filtered structured layers in strict authority order.
    const egressFilters = this.createRecallEgressFilters(principal);
    const rendered = await this.renderRecallXml(
      budgetBytes,
      {
        curatedMemories: rankedMemories,
        canonicalDocs: layer1.canonicalDocs,
        dossiers: rankedDossiers,
        rawEvidence: layer1.rawEvidence,
        pendingCounts,
      },
      egressFilters,
    );
    const curatedMemories = rendered.curatedMemories;
    const canonicalDocs = rendered.canonicalDocs;
    const dossiers = rendered.dossiers;
    const rawEvidence = rendered.rawEvidence;

    const abstained =
      curatedMemories.length === 0 &&
      canonicalDocs.length === 0 &&
      dossiers.length === 0 &&
      rawEvidence.length === 0;
    const abstainReason = abstained
      ? activeQueries.length === 0
        ? "empty_query"
        : layer1.abstainReason === "no_candidates"
          ? "no_candidates"
          : "no_matches"
      : undefined;

    let explain: RecallExplain | undefined;
    if (input.explain) {
      // Check wake membership per scope of matched Layer 3 memories (strictly authorized scopes).
      const wakeInByScope = new Map<string, Set<string>>();
      const wakeIndexByScope = new Map<string, Set<string>>();
      const unescapeAttr = (raw: string) =>
        raw
          .replaceAll("&quot;", '"')
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&");
      for (const mem of curatedMemories) {
        if (wakeInByScope.has(mem.scope)) continue;
        const wakeRes = await this.relembra.wake(principal, {
          scope: mem.scope,
          budgetBytes: 9_500,
        });
        const inWake = new Set<string>();
        const inIndex = new Set<string>();
        for (const m of wakeRes.text.matchAll(/<memory id="([^"]+)"/g)) {
          const id = unescapeAttr(m[1] ?? "");
          if (id) inWake.add(id);
        }
        for (const m of wakeRes.text.matchAll(/<index id="([^"]+)"/g)) {
          const id = unescapeAttr(m[1] ?? "");
          if (id) inIndex.add(id);
        }
        wakeInByScope.set(mem.scope, inWake);
        wakeIndexByScope.set(mem.scope, inIndex);
      }

      const layer3WakeStatus = curatedMemories.map((mem) => ({
        memoryId: mem.id,
        scope: mem.scope,
        status: wakeInByScope.get(mem.scope)?.has(mem.id)
          ? ("in_wake" as const)
          : wakeIndexByScope.get(mem.scope)?.has(mem.id)
            ? ("evicted_to_index" as const)
            : ("omitted_from_wake" as const),
      }));

      const nearReason: RecallExplainNearMiss["reason"] =
        activeQueries.length === 0 ? "empty_query" : "no_lexical_overlap";
      const authorizedNearMisses: RecallExplainNearMiss[] = [];
      for (const nm of layer1.nearMisses) {
        const safe = await egressFilters.filterSpan(nm);
        if (safe === undefined) continue;
        authorizedNearMisses.push({
          spanId: safe.spanId,
          artifactId: safe.artifactId,
          scope: safe.scope,
          citation: safe.citation,
          score: safe.score,
          publishedAt: safe.publishedAt,
          ingestedAt: safe.ingestedAt,
          reason: safe.score > 0 ? "below_min_score" : nearReason,
        });
      }

      const suggestedActions: string[] = [];
      if (pendingCounts.openDrafts > 0) {
        suggestedActions.push(
          "Review open drafts in authorized scope(s): relembra-studio doc drafts --scope <scope> (owner publishes with doc publish)",
        );
      }
      if (pendingCounts.proposedFacts > 0) {
        suggestedActions.push(
          "Review pending candidate facts via kb_promote_candidate action=list",
        );
      }
      if (
        layer3WakeStatus.some(
          (w) => w.status === "evicted_to_index" || w.status === "omitted_from_wake",
        )
      ) {
        suggestedActions.push(
          "Some matching Layer 3 memories did not fit in wake; pin critical rules or raise wake budgetBytes",
        );
      }
      if (abstained) {
        suggestedActions.push(
          "Retry with 1-3 synonym altQueries, capture/update a living doc via kb_doc put, or inspect authorized docs with kb_doc list",
        );
      } else if (
        rawEvidence.length > 0 &&
        canonicalDocs.length === 0 &&
        curatedMemories.length === 0
      ) {
        suggestedActions.push(
          "Only raw evidence matched; distill durable facts into a living doc (kb_doc put) or Layer 3 memory (note/supersede) with source date",
        );
      }

      explain = {
        authorizedScopes: scopes,
        effectiveCleanRoomMode: layer1.effectiveMode,
        queriesEvaluated: layer1.queriesEvaluated,
        layer3WakeStatus,
        authorizedNearMisses,
        pendingCounts,
        suggestedActions,
      };
    }

    return {
      query: input.query,
      queriesUsed,
      scopes,
      effectiveCleanRoomMode: layer1.effectiveMode,
      abstained,
      ...(abstainReason !== undefined ? { abstainReason } : {}),
      curatedMemories,
      canonicalDocs,
      dossiers,
      rawEvidence,
      pendingCounts,
      renderedXml: rendered.xml,
      ...(explain !== undefined ? { explain } : {}),
    };
  }

  private createRecallEgressFilters(principal: StudioPrincipal) {
    const egress = this.defaultEgress;
    const egressPrincipal = {
      id: principal.id,
      readable: [...principal.readable],
      writable: [...principal.writable],
      promotable: [...principal.promotable],
      owned: [...principal.owned],
      pinnable: [...principal.pinnable],
      trustCeiling: principal.trustCeiling,
    };

    const filterText = async (raw: string): Promise<string | undefined> => {
      const dec = await egress(raw, egressPrincipal);
      return dec.allow === true ? dec.text : undefined;
    };

    const filterOptional = async (raw: string | null): Promise<string | null | undefined> => {
      if (raw === null) return null;
      return await filterText(raw);
    };

    const filterSpan = async (h: SpanHit): Promise<SpanHit | undefined> => {
      const safeText = await filterText(h.text);
      const safeTitle = await filterText(h.title);
      const safeCanonicalKey = await filterText(h.canonicalKey);
      if (safeText === undefined || safeTitle === undefined || safeCanonicalKey === undefined) {
        return undefined;
      }
      const safeSection = await filterOptional(h.sectionPath);
      const safeFile = await filterOptional(h.filePath);
      const safeSymbol = await filterOptional(h.symbolName);
      const safeUrl = await filterOptional(h.canonicalUrl);
      const safeRepoFullName = await filterOptional(h.repoFullName);
      const safeRepoCommitSha = await filterOptional(h.repoCommitSha);
      const safeLicenseSpdx = await filterOptional(h.licenseSpdx);
      if (
        safeSection === undefined ||
        safeFile === undefined ||
        safeSymbol === undefined ||
        safeUrl === undefined ||
        safeRepoFullName === undefined ||
        safeRepoCommitSha === undefined ||
        safeLicenseSpdx === undefined
      ) {
        return undefined;
      }
      const safeOriginalCitation = await filterText(h.citation);
      if (safeOriginalCitation === undefined) return undefined;
      const rebuiltCitation = buildSpanCitation({
        modality: h.modality,
        canonicalKey: safeCanonicalKey,
        sectionPath: safeSection,
        pageNumber: h.pageNumber,
        timeStartMs: h.timeStartMs,
        repoFullName: safeRepoFullName,
        repoCommitSha: safeRepoCommitSha,
        filePath: safeFile,
        symbolName: safeSymbol,
      });
      const safeCitation = await filterText(rebuiltCitation);
      if (safeCitation === undefined) return undefined;
      return {
        ...h,
        text: safeText,
        title: safeTitle,
        citation: safeCitation,
        canonicalKey: safeCanonicalKey,
        sectionPath: safeSection,
        filePath: safeFile,
        symbolName: safeSymbol,
        canonicalUrl: safeUrl,
        repoFullName: safeRepoFullName,
        repoCommitSha: safeRepoCommitSha,
        licenseSpdx: safeLicenseSpdx,
      };
    };

    return { egress, egressPrincipal, filterText, filterSpan };
  }

  private async renderRecallXml(
    budgetBytes: number,
    data: {
      readonly curatedMemories: readonly RecallMemoryHit[];
      readonly canonicalDocs: readonly SpanHit[];
      readonly dossiers: readonly RecallDossierHit[];
      readonly rawEvidence: readonly SpanHit[];
      readonly pendingCounts: RecallPendingCounts;
    },
    egressFilters: ReturnType<StudioHub["createRecallEgressFilters"]>,
  ): Promise<{
    readonly xml: string;
    readonly curatedMemories: RecallMemoryHit[];
    readonly canonicalDocs: SpanHit[];
    readonly dossiers: RecallDossierHit[];
    readonly rawEvidence: SpanHit[];
  }> {
    const { egress, egressPrincipal, filterText, filterSpan } = egressFilters;

    const filteredMemories: RecallMemoryHit[] = [];
    for (const m of data.curatedMemories) {
      const safeText = await filterText(m.text);
      if (safeText !== undefined) filteredMemories.push({ ...m, text: safeText });
    }
    const filteredDocs: SpanHit[] = [];
    for (const h of data.canonicalDocs) {
      const safe = await filterSpan(h);
      if (safe !== undefined) filteredDocs.push(safe);
    }
    const filteredDossiers: RecallDossierHit[] = [];
    for (const d of data.dossiers) {
      const safeTitle = await filterText(d.title);
      const safeExcerpt = await filterText(d.excerpt);
      if (safeTitle !== undefined && safeExcerpt !== undefined) {
        filteredDossiers.push({ ...d, title: safeTitle, excerpt: safeExcerpt });
      }
    }
    const filteredRaw: SpanHit[] = [];
    for (const h of data.rawEvidence) {
      const safe = await filterSpan(h);
      if (safe !== undefined) filteredRaw.push(safe);
    }

    const memLines = filteredMemories.map(
      (m) =>
        `  <memory id="${escapeXmlEvidence(m.id)}" scope="${escapeXmlEvidence(m.scope)}" rev="${m.revision}" trust="${escapeXmlEvidence(m.trust)}" at="${escapeXmlEvidence(m.at)}">${escapeXmlEvidence(m.text)}</memory>`,
    );
    const docLines = filteredDocs.map((h) => {
      const pub = formatIsoDateUtc(h.publishedAt);
      const dateAttr = pub ? ` date="${escapeXmlEvidence(pub)}"` : "";
      const ing = escapeXmlEvidence(formatIsoDateUtc(h.ingestedAt) ?? "");
      return `  <doc span="${escapeXmlEvidence(h.spanId)}" artifact="${escapeXmlEvidence(h.artifactId)}" scope="${escapeXmlEvidence(h.scope)}" rev="${h.revision}" trust="${escapeXmlEvidence(h.trust)}"${dateAttr} ingested="${ing}" cite="${escapeXmlEvidence(h.citation)}">${escapeXmlEvidence(h.text)}</doc>`;
    });
    const dosLines = filteredDossiers.map((d) => {
      const upd = escapeXmlEvidence(formatIsoDateUtc(d.updatedAt) ?? "");
      return `  <dossier id="${escapeXmlEvidence(d.id)}" slug="${escapeXmlEvidence(d.slug)}" scope="${escapeXmlEvidence(d.scope)}" status="${d.status}" updated="${upd}">${escapeXmlEvidence(d.title)}: ${escapeXmlEvidence(d.excerpt)}</dossier>`;
    });
    const rawLines = filteredRaw.map((h) => {
      const pub = formatIsoDateUtc(h.publishedAt);
      const dateAttr = pub ? ` date="${escapeXmlEvidence(pub)}"` : "";
      const ing = escapeXmlEvidence(formatIsoDateUtc(h.ingestedAt) ?? "");
      return `  <evidence span="${escapeXmlEvidence(h.spanId)}" artifact="${escapeXmlEvidence(h.artifactId)}" scope="${escapeXmlEvidence(h.scope)}" trust="${escapeXmlEvidence(h.trust)}" freshness="${escapeXmlEvidence(h.freshnessStatus)}" tier="${escapeXmlEvidence(h.cleanRoomTier)}"${dateAttr} ingested="${ing}" cite="${escapeXmlEvidence(h.citation)}">${escapeXmlEvidence(h.text)}</evidence>`;
    });

    const buildXml = (
      mCount: number,
      dCount: number,
      dosCount: number,
      rCount: number,
      includePending: boolean,
    ): string => {
      const parts = ["<recall_result>"];
      if (mCount > 0) {
        parts.push("<curated_memories>", ...memLines.slice(0, mCount), "</curated_memories>");
      }
      if (dCount > 0) {
        parts.push("<canonical_docs>", ...docLines.slice(0, dCount), "</canonical_docs>");
      }
      if (dosCount > 0) {
        parts.push("<dossiers>", ...dosLines.slice(0, dosCount), "</dossiers>");
      }
      if (rCount > 0) {
        parts.push("<raw_evidence>", ...rawLines.slice(0, rCount), "</raw_evidence>");
      }
      if (
        includePending &&
        (data.pendingCounts.openDrafts > 0 || data.pendingCounts.proposedFacts > 0)
      ) {
        parts.push(
          `<pending_hints drafts="${data.pendingCounts.openDrafts}" proposed_facts="${data.pendingCounts.proposedFacts}" />`,
        );
      }
      parts.push("</recall_result>");
      return parts.join("\n");
    };

    const tryRender = async (
      raw: string,
    ): Promise<{ readonly text: string; readonly modified: boolean } | undefined> => {
      const dec = await egress(raw, egressPrincipal);
      if (dec.allow !== true) throw new EgressDeniedError(String(dec.reason));
      if (utf8Bytes(dec.text) > budgetBytes) return undefined;
      return { text: dec.text, modified: dec.text !== raw };
    };

    const full = await tryRender(
      buildXml(memLines.length, docLines.length, dosLines.length, rawLines.length, true),
    );
    if (full !== undefined) {
      if (full.modified) {
        return {
          xml: full.text,
          curatedMemories: [],
          canonicalDocs: [],
          dossiers: [],
          rawEvidence: [],
        };
      }
      return {
        xml: full.text,
        curatedMemories: filteredMemories,
        canonicalDocs: filteredDocs,
        dossiers: filteredDossiers,
        rawEvidence: filteredRaw,
      };
    }

    const empty = await tryRender(buildXml(0, 0, 0, 0, false));
    if (empty === undefined) throw new BudgetError(budgetBytes);

    let mCount = 0;
    let dCount = 0;
    let dosCount = 0;
    let rCount = 0;
    let best = empty;

    for (let i = 1; i <= memLines.length; i++) {
      const cand = await tryRender(buildXml(i, dCount, dosCount, rCount, false));
      if (cand === undefined) break;
      mCount = i;
      best = cand;
    }
    for (let i = 1; i <= docLines.length; i++) {
      const cand = await tryRender(buildXml(mCount, i, dosCount, rCount, false));
      if (cand === undefined) break;
      dCount = i;
      best = cand;
    }
    for (let i = 1; i <= dosLines.length; i++) {
      const cand = await tryRender(buildXml(mCount, dCount, i, rCount, false));
      if (cand === undefined) break;
      dosCount = i;
      best = cand;
    }
    for (let i = 1; i <= rawLines.length; i++) {
      const cand = await tryRender(buildXml(mCount, dCount, dosCount, i, false));
      if (cand === undefined) break;
      rCount = i;
      best = cand;
    }
    if (data.pendingCounts.openDrafts > 0 || data.pendingCounts.proposedFacts > 0) {
      const withPending = await tryRender(buildXml(mCount, dCount, dosCount, rCount, true));
      if (withPending !== undefined) best = withPending;
    }
    if (best.modified) {
      return {
        xml: best.text,
        curatedMemories: [],
        canonicalDocs: [],
        dossiers: [],
        rawEvidence: [],
      };
    }
    return {
      xml: best.text,
      curatedMemories: filteredMemories.slice(0, mCount),
      canonicalDocs: filteredDocs.slice(0, dCount),
      dossiers: filteredDossiers.slice(0, dosCount),
      rawEvidence: filteredRaw.slice(0, rCount),
    };
  }

  async renderEvidence(
    principal: StudioPrincipal,
    hits: readonly SpanHit[],
    budgetBytes = 9_500,
    egressFilter?: EgressFilter,
  ): Promise<{ readonly text: string; readonly spanIds: readonly string[] }> {
    if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1) {
      throw new RangeError("budgetBytes must be a positive integer");
    }
    const egress = egressFilter ?? this.defaultEgress;
    const lines = hits.map((h) => {
      const pub = formatIsoDateUtc(h.publishedAt);
      const dateAttr = pub ? ` date="${escapeXmlEvidence(pub)}"` : "";
      const ing = escapeXmlEvidence(formatIsoDateUtc(h.ingestedAt) ?? "");
      return `<evidence span="${escapeXmlEvidence(h.spanId)}" artifact="${escapeXmlEvidence(h.artifactId)}" scope="${escapeXmlEvidence(h.scope)}" trust="${escapeXmlEvidence(h.trust)}" freshness="${escapeXmlEvidence(h.freshnessStatus)}" tier="${escapeXmlEvidence(h.cleanRoomTier)}"${dateAttr} ingested="${ing}" cite="${escapeXmlEvidence(h.citation)}">${escapeXmlEvidence(h.text)}</evidence>`;
    });

    const tryCount = async (count: number): Promise<string | undefined> => {
      const raw = ["<knowledge_brief>", ...lines.slice(0, count), "</knowledge_brief>"].join("\n");
      const dec = await egress(raw, {
        id: principal.id,
        readable: [...principal.readable],
        writable: [...principal.writable],
        promotable: [...principal.promotable],
        owned: [...principal.owned],
        pinnable: [...principal.pinnable],
        trustCeiling: principal.trustCeiling,
      });
      if (dec.allow !== true) throw new EgressDeniedError(String(dec.reason));
      return utf8Bytes(dec.text) <= budgetBytes ? dec.text : undefined;
    };

    const full = await tryCount(lines.length);
    if (full !== undefined) {
      return { text: full, spanIds: hits.map((h) => h.spanId) };
    }
    const empty = await tryCount(0);
    if (empty === undefined) throw new BudgetError(budgetBytes);

    let lo = 0;
    let hi = lines.length;
    let best = empty;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      const rendered = await tryCount(mid);
      if (rendered === undefined) hi = mid;
      else {
        lo = mid;
        best = rendered;
      }
    }
    return { text: best, spanIds: hits.slice(0, lo).map((h) => h.spanId) };
  }

  zoomArtifactOrSpan(
    principal: StudioPrincipal,
    input: {
      readonly artifactId?: string | undefined;
      readonly spanId?: string | undefined;
      readonly requestTicket?: boolean | undefined;
    },
  ): {
    readonly artifact: Artifact;
    readonly captureEvents: readonly CaptureEvent[];
    readonly spans: readonly SpanHit[];
    readonly tickets: readonly AttachmentTicketRecord[];
  } {
    let artifactId = input.artifactId;
    if (artifactId === undefined && input.spanId !== undefined) {
      const row = this.db
        .prepare(
          `SELECT i.artifact_id, s.scope FROM span s
           JOIN item i ON i.id = s.item_id
           WHERE s.id = ?`,
        )
        .get(input.spanId) as { artifact_id: string; scope: string } | undefined;
      if (!row || !principal.readable.includes(row.scope)) {
        throw new MemoryNotFoundError();
      }
      artifactId = row.artifact_id;
    }
    if (!artifactId) throw new MemoryNotFoundError();

    const artifact = this.readArtifactById(artifactId);
    if (!artifact || !principal.readable.includes(artifact.scope)) {
      throw new MemoryNotFoundError();
    }

    const effectiveMode = strictestCleanRoomMode([
      principal.cleanRoomMode,
      this.resolveScopePolicyRow(artifact.scope).cleanRoomMode,
    ]);
    const isRepoLike = artifact.modality === "github_repo" || artifact.modality === "local_doc";

    const capRows = this.db
      .prepare("SELECT * FROM capture_event WHERE artifact_id = ? ORDER BY captured_at DESC")
      .all(artifact.id) as Record<string, unknown>[];

    const spanRows = this.db
      .prepare(
        `SELECT s.*, i.kind AS item_kind, i.revision, i.ingested_at, i.git_commit_sha, i.trust, i.license_spdx AS item_license_spdx, i.clean_room_tier AS item_clean_room_tier
         FROM span s
         JOIN item i ON i.id = s.item_id
         WHERE i.artifact_id = ? AND i.deleted_at IS NULL AND i.branch_status = 'canonical'
         ORDER BY i.seq ASC, s.ordinal ASC LIMIT 120`,
      )
      .all(artifact.id) as Record<string, unknown>[];

    const visibleSpans: SpanHit[] = [];
    const attachmentIds = new Set<string>();
    for (const r of spanRows) {
      const kind = r["item_kind"] as ItemKind;
      const effectiveTier =
        (r["item_clean_room_tier"] as CleanRoomTier | null | undefined) ?? "unknown";
      if (!isCleanRoomVisible(effectiveMode, effectiveTier, kind, isRepoLike)) continue;
      const attId = (r["keyframe_attachment_id"] as string | null) ?? null;
      if (attId) attachmentIds.add(attId);
      visibleSpans.push({
        spanId: r["id"] as string,
        itemId: r["item_id"] as string,
        artifactId: artifact.id,
        scope: artifact.scope,
        modality: artifact.modality,
        itemKind: kind,
        title: artifact.title ?? artifact.canonicalKey,
        canonicalUrl: artifact.canonicalUrl,
        canonicalKey: artifact.canonicalKey,
        repoFullName: artifact.repoFullName,
        repoCommitSha: (r["git_commit_sha"] as string | null) ?? null,
        licenseSpdx: (r["item_license_spdx"] as string | null) ?? artifact.licenseSpdx,
        cleanRoomTier: effectiveTier,
        freshnessStatus: artifact.freshnessStatus,
        trust: r["trust"] as Trust,
        revision: r["revision"] as number,
        ordinal: r["ordinal"] as number,
        sectionPath: (r["section_path"] as string | null) ?? null,
        pageNumber: (r["page_number"] as number | null) ?? null,
        timeStartMs: (r["time_start_ms"] as number | null) ?? null,
        timeEndMs: (r["time_end_ms"] as number | null) ?? null,
        filePath: (r["file_path"] as string | null) ?? null,
        symbolName: (r["symbol_name"] as string | null) ?? null,
        keyframeAttachmentId: attId,
        citation: buildSpanCitation({
          modality: artifact.modality,
          canonicalKey: artifact.canonicalKey,
          sectionPath: (r["section_path"] as string | null) ?? null,
          pageNumber: (r["page_number"] as number | null) ?? null,
          timeStartMs: (r["time_start_ms"] as number | null) ?? null,
          repoFullName: artifact.repoFullName,
          repoCommitSha: (r["git_commit_sha"] as string | null) ?? null,
          filePath: (r["file_path"] as string | null) ?? null,
          symbolName: (r["symbol_name"] as string | null) ?? null,
        }),
        text: r["text"] as string,
        score: 1,
        publishedAt: artifact.publishedAt,
        ingestedAt: r["ingested_at"] as number,
      });
    }

    const tickets: AttachmentTicketRecord[] = [];
    if (input.requestTicket) {
      const now = this.clock.now();
      for (const attId of attachmentIds) {
        const ticketId = `tkt_${randomBytes(32).toString("base64url")}`;
        const expiresAt = now + 120_000;
        this.db
          .prepare(
            `INSERT INTO attachment_ticket(ticket_id, scope, principal_id, attachment_id, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(ticketId, artifact.scope, principal.id, attId, now, expiresAt);
        tickets.push({
          ticketId,
          scope: artifact.scope,
          principalId: principal.id,
          attachmentId: attId,
          createdAt: now,
          expiresAt,
          consumedAt: null,
        });
      }
    }

    return {
      artifact,
      captureEvents: capRows.map((c) => this.mapCaptureEvent(c)),
      spans: visibleSpans,
      tickets,
    };
  }

  /**
   * One-shot redemption. The ticket's scope must still be readable by the redeeming principal, so
   * access revoked after the ticket was issued voids the download too.
   */
  consumeAttachmentTicket(
    principal: StudioPrincipal,
    ticketId: string,
  ): { readonly mime: string; readonly filename: string; readonly bytes: Buffer } | undefined {
    const readable = [...new Set(principal.readable)];
    if (readable.length === 0) return undefined;
    const now = this.clock.now();
    return this.runImmediate(() => {
      const updated = this.db
        .prepare(
          `UPDATE attachment_ticket
           SET consumed_at = ?
           WHERE ticket_id = ?
             AND principal_id = ?
             AND consumed_at IS NULL
             AND expires_at > ?
             AND scope IN (${readable.map(() => "?").join(", ")})
           RETURNING attachment_id, scope`,
        )
        .get(now, ticketId, principal.id, now, ...readable) as
        | { attachment_id: string; scope: string }
        | undefined;
      if (!updated) return undefined;

      const att = this.db
        .prepare(
          `SELECT a.* FROM attachment a
           JOIN item i ON i.id = a.item_id
           LEFT JOIN artifact art ON art.id = i.artifact_id
           WHERE a.id = ? AND i.deleted_at IS NULL AND i.branch_status = 'canonical'
             AND (art.id IS NULL OR art.deleted_at IS NULL)`,
        )
        .get(updated.attachment_id) as Record<string, unknown> | undefined;
      if (!att) return undefined;

      let data: Buffer;
      const envId = att["envelope_id"] as string | null;
      if (envId) {
        data = openEnvelope(this.studioDb.vaultDir, envId);
      } else {
        data = Buffer.from((att["text_extracted"] as string | null) ?? "", "utf8");
      }
      return {
        mime: (att["mime"] as string | null) ?? "application/octet-stream",
        filename: (att["filename"] as string | null) ?? `${updated.attachment_id}.bin`,
        bytes: data,
      };
    });
  }

  compileDossier(
    principal: StudioPrincipal,
    input: {
      readonly scope: string;
      readonly slug: string;
      readonly title: string;
      readonly topicKind: DossierRecord["topicKind"];
      readonly bodyMarkdown: string;
      readonly claims: readonly DossierClaimInput[];
      readonly compilerModel?: string | undefined;
    },
  ): DossierRecord {
    this.requireWritableScope(principal, input.scope);
    if (input.claims.length === 0) {
      throw new RangeError("a compiled dossier must include at least one span-backed claim");
    }
    const now = this.clock.now();

    return this.runImmediate(() => {
      const dossierSources = new Map<string, { revision: number; artifact_id: string | null }>();
      for (const claim of input.claims) {
        if (claim.sources.length === 0) {
          throw new RangeError("every dossier claim requires at least one immutable span source");
        }
        for (const src of claim.sources) {
          const itemRow = this.db
            .prepare(
              `SELECT i.revision, i.artifact_id
               FROM item i
               LEFT JOIN artifact a ON a.id = i.artifact_id
               WHERE i.id = ? AND i.scope = ? AND i.deleted_at IS NULL
                 AND (a.id IS NULL OR a.deleted_at IS NULL)`,
            )
            .get(src.itemId, input.scope) as
            | { revision: number; artifact_id: string | null }
            | undefined;
          const spanOk = itemRow
            ? this.db
                .prepare("SELECT 1 FROM span WHERE id = ? AND item_id = ?")
                .get(src.spanId, src.itemId)
            : undefined;
          if (!itemRow || !spanOk) throw new MemoryNotFoundError();
          dossierSources.set(`${src.itemId}\0${src.spanId}`, itemRow);
        }
      }

      const existing = this.db
        .prepare("SELECT id FROM dossier WHERE scope = ? AND slug = ?")
        .get(input.scope, input.slug) as { id: string } | undefined;

      const dossierId = existing ? existing.id : `dos_${randomUUID()}`;
      if (existing) {
        this.db.prepare("DELETE FROM dossier_claim WHERE dossier_id = ?").run(dossierId);
        this.db
          .prepare(
            `UPDATE dossier
             SET title = ?, topic_kind = ?, status = 'rebuilding', stale_reason = NULL,
                 body_markdown = ?, compiled_at = ?, compiler_model = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.title,
            input.topicKind,
            input.bodyMarkdown,
            now,
            input.compilerModel ?? principal.provenance.model,
            now,
            dossierId,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO dossier(
               id, scope, slug, title, topic_kind, status, body_markdown,
               compiled_at, compiler_model, compiler_prompt_version, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'rebuilding', ?, ?, ?, 'rev3.1', ?)`,
          )
          .run(
            dossierId,
            input.scope,
            input.slug,
            input.title,
            input.topicKind,
            input.bodyMarkdown,
            now,
            input.compilerModel ?? principal.provenance.model,
            now,
          );
      }

      for (let i = 0; i < input.claims.length; i++) {
        const claim = input.claims[i] as DossierClaimInput;
        const claimId = `dcl_${randomUUID()}`;
        // F6 rule: insert as 'draft', attach span sources, then transition to 'supported'/'contradicted'.
        this.db
          .prepare(
            `INSERT INTO dossier_claim(
               id, dossier_id, scope, ordinal, claim_text, claim_status, confidence, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
          )
          .run(
            claimId,
            dossierId,
            input.scope,
            i,
            claim.claimText,
            claim.confidence ?? 1,
            now,
            now,
          );

        for (const src of claim.sources) {
          const itemRow = dossierSources.get(`${src.itemId}\0${src.spanId}`);
          if (!itemRow) throw new MemoryNotFoundError();
          this.db
            .prepare(
              `INSERT INTO dossier_claim_source(id, claim_id, item_id, span_id, source_revision, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
              `dcs_${randomUUID()}`,
              claimId,
              src.itemId,
              src.spanId,
              src.sourceRevision ?? itemRow.revision,
              now,
            );
          if (itemRow.artifact_id) {
            this.db
              .prepare(
                "INSERT INTO artifact_usage(id, scope, artifact_id, action, actor_kind, at) VALUES (?, ?, ?, 'dossier_cited', ?, ?)",
              )
              .run(
                `use_${randomUUID()}`,
                input.scope,
                itemRow.artifact_id,
                principal.actorKind,
                now,
              );
          }
        }

        this.db
          .prepare("UPDATE dossier_claim SET claim_status = ?, updated_at = ? WHERE id = ?")
          .run(claim.status, now, claimId);
      }

      this.db
        .prepare("UPDATE dossier SET status = 'fresh', updated_at = ? WHERE id = ?")
        .run(now, dossierId);
      this.recordAudit({
        actor: principal.id,
        action: "dossier_compile",
        scope: input.scope,
        resultCount: input.claims.length,
        detail: input.slug,
      });

      const saved = this.getDossierById(principal, dossierId);
      if (!saved) throw new ScopeDeniedError("read");
      return saved;
    });
  }

  getDossierById(
    principal: StudioPrincipal,
    idOrSlug: string,
    scope?: string,
  ): DossierRecord | undefined {
    const scopes = this.requireReadableScopes(principal, scope === undefined ? undefined : [scope]);
    return this.readDossiers(scopes, idOrSlug)[0];
  }

  listDossiers(principal: StudioPrincipal, scopes?: readonly string[]): DossierRecord[] {
    return this.readDossiers(this.requireReadableScopes(principal, scopes));
  }

  private readDossiers(scopes: string[], key?: string): DossierRecord[] {
    if (!scopes.length) return [];
    const { where, params } = scopedSelection(scopes, key);
    const dossiers = cachedStmt(
      this.db,
      `SELECT id, scope, slug, title, topic_kind AS topicKind, status, stale_reason AS staleReason,
              body_markdown AS bodyMarkdown, compiled_at AS compiledAt, updated_at AS updatedAt
       FROM dossier ${where}`,
    ).all(...params) as Omit<DossierRecord, "claims">[];
    if (!dossiers.length) return [];

    // Bind only selected IDs. Keep confidence as a SQLite REAL (JSON numbers would round it).
    type Claim = DossierRecord["claims"][number];
    const rows = cachedStmt(
      this.db,
      `SELECT c.dossier_id AS dossierId, c.id, c.ordinal, c.claim_text AS claimText,
              c.claim_status AS claimStatus, c.confidence,
              (SELECT json_group_array(json_object(
                 'itemId', item_id, 'spanId', span_id, 'sourceRevision', source_revision))
               FROM dossier_claim_source WHERE claim_id = c.id) AS sources
       FROM dossier_claim c
       WHERE c.dossier_id IN (SELECT value FROM json_each(?))
       ORDER BY c.dossier_id, c.ordinal`,
    ).all(JSON.stringify(dossiers.map((d) => d.id))) as (Omit<Claim, "sources"> & {
      dossierId: string;
      sources: string;
    })[];
    const grouped = Map.groupBy(rows, (row) => row.dossierId);
    return dossiers.map((d) => ({
      ...d,
      claims: (grouped.get(d.id) ?? []).map(
        ({ id, ordinal, claimText, claimStatus, confidence, sources }) => ({
          id,
          ordinal,
          claimText,
          claimStatus,
          confidence,
          sources: JSON.parse(sources),
        }),
      ),
    }));
  }

  upsertComparisonMatrix(
    principal: StudioPrincipal,
    input: {
      readonly scope: string;
      readonly slug: string;
      readonly title: string;
      readonly criteria: readonly string[];
      readonly cells: readonly ComparisonCellInput[];
    },
  ): ComparisonMatrixRecord {
    this.requireWritableScope(principal, input.scope);
    const now = this.clock.now();
    return this.runImmediate(() => {
      for (const cell of input.cells) {
        const artOk = this.db
          .prepare("SELECT 1 FROM artifact WHERE id = ? AND scope = ? AND deleted_at IS NULL")
          .get(cell.artifactId, input.scope);
        if (!artOk) throw new MemoryNotFoundError();
        if (cell.spanId && !cell.itemId) {
          throw new RangeError("comparison cell spanId requires itemId");
        }
        if (cell.verdictStatus === "verified" && (!cell.itemId || !cell.spanId)) {
          throw new RangeError("verified comparison cell requires itemId and spanId");
        }
        if (cell.itemId) {
          const itemOk = this.db
            .prepare(
              `SELECT 1 FROM item
               WHERE id = ? AND scope = ? AND deleted_at IS NULL AND branch_status = 'canonical'
                 AND (artifact_id IS NULL OR artifact_id = ?)`,
            )
            .get(cell.itemId, input.scope, cell.artifactId);
          if (!itemOk) throw new MemoryNotFoundError();
          if (cell.spanId) {
            const spanOk = this.db
              .prepare("SELECT 1 FROM span WHERE id = ? AND item_id = ?")
              .get(cell.spanId, cell.itemId);
            if (!spanOk) throw new MemoryNotFoundError();
          }
        }
      }

      const existing = this.db
        .prepare("SELECT id FROM comparison_matrix WHERE scope = ? AND slug = ?")
        .get(input.scope, input.slug) as { id: string } | undefined;

      const matrixId = existing ? existing.id : `cmp_${randomUUID()}`;
      if (existing) {
        this.db.prepare("DELETE FROM comparison_cell WHERE matrix_id = ?").run(matrixId);
        this.db
          .prepare(
            `UPDATE comparison_matrix
             SET title = ?, status = 'fresh', stale_reason = NULL, criteria_json = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(input.title, JSON.stringify(input.criteria), now, matrixId);
      } else {
        this.db
          .prepare(
            `INSERT INTO comparison_matrix(id, scope, slug, title, status, criteria_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'fresh', ?, ?, ?)`,
          )
          .run(
            matrixId,
            input.scope,
            input.slug,
            input.title,
            JSON.stringify(input.criteria),
            now,
            now,
          );
      }

      for (const cell of input.cells) {
        this.db
          .prepare(
            `INSERT INTO comparison_cell(
               id, matrix_id, scope, artifact_id, criterion_key, value_text, verdict_status, item_id, span_id, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `cc_${randomUUID()}`,
            matrixId,
            input.scope,
            cell.artifactId,
            cell.criterionKey,
            cell.valueText,
            cell.verdictStatus,
            cell.itemId ?? null,
            cell.spanId ?? null,
            now,
          );
        this.db
          .prepare(
            "INSERT INTO artifact_usage(id, scope, artifact_id, action, actor_kind, at) VALUES (?, ?, ?, 'compare_cited', ?, ?)",
          )
          .run(`use_${randomUUID()}`, input.scope, cell.artifactId, principal.actorKind, now);
      }

      this.recordAudit({
        actor: principal.id,
        action: "compare",
        scope: input.scope,
        resultCount: input.cells.length,
        detail: input.slug,
      });

      const saved = this.getComparisonMatrix(principal, matrixId);
      if (!saved) throw new ScopeDeniedError("read");
      return saved;
    });
  }

  getComparisonMatrix(
    principal: StudioPrincipal,
    idOrSlug: string,
  ): ComparisonMatrixRecord | undefined {
    return this.readMatrices(this.requireReadableScopes(principal), idOrSlug)[0];
  }

  listComparisonMatrices(
    principal: StudioPrincipal,
    scopes?: readonly string[],
  ): ComparisonMatrixRecord[] {
    return this.readMatrices(this.requireReadableScopes(principal, scopes));
  }

  private readMatrices(scopes: string[], key?: string): ComparisonMatrixRecord[] {
    if (!scopes.length) return [];
    const { where, params } = scopedSelection(scopes, key);
    const rows = cachedStmt(
      this.db,
      `SELECT m.id, scope, slug, title, status, stale_reason AS staleReason,
              criteria_json AS criteria, created_at AS createdAt, updated_at AS updatedAt,
              (SELECT json_group_array(json_object(
                'id', id, 'artifactId', artifact_id, 'criterionKey', criterion_key,
                'valueText', value_text, 'verdictStatus', verdict_status,
                'itemId', item_id, 'spanId', span_id))
               FROM comparison_cell WHERE matrix_id = m.id) AS cells
       FROM comparison_matrix m ${where}`,
    ).all(...params) as (Omit<ComparisonMatrixRecord, "criteria" | "cells"> & {
      criteria: string;
      cells: string;
    })[];
    return rows.map((row) => ({
      ...row,
      criteria: JSON.parse(row.criteria),
      cells: JSON.parse(row.cells),
    }));
  }

  /**
   * Layer 3 bridge step 1: agents can ONLY propose a candidate fact (`status = 'proposed'`),
   * never write directly into `relembra` `wake` as `owner`.
   */
  proposeFactCandidate(
    principal: StudioPrincipal,
    input: {
      readonly scope: string;
      readonly itemId: string;
      readonly spanId: string;
      readonly proposedText: string;
      readonly subjectName?: string | undefined;
      readonly rationale?: string | undefined;
    },
  ): ProposedFactRow {
    this.requireWritableScope(principal, input.scope);
    const trimmed = input.proposedText.replace(/\s+/g, " ").trim();
    if (trimmed === "" || utf8Bytes(trimmed) > 280) {
      throw new RangeError("proposedText must be 1..280 UTF-8 bytes on a single line");
    }
    const now = this.clock.now();
    return this.runImmediate(() => {
      // Check referenced source inside the target scope before insert so foreign and missing IDs return identical 404 errors (HN-02).
      const srcItem = this.db
        .prepare(
          `SELECT i.id
           FROM item i
           LEFT JOIN artifact a ON a.id = i.artifact_id
           WHERE i.id = ? AND i.scope = ? AND i.deleted_at IS NULL
             AND (a.id IS NULL OR a.deleted_at IS NULL)`,
        )
        .get(input.itemId, input.scope);
      const srcSpan = srcItem
        ? this.db
            .prepare("SELECT 1 FROM span WHERE id = ? AND item_id = ?")
            .get(input.spanId, input.itemId)
        : undefined;
      if (!srcItem || !srcSpan) {
        throw new MemoryNotFoundError();
      }
      const subjName = (input.subjectName ?? "knowledge-fact").trim();
      let ent = this.db
        .prepare("SELECT id FROM entity WHERE scope = ? AND kind = 'topic' AND name = ?")
        .get(input.scope, subjName) as { id: string } | undefined;
      if (!ent) {
        const entId = `ent_${randomUUID()}`;
        this.db
          .prepare("INSERT INTO entity(id, scope, kind, name) VALUES (?, ?, 'topic', ?)")
          .run(entId, input.scope, subjName);
        ent = { id: entId };
      }
      const factId = `fct_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO fact(
             id, scope, subject_entity_id, predicate, object_text, asserted_at, ingested_at,
             confidence, status, source_item_id, source_span_id, created_at
           ) VALUES (?, ?, ?, 'curated_fact', ?, ?, ?, 0.9, 'proposed', ?, ?, ?)`,
        )
        .run(factId, input.scope, ent.id, trimmed, now, now, input.itemId, input.spanId, now);

      this.db
        .prepare(
          `INSERT INTO citation(id, owner_kind, owner_id, item_id, span_id, quote, created_at)
           VALUES (?, 'fact', ?, ?, ?, ?, ?)`,
        )
        .run(
          `cit_${randomUUID()}`,
          factId,
          input.itemId,
          input.spanId,
          input.rationale ?? trimmed,
          now,
        );

      return {
        id: factId,
        scope: input.scope,
        subjectName: subjName,
        predicate: "curated_fact",
        objectText: trimmed,
        status: "proposed",
        sourceItemId: input.itemId,
        sourceSpanId: input.spanId,
        createdAt: now,
      };
    });
  }

  listFactSummaries(principal: StudioPrincipal) {
    const allowed = this.requireReadableScopes(principal);
    if (allowed.length === 0) return [];
    const rows = cachedStmt(
      this.db,
      `SELECT f.scope, f.object_text, f.status
       FROM fact f
       JOIN entity e ON e.id = f.subject_entity_id
       WHERE f.scope IN (SELECT value FROM json_each(?)) AND f.status IN ('proposed', 'accepted', 'rejected')
       ORDER BY f.created_at DESC LIMIT 100`,
    ).all(JSON.stringify(allowed)) as {
      scope: string;
      object_text: string | null;
      status: string;
    }[];
    return rows
      .filter((r) => r.status === "proposed")
      .map((r) => ({ scope: r.scope, objectText: r.object_text ?? "" }));
  }

  listProposedFacts(principal: StudioPrincipal, scopes?: readonly string[]): ProposedFactRow[] {
    const allowed = this.requireReadableScopes(principal, scopes);
    if (allowed.length === 0) return [];
    const rows = cachedStmt(
      this.db,
      `SELECT f.*, e.name AS subject_name
       FROM fact f
       JOIN entity e ON e.id = f.subject_entity_id
       WHERE f.scope IN (SELECT value FROM json_each(?)) AND f.status IN ('proposed', 'accepted', 'rejected')
       ORDER BY f.created_at DESC LIMIT 100`,
    ).all(JSON.stringify(allowed)) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      scope: r["scope"] as string,
      subjectName: r["subject_name"] as string,
      predicate: r["predicate"] as string,
      objectText: (r["object_text"] as string | null) ?? "",
      status: r["status"] as string,
      sourceItemId: (r["source_item_id"] as string | null) ?? null,
      sourceSpanId: (r["source_span_id"] as string | null) ?? null,
      createdAt: r["created_at"] as number,
    }));
  }

  private ownedFact(principal: StudioPrincipal, factId: string) {
    if (
      principal.actorKind !== "human" ||
      principal.trustCeiling !== "owner" ||
      principal.owned.length === 0
    ) {
      throw new ScopeDeniedError("own");
    }
    const fact = this.db
      .prepare(
        "SELECT scope, object_text AS text, source_item_id AS itemId, source_span_id AS spanId FROM fact WHERE id = ?",
      )
      .get(factId) as
      | { scope: string; text: string | null; itemId: string | null; spanId: string | null }
      | undefined;
    if (!fact || !principal.owned.includes(fact.scope)) throw new MemoryNotFoundError();
    return fact;
  }

  // Called under BEGIN IMMEDIATE. The running ledger row reserves a proposal across await.
  private requireOpenReview(factId: string, scope: string): void {
    const row = this.db
      .prepare(
        `SELECT status, EXISTS (
         SELECT 1 FROM deletion_ledger
         WHERE scope = ? AND reason = 'pending_fact_promotion' AND status = 'running'
           AND json_valid(proof_json) AND json_extract(proof_json, '$.factId') = ?
       ) AS promoting FROM fact WHERE id = ? AND scope = ?`,
      )
      .get(scope, factId, factId, scope);
    if (!row) throw new MemoryNotFoundError();
    if (row["status"] !== "proposed" || row["promoting"]) {
      throw new FactReviewConflict(Boolean(row["promoting"]));
    }
  }

  async getFactReviewLeads(
    principal: StudioPrincipal,
    factId: string,
  ): Promise<
    readonly {
      readonly memoryId: string;
      readonly scope: string;
      readonly text: string;
      readonly score: number;
      readonly polarityCue: boolean;
    }[]
  > {
    const { scope: fScope, text } = this.ownedFact(principal, factId);
    const factText = (text ?? "").trim();
    if (!factText) return [];
    const polarityRe =
      /\b(?:always|never|must(?:\s+not)?|do\s+not|don't|forbid|ban|sempre|nunca|jamais|proibido|nao|não)\b/i;
    const factPolarity = polarityRe.test(factText);
    const hits = await this.relembra.find(principal, {
      query: factText,
      scope: fScope,
      limit: 5,
    });
    return hits.map((h) => ({
      memoryId: h.memory.id,
      scope: h.memory.scope,
      text: h.memory.revision.text,
      score: h.score,
      polarityCue: factPolarity || polarityRe.test(h.memory.revision.text),
    }));
  }

  async approveFactToRelembra(
    principal: StudioPrincipal,
    input: {
      readonly factId: string;
      readonly editedText?: string | undefined;
      readonly supersedesMemoryId?: string | undefined;
    },
  ): Promise<{
    readonly memoryId: string;
    readonly bridgeId: string;
    readonly scope: string;
    readonly supersededMemoryId?: string | undefined;
  }> {
    const { scope: fScope, text, itemId, spanId } = this.ownedFact(principal, input.factId);
    const textToPromote = (input.editedText ?? text ?? "").trim();
    if (!itemId) throw new RangeError("fact must cite an immutable source item");
    const supersedesMemoryId = input.supersedesMemoryId?.trim() || undefined;

    const sourceAliveQuery = `SELECT i.id, i.artifact_id FROM item i
       LEFT JOIN artifact a ON a.id = i.artifact_id
       WHERE i.id = ? AND i.deleted_at IS NULL AND (a.id IS NULL OR a.deleted_at IS NULL)`;

    const hasActivePurgeForArtifact = (artifactId: string | null): boolean => {
      if (!artifactId) return false;
      const rows = this.db
        .prepare(
          "SELECT proof_json FROM deletion_ledger WHERE scope = ? AND reason = 'owner_purge' AND status = 'running'",
        )
        .all(fScope) as { proof_json: string | null }[];
      for (const r of rows) {
        if (!r.proof_json) continue;
        try {
          const meta = JSON.parse(r.proof_json) as { artifactId?: string };
          if (meta.artifactId === artifactId) return true;
        } catch {
          // ignore malformed ledger proof
        }
      }
      return false;
    };

    const promLedgerId = `prom_${randomUUID()}`;
    // A recovered attempt may have left an irrevocably redacted Layer 3 operation.
    const opId = promLedgerId;
    const startAt = this.clock.now();
    const { artifactId } = this.runImmediate(() => {
      this.requireOpenReview(input.factId, fScope);
      if (supersedesMemoryId !== undefined) {
        if (!principal.writable.includes(fScope)) {
          throw new ScopeDeniedError("write");
        }
        const pred = this.db
          .prepare("SELECT status, pinned FROM memories WHERE id = ? AND scope = ?")
          .get(supersedesMemoryId, fScope) as { status: string; pinned: number } | undefined;
        if (pred?.status !== "live") {
          throw new MemoryNotFoundError();
        }
        if (pred.pinned === 1 && !principal.pinnable.includes(fScope)) {
          throw new ScopeDeniedError("pin");
        }
        const conflictRow = this.db
          .prepare(
            `SELECT 1 FROM deletion_ledger
             WHERE scope = ? AND reason = 'pending_fact_promotion' AND status = 'running'
               AND json_valid(proof_json) AND json_extract(proof_json, '$.supersedesMemoryId') = ?`,
          )
          .get(fScope, supersedesMemoryId);
        if (conflictRow) {
          throw new FactReviewConflict(true);
        }
      }
      const srcRow = this.db.prepare(sourceAliveQuery).get(itemId) as
        | { id: string; artifact_id: string | null }
        | undefined;
      if (!srcRow || hasActivePurgeForArtifact(srcRow.artifact_id)) {
        throw new MemoryNotFoundError();
      }
      this.db
        .prepare(
          "INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json) VALUES (?, ?, ?, 'pending_fact_promotion', 'running', ?)",
        )
        .run(
          promLedgerId,
          fScope,
          startAt,
          JSON.stringify({
            factId: input.factId,
            itemId,
            artifactId: srcRow.artifact_id,
            opId,
            principalId: principal.id,
            ...(supersedesMemoryId === undefined ? {} : { supersedesMemoryId }),
          }),
        );
      return { artifactId: srcRow.artifact_id };
    });

    inProcessPromotions.add(promLedgerId);
    try {
      const prov = {
        ...principal.provenance,
        trust: "owner" as const,
        source: `studio:${itemId}${spanId ? `:${spanId}` : ""}`,
      };
      const layer3Write =
        supersedesMemoryId !== undefined
          ? this.relembra.supersede(principal, {
              memoryId: supersedesMemoryId,
              text: textToPromote,
              opId,
              provenance: prov,
            })
          : this.relembra.note(principal, {
              scope: fScope,
              text: textToPromote,
              opId,
              provenance: prov,
            });
      const noted = await layer3Write.catch((err) => {
        // An acknowledgement can fail after commit. Keep that reservation until
        // recovery redacts the orphan, even if checking the operation itself fails.
        this.db
          .prepare(
            `UPDATE deletion_ledger SET status = 'failed', completed_at = ?
             WHERE id = ? AND NOT EXISTS (
               SELECT 1 FROM ops WHERE principal_id = ? AND op_id = ? AND memory_id IS NOT NULL
             )`,
          )
          .run(this.clock.now(), promLedgerId, principal.id, opId);
        throw err;
      });

      const bridgeId = `brg_${randomUUID()}`;
      const now = this.clock.now();
      const orphanTargetId = `dt_${randomUUID()}`;
      let sourceStillAlive = true;
      this.runImmediate(() => {
        const aliveRow = this.db.prepare(sourceAliveQuery).get(itemId) as
          | { id: string; artifact_id: string | null }
          | undefined;
        if (!aliveRow || hasActivePurgeForArtifact(aliveRow.artifact_id ?? artifactId)) {
          sourceStillAlive = false;
          this.db
            .prepare("UPDATE deletion_ledger SET status = 'pending', proof_json = ? WHERE id = ?")
            .run(
              JSON.stringify({
                factId: input.factId,
                itemId,
                artifactId: artifactId ?? null,
                opId,
                principalId: principal.id,
                orphanMemoryId: noted.id,
                ...(supersedesMemoryId === undefined ? {} : { supersedesMemoryId }),
              }),
              promLedgerId,
            );
          this.db
            .prepare(
              `INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at)
               VALUES (?, ?, 'relembra_memory', ?, 'pending', 'relembra_redact', 'source_purged_during_promotion', ?)`,
            )
            .run(orphanTargetId, promLedgerId, noted.id, now);
          return;
        }
        this.db.prepare("UPDATE fact SET status = 'accepted' WHERE id = ?").run(input.factId);
        this.db
          .prepare(
            `INSERT INTO memory_citation_bridge(
               id, relembra_memory_id, relembra_scope, relembra_revision, fact_id, item_id, span_id, promoted_by, promoted_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            bridgeId,
            noted.id,
            fScope,
            noted.revision.number,
            input.factId,
            itemId,
            spanId,
            principal.id,
            now,
          );
        this.db
          .prepare("UPDATE deletion_ledger SET status = 'done', completed_at = ? WHERE id = ?")
          .run(now, promLedgerId);
      });
      if (!sourceStillAlive) {
        let redacted = false;
        let redactErr = "redact_failed";
        try {
          await this.relembra.redact(principal, { memoryId: noted.id });
          redacted = true;
        } catch (err) {
          redactErr = err instanceof Error ? err.message.slice(0, 200) : "redact_failed";
        }
        const finishAt = this.clock.now();
        this.db
          .prepare("UPDATE deletion_target SET state = ?, detail = ?, updated_at = ? WHERE id = ?")
          .run(
            redacted ? "purged" : "failed",
            redacted ? "rolled_back_on_purge" : redactErr,
            finishAt,
            orphanTargetId,
          );
        this.db
          .prepare("UPDATE deletion_ledger SET status = ?, completed_at = ? WHERE id = ?")
          .run(redacted ? "done" : "failed", redacted ? finishAt : null, promLedgerId);
        throw new MemoryNotFoundError();
      }

      return {
        memoryId: noted.id,
        bridgeId,
        scope: fScope,
        ...(supersedesMemoryId === undefined ? {} : { supersededMemoryId: supersedesMemoryId }),
      };
    } finally {
      inProcessPromotions.delete(promLedgerId);
    }
  }

  rejectFactCandidate(principal: StudioPrincipal, factId: string): void {
    const { scope } = this.ownedFact(principal, factId);
    this.runImmediate(() => {
      this.requireOpenReview(factId, scope);
      this.db.prepare("UPDATE fact SET status = 'rejected' WHERE id = ?").run(factId);
    });
  }

  private hashPurgeNonce(nonce: string, principalId: string, artifactId: string): string {
    return createHash("sha256")
      .update(`${nonce.trim().toUpperCase()}::${principalId}::${artifactId}`, "utf8")
      .digest("hex");
  }

  planPurge(principal: StudioPrincipal, artifactId: string): PurgePlan {
    if (
      principal.actorKind !== "human" ||
      principal.trustCeiling !== "owner" ||
      principal.owned.length === 0
    ) {
      throw new ScopeDeniedError("own");
    }
    const art = this.readArtifactById(artifactId);
    if (!art || !principal.owned.includes(art.scope)) {
      throw new MemoryNotFoundError();
    }

    const items = (
      this.db.prepare("SELECT id FROM item WHERE artifact_id = ?").all(artifactId) as {
        id: string;
      }[]
    ).map((r) => r.id);
    const spans =
      items.length === 0
        ? 0
        : (
            this.db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM span WHERE item_id IN (${items.map(() => "?").join(", ")})`,
              )
              .get(...items) as { cnt: number }
          ).cnt;
    const attachments =
      items.length === 0
        ? 0
        : (
            this.db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM attachment WHERE item_id IN (${items.map(() => "?").join(", ")})`,
              )
              .get(...items) as { cnt: number }
          ).cnt;
    const envIds = new Set<string>();
    if (art.snapshotEnvelopeId) envIds.add(art.snapshotEnvelopeId);
    if (items.length > 0) {
      const itemEnvs = this.db
        .prepare(
          `SELECT envelope_id FROM item WHERE id IN (${items.map(() => "?").join(", ")}) AND envelope_id IS NOT NULL`,
        )
        .all(...items) as { envelope_id: string }[];
      for (const e of itemEnvs) envIds.add(e.envelope_id);
      const attEnvs = this.db
        .prepare(
          `SELECT envelope_id FROM attachment WHERE item_id IN (${items.map(() => "?").join(", ")}) AND envelope_id IS NOT NULL`,
        )
        .all(...items) as { envelope_id: string }[];
      for (const e of attEnvs) envIds.add(e.envelope_id);
    }

    const affectedDossiers =
      items.length === 0
        ? []
        : (
            this.db
              .prepare(
                `SELECT DISTINCT d.slug FROM dossier d
                 JOIN dossier_claim dc ON dc.dossier_id = d.id
                 JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
                 WHERE dcs.item_id IN (${items.map(() => "?").join(", ")})`,
              )
              .all(...items) as { slug: string }[]
          ).map((r) => r.slug);

    const affectedMatrices = (
      this.db
        .prepare(
          `SELECT DISTINCT cm.slug FROM comparison_matrix cm
           JOIN comparison_cell cc ON cc.matrix_id = cm.id
           WHERE cc.artifact_id = ?`,
        )
        .all(artifactId) as { slug: string }[]
    ).map((r) => r.slug);

    // CSPRNG unpredictable single-use confirmation token (5-minute TTL, persisted in deletion_ledger plan).
    const now = this.clock.now();
    const confirmToken = randomBytes(8).toString("hex").toUpperCase();
    const nonceHash = this.hashPurgeNonce(confirmToken, principal.id, artifactId);
    this.db
      .prepare(
        `INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json)
         VALUES (?, ?, ?, 'owner_purge_plan', 'pending', ?)`,
      )
      .run(
        `plan_${randomUUID()}`,
        art.scope,
        now,
        JSON.stringify({
          nonceHash,
          principalId: principal.id,
          artifactId,
          expiresAt: now + 300_000,
        }),
      );

    return {
      artifactId,
      scope: art.scope,
      canonicalKey: art.canonicalKey,
      confirmToken,
      itemsCount: items.length,
      spansCount: spans,
      attachmentsCount: attachments,
      envelopesCount: envIds.size,
      affectedDossiers,
      affectedMatrices,
    };
  }

  private lookupCommittedOpMemoryId(principalId: string, opId: string): string | null {
    if (!principalId || !opId) return null;
    try {
      const row = this.db
        .prepare("SELECT memory_id FROM ops WHERE principal_id = ? AND op_id = ? LIMIT 1")
        .get(principalId, opId) as { memory_id: string | null } | undefined;
      return row?.memory_id ?? null;
    } catch {
      return null;
    }
  }

  private isMemoryAlreadyRedacted(memoryId: string): boolean {
    try {
      const row = this.db.prepare("SELECT status FROM memories WHERE id = ?").get(memoryId) as
        | { status: string }
        | undefined;
      return !row || row.status === "redacted";
    } catch {
      return false;
    }
  }

  private collectArtifactPurgeDeps(artifactId: string): {
    readonly envelopeIds: string[];
    readonly itemIds: string[];
    readonly bridgedMemoryIds: string[];
    readonly bridgedOpRefs: { readonly principalId: string; readonly opId: string }[];
    readonly affectedDossierIds: string[];
    readonly affectedMatrixIds: string[];
  } {
    const artRow = this.db
      .prepare("SELECT snapshot_envelope_id FROM artifact WHERE id = ?")
      .get(artifactId) as { snapshot_envelope_id: string | null } | undefined;
    const envelopeIds: string[] = [];
    if (artRow?.snapshot_envelope_id) envelopeIds.push(artRow.snapshot_envelope_id);

    const itemRows = this.db
      .prepare("SELECT id, envelope_id FROM item WHERE artifact_id = ?")
      .all(artifactId) as { id: string; envelope_id: string | null }[];
    const itemIds = itemRows.map((r) => {
      if (r.envelope_id) envelopeIds.push(r.envelope_id);
      return r.id;
    });

    let bridgedMemoryIds: string[] = [];
    const bridgedOpRefs: { readonly principalId: string; readonly opId: string }[] = [];
    let affectedDossierIds: string[] = [];
    if (itemIds.length > 0) {
      const ph = itemIds.map(() => "?").join(", ");
      const attRows = this.db
        .prepare(
          `SELECT envelope_id FROM attachment WHERE item_id IN (${ph}) AND envelope_id IS NOT NULL`,
        )
        .all(...itemIds) as { envelope_id: string }[];
      for (const a of attRows) envelopeIds.push(a.envelope_id);

      const bridgeRows = this.db
        .prepare(
          `SELECT DISTINCT b.relembra_memory_id, b.promoted_by, o.op_id
           FROM memory_citation_bridge b
           LEFT JOIN ops o ON o.memory_id = b.relembra_memory_id AND o.principal_id = b.promoted_by
           WHERE b.item_id IN (${ph}) AND b.redacted_at IS NULL`,
        )
        .all(...itemIds) as {
        relembra_memory_id: string;
        op_id: string | null;
        promoted_by: string;
      }[];
      bridgedMemoryIds = [...new Set(bridgeRows.map((r) => r.relembra_memory_id))];
      for (const b of bridgeRows) {
        if (b.promoted_by && b.op_id) {
          bridgedOpRefs.push({ principalId: b.promoted_by, opId: b.op_id });
        }
      }

      const dRows = this.db
        .prepare(
          `SELECT DISTINCT d.id FROM dossier d
           JOIN dossier_claim dc ON dc.dossier_id = d.id
           JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
           WHERE dcs.item_id IN (${ph})`,
        )
        .all(...itemIds) as { id: string }[];
      affectedDossierIds = dRows.map((r) => r.id);
    }

    const matrixRows = this.db
      .prepare(
        `SELECT DISTINCT cm.id FROM comparison_matrix cm
         JOIN comparison_cell cc ON cc.matrix_id = cm.id
         WHERE cc.artifact_id = ?`,
      )
      .all(artifactId) as { id: string }[];
    const affectedMatrixIds = matrixRows.map((r) => r.id);

    return {
      envelopeIds: [...new Set(envelopeIds)],
      itemIds,
      bridgedMemoryIds,
      bridgedOpRefs,
      affectedDossierIds,
      affectedMatrixIds,
    };
  }

  private collectPendingPromotionsForArtifact(
    scope: string,
    artifactId: string,
    itemIds: readonly string[],
  ): {
    readonly orphanEntries: {
      readonly ledgerId: string;
      readonly memoryId: string;
      readonly opRef?: { readonly principalId: string; readonly opId: string } | undefined;
    }[];
    readonly runningLedgerIds: string[];
  } {
    const itemSet = new Set(itemIds);
    const rows = this.db
      .prepare(
        `SELECT id, status, proof_json FROM deletion_ledger
         WHERE scope = ? AND reason = 'pending_fact_promotion' AND status IN ('running', 'pending', 'failed')`,
      )
      .all(scope) as { id: string; status: string; proof_json: string | null }[];
    const orphanEntries: {
      readonly ledgerId: string;
      readonly memoryId: string;
      readonly opRef?: { readonly principalId: string; readonly opId: string } | undefined;
    }[] = [];
    const runningLedgerIds: string[] = [];
    for (const row of rows) {
      if (!row.proof_json) continue;
      try {
        const meta = JSON.parse(row.proof_json) as {
          artifactId?: string | null;
          itemId?: string;
          factId?: string;
          opId?: string;
          principalId?: string;
          orphanMemoryId?: string;
        };
        const matchesArtifact =
          meta.artifactId === artifactId || (meta.itemId !== undefined && itemSet.has(meta.itemId));
        if (!matchesArtifact) continue;
        const opId = meta.opId ?? (meta.factId ? `promote_${meta.factId}` : undefined);
        const opRef =
          meta.principalId && opId ? { principalId: meta.principalId, opId } : undefined;
        const recoveredMemoryId =
          meta.orphanMemoryId ??
          (opRef && !inProcessPromotions.has(row.id)
            ? (this.lookupCommittedOpMemoryId(opRef.principalId, opRef.opId) ?? undefined)
            : undefined);
        if (recoveredMemoryId) {
          orphanEntries.push({
            ledgerId: row.id,
            memoryId: recoveredMemoryId,
            ...(opRef ? { opRef } : {}),
          });
        } else if (row.status === "running") {
          runningLedgerIds.push(row.id);
        }
      } catch {
        // ignore invalid proof JSON
      }
    }
    return { orphanEntries, runningLedgerIds };
  }

  async reconcilePendingPromotions(principal: StudioPrincipal): Promise<{
    readonly attempted: number;
    readonly redacted: number;
    readonly failed: number;
  }> {
    if (principal.actorKind !== "human" || principal.owned.length === 0) {
      throw new ScopeDeniedError("own");
    }
    const scopes = principal.owned;
    const ph = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, scope, status, proof_json FROM deletion_ledger
         WHERE scope IN (${ph}) AND reason = 'pending_fact_promotion' AND status IN ('running', 'pending', 'failed')`,
      )
      .all(...scopes) as { id: string; scope: string; status: string; proof_json: string | null }[];

    let attempted = 0;
    let redacted = 0;
    let failed = 0;
    for (const r of rows) {
      if (!r.proof_json) continue;
      if (r.status === "running" && inProcessPromotions.has(r.id)) {
        continue;
      }
      let meta: {
        factId?: string;
        itemId?: string;
        artifactId?: string | null;
        opId?: string;
        principalId?: string;
        orphanMemoryId?: string;
        supersedesMemoryId?: string;
      };
      try {
        meta = JSON.parse(r.proof_json) as typeof meta;
      } catch {
        continue;
      }
      const opId = meta.opId ?? (meta.factId ? `promote_${meta.factId}` : undefined);
      const memoryId =
        meta.orphanMemoryId ??
        (opId
          ? (this.lookupCommittedOpMemoryId(meta.principalId ?? principal.id, opId) ?? undefined)
          : undefined);

      const now = this.clock.now();
      if (!memoryId) {
        if (r.status === "running" || r.status === "failed") {
          const srcAlive = meta.itemId
            ? Boolean(
                this.db
                  .prepare(
                    "SELECT 1 FROM item i LEFT JOIN artifact a ON a.id = i.artifact_id WHERE i.id = ? AND i.deleted_at IS NULL AND (a.id IS NULL OR a.deleted_at IS NULL)",
                  )
                  .get(meta.itemId),
              )
            : false;
          if (!srcAlive || r.status === "running") {
            this.db
              .prepare(
                "UPDATE deletion_ledger SET status = 'done', completed_at = ?, proof_json = ? WHERE id = ?",
              )
              .run(now, JSON.stringify({ ...meta, neverCommitted: true }), r.id);
          }
        }
        continue;
      }

      // Skip already-completed healthy promotions where fact was accepted & bridged unless source is deleted
      const srcRow = meta.itemId
        ? (this.db
            .prepare(
              "SELECT i.id, i.artifact_id FROM item i LEFT JOIN artifact a ON a.id = i.artifact_id WHERE i.id = ? AND i.deleted_at IS NULL AND (a.id IS NULL OR a.deleted_at IS NULL)",
            )
            .get(meta.itemId) as { id: string; artifact_id: string | null } | undefined)
        : undefined;
      const hasActivePurge = (artifactId: string | null): boolean => {
        if (!artifactId) return false;
        const purgeRows = this.db
          .prepare(
            "SELECT proof_json FROM deletion_ledger WHERE scope = ? AND reason = 'owner_purge' AND status = 'running'",
          )
          .all(r.scope) as { proof_json: string | null }[];
        for (const pr of purgeRows) {
          if (!pr.proof_json) continue;
          try {
            const pm = JSON.parse(pr.proof_json) as { artifactId?: string };
            if (pm.artifactId === artifactId) return true;
          } catch {
            // ignore malformed ledger proof
          }
        }
        return false;
      };
      const srcGone = !srcRow || hasActivePurge(srcRow.artifact_id ?? meta.artifactId ?? null);
      const factRow = meta.factId
        ? (this.db
            .prepare(
              "SELECT status, scope, source_item_id AS itemId, source_span_id AS spanId FROM fact WHERE id = ?",
            )
            .get(meta.factId) as
            | { status: string; scope: string; itemId: string | null; spanId: string | null }
            | undefined)
        : undefined;
      const unbridgedInterrupted = factRow?.status !== "accepted";
      if (!srcGone && !unbridgedInterrupted && r.status !== "pending") {
        if (r.status === "running") {
          this.db
            .prepare(
              "UPDATE deletion_ledger SET status = 'done', completed_at = ?, proof_json = ? WHERE id = ? AND status = 'running'",
            )
            .run(now, JSON.stringify({ ...meta, completedInRecovery: true, memoryId }), r.id);
        }
        continue;
      }

      attempted += 1;
      try {
        if (
          r.status !== "pending" &&
          meta.supersedesMemoryId !== undefined &&
          !srcGone &&
          !this.isMemoryAlreadyRedacted(memoryId) &&
          factRow?.status === "proposed" &&
          meta.factId !== undefined &&
          meta.itemId !== undefined
        ) {
          let outcome: "completed" | "already_completed" | "orphan" = "orphan";
          this.runImmediate(() => {
            const ledgerRow = this.db
              .prepare("SELECT status FROM deletion_ledger WHERE id = ?")
              .get(r.id) as { status: string } | undefined;
            if (!ledgerRow || ledgerRow.status === "done") {
              outcome = "already_completed";
              return;
            }
            if (ledgerRow.status === "pending") {
              outcome = "orphan";
              return;
            }
            const aliveRow = this.db
              .prepare(
                "SELECT i.id, i.artifact_id FROM item i LEFT JOIN artifact a ON a.id = i.artifact_id WHERE i.id = ? AND i.deleted_at IS NULL AND (a.id IS NULL OR a.deleted_at IS NULL)",
              )
              .get(meta.itemId as string) as { id: string; artifact_id: string | null } | undefined;
            if (!aliveRow || hasActivePurge(aliveRow.artifact_id ?? meta.artifactId ?? null)) {
              outcome = "orphan";
              return;
            }
            const freshFact = this.db
              .prepare(
                "SELECT status, scope, source_item_id AS itemId, source_span_id AS spanId FROM fact WHERE id = ?",
              )
              .get(meta.factId as string) as
              | { status: string; scope: string; itemId: string | null; spanId: string | null }
              | undefined;
            const existingBridge = this.db
              .prepare("SELECT 1 FROM memory_citation_bridge WHERE fact_id = ?")
              .get(meta.factId as string);
            if (existingBridge || freshFact?.status === "accepted") {
              this.db
                .prepare(
                  "UPDATE deletion_ledger SET status = 'done', completed_at = ?, proof_json = ? WHERE id = ? AND status != 'done'",
                )
                .run(now, JSON.stringify({ ...meta, completedInRecovery: true, memoryId }), r.id);
              outcome = "already_completed";
              return;
            }
            if (freshFact?.status !== "proposed") {
              outcome = "orphan";
              return;
            }
            const memRow = this.db
              .prepare("SELECT revision_number, scope, status FROM memories WHERE id = ?")
              .get(memoryId) as
              | { revision_number: number; scope: string; status: string }
              | undefined;
            if (memRow?.status !== "live") {
              outcome = "orphan";
              return;
            }
            this.db
              .prepare("UPDATE fact SET status = 'accepted' WHERE id = ?")
              .run(meta.factId as string);
            this.db
              .prepare(
                `INSERT INTO memory_citation_bridge(
                   id, relembra_memory_id, relembra_scope, relembra_revision, fact_id, item_id, span_id, promoted_by, promoted_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                `brg_${randomUUID()}`,
                memoryId,
                memRow.scope,
                memRow.revision_number,
                meta.factId as string,
                freshFact.itemId ?? (meta.itemId as string),
                freshFact.spanId,
                meta.principalId ?? principal.id,
                now,
              );
            this.db
              .prepare(
                "UPDATE deletion_ledger SET status = 'done', completed_at = ?, proof_json = ? WHERE id = ?",
              )
              .run(now, JSON.stringify({ ...meta, completedInRecovery: true, memoryId }), r.id);
            outcome = "completed";
          });
          if (outcome !== "orphan") {
            continue;
          }
        }
        if (!this.isMemoryAlreadyRedacted(memoryId)) {
          await this.relembra.redact(principal, { memoryId });
        }
        redacted += 1;
        this.db
          .prepare(
            "UPDATE deletion_ledger SET status = 'done', completed_at = ?, proof_json = ? WHERE id = ?",
          )
          .run(now, JSON.stringify({ ...meta, orphanMemoryId: memoryId }), r.id);
        const upd = this.db
          .prepare(
            "UPDATE deletion_target SET state = 'purged', detail = 'reconciled', updated_at = ? WHERE ledger_id = ? AND target_kind = 'relembra_memory'",
          )
          .run(now, r.id);
        if (upd.changes === 0) {
          this.db
            .prepare(
              `INSERT OR IGNORE INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at)
               VALUES (?, ?, 'relembra_memory', ?, 'purged', 'relembra_redact', 'reconciled', ?)`,
            )
            .run(`dt_${randomUUID()}`, r.id, memoryId, now);
        }
      } catch {
        failed += 1;
      }
    }
    return { attempted, redacted, failed };
  }

  async executePurge(
    principal: StudioPrincipal,
    artifactId: string,
    confirmToken: string,
  ): Promise<PurgeReceipt> {
    if (
      principal.actorKind !== "human" ||
      principal.trustCeiling !== "owner" ||
      principal.owned.length === 0
    ) {
      throw new ScopeDeniedError("own");
    }
    const art = this.readArtifactById(artifactId);
    if (!art || !principal.owned.includes(art.scope)) {
      throw new MemoryNotFoundError();
    }

    const now = this.clock.now();
    const candidateHash = Buffer.from(
      this.hashPurgeNonce(confirmToken, principal.id, artifactId),
      "hex",
    );
    const ledgerId = `del_${randomUUID()}`;

    // Phase 1 (holding SQLite IMMEDIATE lock): consume confirm plan once, soft-hide artifact/items so
    // concurrent writes cannot re-attach revisions or promote facts, and take initial dependency snapshot.
    const initialDeps = this.runImmediate(() => {
      const pendingPlans = this.db
        .prepare(
          "SELECT id, proof_json FROM deletion_ledger WHERE scope = ? AND status = 'pending' AND reason = 'owner_purge_plan' ORDER BY requested_at DESC LIMIT 50",
        )
        .all(art.scope) as { id: string; proof_json: string | null }[];

      let matchedPlanId: string | undefined;
      for (const p of pendingPlans) {
        const meta = parseProofJson<{
          nonceHash?: string;
          principalId?: string;
          artifactId?: string;
          expiresAt?: number;
        }>(p.proof_json, {});
        if (
          meta.principalId === principal.id &&
          meta.artifactId === artifactId &&
          typeof meta.expiresAt === "number" &&
          meta.expiresAt > now &&
          typeof meta.nonceHash === "string"
        ) {
          const expectedBuf = Buffer.from(meta.nonceHash, "hex");
          if (
            expectedBuf.length === candidateHash.length &&
            timingSafeEqual(expectedBuf, candidateHash)
          ) {
            matchedPlanId = p.id;
            break;
          }
        }
      }
      if (!matchedPlanId) {
        throw new ScopeDeniedError("own");
      }

      const claimed = this.db
        .prepare(
          "UPDATE deletion_ledger SET status = 'running' WHERE id = ? AND status = 'pending'",
        )
        .run(matchedPlanId);
      if (claimed.changes !== 1) {
        throw new ScopeDeniedError("own");
      }

      const deps = this.collectArtifactPurgeDeps(artifactId);
      const pendingProms = this.collectPendingPromotionsForArtifact(
        art.scope,
        artifactId,
        deps.itemIds,
      );

      // Step 1: hidden (soft delete) prevents new revisions/fact promotions onto this artifactId.
      this.db
        .prepare("UPDATE artifact SET deleted_at = COALESCE(deleted_at, ?) WHERE id = ?")
        .run(now, artifactId);
      this.db
        .prepare("UPDATE item SET deleted_at = COALESCE(deleted_at, ?) WHERE artifact_id = ?")
        .run(now, artifactId);

      const initialMemoryIds = [
        ...new Set([
          ...deps.bridgedMemoryIds,
          ...pendingProms.orphanEntries.map((o) => o.memoryId),
        ]),
      ];

      this.db
        .prepare(
          "INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json) VALUES (?, ?, ?, 'owner_purge', 'running', ?)",
        )
        .run(
          ledgerId,
          art.scope,
          now,
          JSON.stringify({
            artifactId,
            canonicalKey: art.canonicalKey,
            envelopeIds: deps.envelopeIds,
            memoryIds: initialMemoryIds,
            opRefs: deps.bridgedOpRefs,
          }),
        );
      this.db
        .prepare(
          "INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'artifact', ?, 'hidden', 'search', ?)",
        )
        .run(`dt_${randomUUID()}`, ledgerId, artifactId, now);

      return { matchedPlanId, deps, pendingProms };
    });

    this.inProcessPurges.add(ledgerId);
    try {
      // Phase 2: redact bridged Layer 3 memories outside the DB write lock, then re-verify under
      // runImmediate until no newly bridged memories or orphan promotions remain before hard delete.
      const memResults = new Map<string, boolean>();
      const promLedgerByMemory = new Map<string, string[]>();
      const recordOrphanProm = (ledger: string, memoryId: string) => {
        const list = promLedgerByMemory.get(memoryId) ?? [];
        if (!list.includes(ledger)) list.push(ledger);
        promLedgerByMemory.set(memoryId, list);
      };
      const opRefsByKey = new Map<
        string,
        { readonly principalId: string; readonly opId: string }
      >();
      const addOpRef = (
        ref: { readonly principalId: string; readonly opId: string } | undefined,
      ) => {
        if (!ref) return;
        opRefsByKey.set(`${ref.principalId}::${ref.opId}`, ref);
      };
      for (const r of initialDeps.deps.bridgedOpRefs) addOpRef(r);
      for (const o of initialDeps.pendingProms.orphanEntries) {
        recordOrphanProm(o.ledgerId, o.memoryId);
        addOpRef(o.opRef);
      }
      let pendingMems = [
        ...new Set([
          ...initialDeps.deps.bridgedMemoryIds,
          ...initialDeps.pendingProms.orphanEntries.map((o) => o.memoryId),
        ]),
      ];
      let uniqueEnvs: string[] = [];
      let inFlightPromIds: string[] = [];

      for (let pass = 0; pass < 4; pass++) {
        for (const memId of pendingMems) {
          if (memResults.has(memId)) continue;
          try {
            if (!this.isMemoryAlreadyRedacted(memId)) {
              await this.relembra.redact(principal, { memoryId: memId });
            }
            memResults.set(memId, true);
          } catch {
            memResults.set(memId, false);
          }
        }

        const commitAttempt = this.runImmediate(() => {
          const finalDeps = this.collectArtifactPurgeDeps(artifactId);
          const finalProms = this.collectPendingPromotionsForArtifact(
            art.scope,
            artifactId,
            finalDeps.itemIds,
          );
          for (const r of finalDeps.bridgedOpRefs) addOpRef(r);
          for (const o of finalProms.orphanEntries) {
            recordOrphanProm(o.ledgerId, o.memoryId);
            addOpRef(o.opRef);
          }
          const allTrackedMems = [
            ...new Set([
              ...finalDeps.bridgedMemoryIds,
              ...finalProms.orphanEntries.map((o) => o.memoryId),
            ]),
          ];
          const newlyDiscovered = allTrackedMems.filter((id) => !memResults.has(id));
          if (newlyDiscovered.length > 0 && pass < 3) {
            return {
              committed: false as const,
              newlyDiscovered,
              uniqueEnvs: [] as string[],
              inFlight: [] as string[],
            };
          }
          for (const unredactedId of newlyDiscovered) {
            memResults.set(unredactedId, false);
          }

          // Mark one-use purge plan complete
          this.db
            .prepare("UPDATE deletion_ledger SET status = 'done', completed_at = ? WHERE id = ?")
            .run(now, initialDeps.matchedPlanId);

          // Update any reconciled orphan promotion ledgers covered in this pass
          for (const [memoryId, ok] of memResults.entries()) {
            const linkedProms = promLedgerByMemory.get(memoryId) ?? [];
            for (const pId of linkedProms) {
              if (ok) {
                this.db
                  .prepare(
                    "UPDATE deletion_ledger SET status = 'done', completed_at = ? WHERE id = ?",
                  )
                  .run(now, pId);
                this.db
                  .prepare(
                    "UPDATE deletion_target SET state = 'purged', detail = 'purged_by_owner_purge', updated_at = ? WHERE ledger_id = ? AND target_kind = 'relembra_memory'",
                  )
                  .run(now, pId);
              }
            }
          }

          // Scrub readable body text on derived dossiers/matrices before artifact cascade deletes links
          for (const did of finalDeps.affectedDossierIds) {
            this.db
              .prepare(
                "UPDATE dossier SET status = 'stale', stale_reason = 'source_purged', body_markdown = '[Conteúdo removido após purga verificável do artefato-fonte]', updated_at = ? WHERE id = ?",
              )
              .run(now, did);
            this.db
              .prepare(
                "INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'dossier', ?, 'purged', 'rebuild', ?)",
              )
              .run(`dt_${randomUUID()}`, ledgerId, did, now);
          }

          for (const mid of finalDeps.affectedMatrixIds) {
            this.db
              .prepare(
                "UPDATE comparison_cell SET value_text = '[purged]', verdict_status = CASE WHEN verdict_status = 'missing' THEN 'missing' ELSE 'stale' END, updated_at = ? WHERE matrix_id = ? AND artifact_id = ?",
              )
              .run(now, mid, artifactId);
          }

          for (const [memoryId, ok] of memResults.entries()) {
            this.db
              .prepare(
                `INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at)
                 VALUES (?, ?, 'relembra_memory', ?, ?, 'relembra_redact', ?)
                 ON CONFLICT(ledger_id, target_kind, target_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
              )
              .run(`dt_${randomUUID()}`, ledgerId, memoryId, ok ? "purged" : "failed", now);
          }

          for (const runningId of finalProms.runningLedgerIds) {
            this.db
              .prepare(
                `INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at)
                 VALUES (?, ?, 'relembra_memory', ?, 'failed', 'relembra_redact', 'concurrent_promotion_in_flight', ?)
                 ON CONFLICT(ledger_id, target_kind, target_id) DO UPDATE SET state = 'failed', updated_at = excluded.updated_at`,
              )
              .run(`dt_${randomUUID()}`, ledgerId, runningId, now);
          }

          // Step 2: unindexed (hard delete cascades items/spans/FTS5/trigram & records derived_purge_trail)
          this.db.prepare("DELETE FROM artifact WHERE id = ?").run(artifactId);
          this.db
            .prepare(
              "INSERT OR REPLACE INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'artifact', ?, 'unindexed', 'scan', ?)",
            )
            .run(`dt_${randomUUID()}`, ledgerId, artifactId, now);

          this.db.prepare("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1").run();
          return {
            committed: true as const,
            newlyDiscovered: [] as string[],
            uniqueEnvs: finalDeps.envelopeIds,
            inFlight: finalProms.runningLedgerIds,
          };
        });

        if (commitAttempt.committed) {
          uniqueEnvs = commitAttempt.uniqueEnvs;
          inFlightPromIds = commitAttempt.inFlight;
          break;
        }
        pendingMems = commitAttempt.newlyDiscovered;
      }

      // Step 3: shred vault files ONLY AFTER SQLite commit succeeds (HIGH 7 guarantee)!
      let envFailed = 0;
      for (const envId of uniqueEnvs) {
        let ok = false;
        try {
          shredEnvelope(this.studioDb.vaultDir, envId);
          ok = true;
        } catch {
          envFailed += 1;
        }
        this.db.prepare("UPDATE vault_envelope SET shredded_at = ? WHERE id = ?").run(now, envId);
        this.db
          .prepare(
            "INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'envelope', ?, ?, 'key_zeroized', ?)",
          )
          .run(`dt_${randomUUID()}`, ledgerId, envId, ok ? "envelope_shredded" : "failed", now);
      }

      const memFailed =
        [...memResults.values()].filter((ok) => !ok).length + inFlightPromIds.length;

      // Step 4: VACUUM and checkpoint, record "partial", then let a second clean checkpoint complete it.
      this.db.exec("VACUUM");
      const walCheck1 = this.studioDb.walCheckpointTruncate();
      const integrity = this.studioDb.checkIntegrity();

      const walPurged =
        envFailed === 0 &&
        memFailed === 0 &&
        walCheck1[0] === 0 &&
        walCheck1[1] === 0 &&
        walCheck1[2] === 0 &&
        integrity.dbOk &&
        integrity.ftsOk;

      const purgeProofMeta = {
        artifactId,
        canonicalKey: art.canonicalKey,
        envelopeIds: uniqueEnvs,
        memoryIds: [...memResults.keys()],
        inFlightPromLedgerIds: inFlightPromIds,
        opRefs: [...opRefsByKey.values()],
        walCheck1,
        integrity,
        envFailed,
        memFailed,
      };

      const finishedAt = this.clock.now();
      const auditId = this.runImmediate(() => {
        this.db
          .prepare(
            `INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at)
             VALUES (?, ?, 'wal_truncate', 'main_wal', 'failed', 'wal_checkpoint_truncate', ?, ?)`,
          )
          .run(
            `dt_${randomUUID()}`,
            ledgerId,
            JSON.stringify({ walCheck1, integrity, envFailed, memFailed }),
            finishedAt,
          );
        this.db
          .prepare(
            "UPDATE deletion_ledger SET status = 'partial', completed_at = ?, proof_json = ? WHERE id = ?",
          )
          .run(finishedAt, JSON.stringify(purgeProofMeta), ledgerId);
        return this.recordAudit({
          actor: principal.id,
          action: "shred",
          scope: art.scope,
          resultCount: 1,
          detail: `partially purged ${art.canonicalKey}`,
        });
      });

      const { wal: walFinal, clean: finalOk } = this.finishErasure(walPurged, () => {
        this.db
          .prepare(
            "UPDATE deletion_target SET state = 'wal_purged' WHERE ledger_id = ? AND target_kind = 'wal_truncate'",
          )
          .run(ledgerId);
        this.db.prepare("UPDATE deletion_ledger SET status = 'done' WHERE id = ?").run(ledgerId);
        this.db
          .prepare("UPDATE audit_read SET detail = ? WHERE id = ?")
          .run(`purged ${art.canonicalKey}`, auditId);
      });

      const targets = (
        this.db
          .prepare(
            "SELECT target_kind, target_id, state, proof_kind FROM deletion_target WHERE ledger_id = ?",
          )
          .all(ledgerId) as {
          target_kind: string;
          target_id: string;
          state: string;
          proof_kind: string | null;
        }[]
      ).map((t) => ({
        kind: t.target_kind,
        id: t.target_id,
        state: t.state,
        proofKind: t.proof_kind,
      }));

      return {
        ledgerId,
        artifactId,
        scope: art.scope,
        stateReached: finalOk ? "wal_purged" : "partial",
        walCheckpoint: walFinal,
        integrityOk: integrity.dbOk && integrity.ftsOk,
        targets,
      };
    } catch (err) {
      try {
        this.db
          .prepare(
            "UPDATE deletion_ledger SET status = 'failed', completed_at = ? WHERE id = ? AND status <> 'done'",
          )
          .run(this.clock.now(), ledgerId);
      } catch {
        // ignore secondary cleanup failure
      }
      throw err;
    } finally {
      this.inProcessPurges.delete(ledgerId);
    }
  }

  async resumePartialPurges(principal: StudioPrincipal): Promise<PartialPurgeResumeResult> {
    if (principal.actorKind !== "human" || principal.owned.length === 0) {
      throw new ScopeDeniedError("own");
    }
    await this.reconcilePendingPromotions(principal);

    const scopes = principal.owned;
    const ph = scopes.map(() => "?").join(", ");
    const partialRows = this.db
      .prepare(
        `SELECT id, scope, status, proof_json FROM deletion_ledger
         WHERE scope IN (${ph}) AND reason = 'owner_purge' AND status IN ('running', 'partial', 'failed')`,
      )
      .all(...scopes) as { id: string; scope: string; status: string; proof_json: string | null }[];

    let resumed = 0;
    let completed = 0;
    for (const row of partialRows) {
      if (row.status === "running" && this.inProcessPurges.has(row.id)) {
        continue;
      }
      resumed += 1;
      const now = this.clock.now();
      const meta = parseProofJson<{
        artifactId?: string;
        canonicalKey?: string;
        envelopeIds?: string[];
        memoryIds?: string[];
        inFlightPromLedgerIds?: string[];
        opRefs?: { readonly principalId: string; readonly opId: string }[];
      }>(row.proof_json, {});

      // Redact any memories / opRefs recorded in metadata before checking remaining targets
      let metaRedactFail = 0;
      const metaMems = new Set<string>(meta.memoryIds ?? []);
      for (const ref of meta.opRefs ?? []) {
        const opMem = this.lookupCommittedOpMemoryId(ref.principalId, ref.opId);
        if (opMem) metaMems.add(opMem);
      }
      for (const mid of metaMems) {
        if (!this.isMemoryAlreadyRedacted(mid)) {
          try {
            await this.relembra.redact(principal, { memoryId: mid });
          } catch {
            metaRedactFail += 1;
          }
        }
      }

      const failedTargets = this.db
        .prepare(
          `SELECT id, target_kind, target_id FROM deletion_target
           WHERE ledger_id = ? AND target_kind <> 'wal_truncate' AND state = 'failed'`,
        )
        .all(row.id) as { id: string; target_kind: string; target_id: string }[];

      for (const ft of failedTargets) {
        if (ft.target_kind === "relembra_memory") {
          if (ft.target_id.startsWith("prom_")) {
            const pRow = this.db
              .prepare("SELECT status, proof_json FROM deletion_ledger WHERE id = ?")
              .get(ft.target_id) as { status: string; proof_json: string | null } | undefined;
            if (!pRow || (pRow.status === "running" && inProcessPromotions.has(ft.target_id))) {
              continue;
            }
            const pMeta = parseProofJson<{
              factId?: string;
              opId?: string;
              principalId?: string;
              orphanMemoryId?: string;
              neverCommitted?: boolean;
            }>(pRow.proof_json, {});
            const opId = pMeta.opId ?? (pMeta.factId ? `promote_${pMeta.factId}` : undefined);
            const memId =
              pMeta.orphanMemoryId ??
              (opId
                ? (this.lookupCommittedOpMemoryId(pMeta.principalId ?? principal.id, opId) ??
                  undefined)
                : undefined);
            try {
              if (memId && !this.isMemoryAlreadyRedacted(memId)) {
                await this.relembra.redact(principal, { memoryId: memId });
              }
              this.db
                .prepare(
                  "UPDATE deletion_ledger SET status = 'done', completed_at = ? WHERE id = ?",
                )
                .run(now, ft.target_id);
              this.db
                .prepare(
                  "UPDATE deletion_target SET state = 'purged', detail = 'resumed_reconciled', updated_at = ? WHERE id = ?",
                )
                .run(now, ft.id);
            } catch {
              // remains failed until next resume attempt
            }
          } else {
            try {
              if (!this.isMemoryAlreadyRedacted(ft.target_id)) {
                await this.relembra.redact(principal, { memoryId: ft.target_id });
              }
              this.db
                .prepare(
                  "UPDATE deletion_target SET state = 'purged', detail = 'resumed', updated_at = ? WHERE id = ?",
                )
                .run(now, ft.id);
            } catch {
              // remains failed
            }
          }
        } else if (ft.target_kind === "envelope") {
          try {
            shredEnvelope(this.studioDb.vaultDir, ft.target_id);
            this.db
              .prepare("UPDATE vault_envelope SET shredded_at = ? WHERE id = ?")
              .run(now, ft.target_id);
            this.db
              .prepare(
                "UPDATE deletion_target SET state = 'envelope_shredded', detail = 'resumed', updated_at = ? WHERE id = ?",
              )
              .run(now, ft.id);
          } catch {
            // remains failed
          }
        }
      }

      const envIdsToShred = new Set<string>(meta.envelopeIds ?? []);
      if (meta.artifactId) {
        const stillExists = this.db
          .prepare("SELECT 1 FROM artifact WHERE id = ?")
          .get(meta.artifactId);
        if (stillExists) {
          const deps = this.collectArtifactPurgeDeps(meta.artifactId);
          for (const eid of deps.envelopeIds) envIdsToShred.add(eid);
          for (const mid of deps.bridgedMemoryIds) {
            if (!this.isMemoryAlreadyRedacted(mid)) {
              try {
                await this.relembra.redact(principal, { memoryId: mid });
              } catch {
                metaRedactFail += 1;
              }
            }
          }
          const remainingFailNow = (
            this.db
              .prepare(
                "SELECT count(*) AS cnt FROM deletion_target WHERE ledger_id = ? AND target_kind <> 'wal_truncate' AND state = 'failed'",
              )
              .get(row.id) as { cnt: number }
          ).cnt;
          if (remainingFailNow === 0 && metaRedactFail === 0) {
            this.runImmediate(() => {
              for (const did of deps.affectedDossierIds) {
                this.db
                  .prepare(
                    "UPDATE dossier SET status = 'stale', stale_reason = 'source_purged', body_markdown = '[Conteúdo removido após purga verificável do artefato-fonte]', updated_at = ? WHERE id = ?",
                  )
                  .run(now, did);
              }
              for (const mid of deps.affectedMatrixIds) {
                this.db
                  .prepare(
                    "UPDATE comparison_cell SET value_text = '[purged]', verdict_status = CASE WHEN verdict_status = 'missing' THEN 'missing' ELSE 'stale' END, updated_at = ? WHERE matrix_id = ? AND artifact_id = ?",
                  )
                  .run(now, mid, meta.artifactId as string);
              }
              this.db.prepare("DELETE FROM artifact WHERE id = ?").run(meta.artifactId as string);
              this.db.prepare("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1").run();
            });
          }
        }
      }

      let envResumeFail = 0;
      for (const envId of envIdsToShred) {
        try {
          shredEnvelope(this.studioDb.vaultDir, envId);
          this.db.prepare("UPDATE vault_envelope SET shredded_at = ? WHERE id = ?").run(now, envId);
        } catch {
          envResumeFail += 1;
        }
      }

      const remainingFailed = (
        this.db
          .prepare(
            "SELECT count(*) AS cnt FROM deletion_target WHERE ledger_id = ? AND target_kind <> 'wal_truncate' AND state = 'failed'",
          )
          .get(row.id) as { cnt: number }
      ).cnt;

      if (remainingFailed === 0 && metaRedactFail === 0 && envResumeFail === 0) {
        this.db.exec("VACUUM");
        const walCheck1 = this.studioDb.walCheckpointTruncate();
        const integrity = this.studioDb.checkIntegrity();
        const cleanWal =
          walCheck1[0] === 0 &&
          walCheck1[1] === 0 &&
          walCheck1[2] === 0 &&
          integrity.dbOk &&
          integrity.ftsOk;
        const recordResume = (outcome: "ok" | "partial") =>
          this.recordSecurityEvent({
            actor: principal.id,
            eventType: "purge_resumed",
            scope: row.scope,
            outcome,
            detail: `resumed ledger ${row.id}`,
          });
        const { clean } = this.finishErasure(cleanWal, () => {
          this.db
            .prepare(
              `INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at)
               VALUES (?, ?, 'wal_truncate', 'main_wal', 'wal_purged', 'wal_checkpoint_truncate', ?, ?)
               ON CONFLICT(ledger_id, target_kind, target_id) DO UPDATE SET state = 'wal_purged', detail = excluded.detail, updated_at = excluded.updated_at`,
            )
            .run(
              `dt_${randomUUID()}`,
              row.id,
              JSON.stringify({ resumed: true, walCheck1, integrity }),
              now,
            );
          this.db
            .prepare(
              "UPDATE deletion_ledger SET status = 'done', completed_at = ?, proof_json = ? WHERE id = ?",
            )
            .run(now, JSON.stringify({ ...meta, walCheck1, integrity, resumedAt: now }), row.id);
          recordResume("ok");
        });
        if (clean) completed += 1;
        else recordResume("partial");
      }
    }

    const remainingRows = this.db
      .prepare(
        `SELECT id, status FROM deletion_ledger
         WHERE scope IN (${ph}) AND reason = 'owner_purge' AND status IN ('running', 'partial', 'failed')`,
      )
      .all(...scopes) as { id: string; status: string }[];
    const remainingPartial = remainingRows.filter(
      (r) => !(r.status === "running" && this.inProcessPurges.has(r.id)),
    ).length;
    const walCheck = this.truncateWal();
    return { resumed, completed, remainingPartial, walCheck };
  }

  exportErasureTombstones(principal: StudioPrincipal): ErasureTombstone[] {
    if (principal.actorKind !== "human" || principal.owned.length === 0) {
      throw new ScopeDeniedError("own");
    }
    const scopes = principal.owned;
    const ph = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT id, scope, reason, completed_at, proof_json FROM deletion_ledger
         WHERE scope IN (${ph}) AND reason IN ('owner_purge', 'pending_fact_promotion') AND status IN ('running', 'done', 'partial', 'pending', 'failed')
         ORDER BY requested_at ASC`,
      )
      .all(...scopes) as {
      id: string;
      scope: string;
      reason: string;
      completed_at: number | null;
      proof_json: string | null;
    }[];

    const out: ErasureTombstone[] = [];
    for (const row of rows) {
      if (!row.proof_json) continue;
      let meta: {
        artifactId?: string | null;
        canonicalKey?: string | null;
        envelopeIds?: string[];
        memoryIds?: string[];
        orphanMemoryId?: string;
        opId?: string;
        factId?: string;
        principalId?: string;
        opRefs?: { readonly principalId: string; readonly opId: string }[];
      };
      try {
        meta = JSON.parse(row.proof_json) as typeof meta;
      } catch {
        continue;
      }
      if (row.reason === "pending_fact_promotion") {
        const mems = meta.orphanMemoryId ? [meta.orphanMemoryId] : [];
        const opId = meta.opId ?? (meta.factId ? `promote_${meta.factId}` : undefined);
        const opRefs = meta.principalId && opId ? [{ principalId: meta.principalId, opId }] : [];
        if (mems.length === 0 && opRefs.length === 0) continue;
        out.push({
          ledgerId: row.id,
          scope: row.scope,
          artifactId: null,
          canonicalKey: null,
          envelopeIds: [],
          memoryIds: mems,
          opRefs,
          completedAt: row.completed_at,
        });
        continue;
      }
      out.push({
        ledgerId: row.id,
        scope: row.scope,
        artifactId: meta.artifactId ?? null,
        canonicalKey: meta.canonicalKey ?? null,
        envelopeIds: meta.envelopeIds ?? [],
        memoryIds: meta.memoryIds ?? [],
        opRefs: meta.opRefs ?? [],
        completedAt: row.completed_at,
      });
    }
    return out;
  }

  async replayErasures(
    principal: StudioPrincipal,
    tombstones: readonly ErasureTombstone[],
  ): Promise<BackupErasureReplayResult> {
    if (principal.actorKind !== "human" || principal.owned.length === 0) {
      throw new ScopeDeniedError("own");
    }
    let artifactsRemoved = 0;
    let memoriesRedacted = 0;
    let envelopesShredded = 0;
    let envelopesFailed = 0;
    const now = this.clock.now();

    for (const tomb of tombstones) {
      this.requireOwnedScope(principal, tomb.scope);
      const memIdsToRedact = new Set<string>(tomb.memoryIds);
      const envIdsToShred = new Set<string>(tomb.envelopeIds);

      for (const ref of tomb.opRefs) {
        const memId = this.lookupCommittedOpMemoryId(ref.principalId, ref.opId);
        if (memId) memIdsToRedact.add(memId);
      }

      const matchingArtifacts = this.db
        .prepare(
          `SELECT id FROM artifact WHERE scope = ? AND (id = ? OR (? IS NOT NULL AND canonical_key = ?))`,
        )
        .all(tomb.scope, tomb.artifactId ?? "", tomb.canonicalKey, tomb.canonicalKey ?? "") as {
        id: string;
      }[];

      for (const artRow of matchingArtifacts) {
        const deps = this.collectArtifactPurgeDeps(artRow.id);
        for (const eid of deps.envelopeIds) envIdsToShred.add(eid);
        for (const mid of deps.bridgedMemoryIds) memIdsToRedact.add(mid);
        for (const ref of deps.bridgedOpRefs) {
          const opMem = this.lookupCommittedOpMemoryId(ref.principalId, ref.opId);
          if (opMem) memIdsToRedact.add(opMem);
        }

        for (const mid of [...memIdsToRedact]) {
          if (!this.isMemoryAlreadyRedacted(mid)) {
            await this.relembra.redact(principal, { memoryId: mid });
            memoriesRedacted += 1;
          }
        }

        this.runImmediate(() => {
          for (const did of deps.affectedDossierIds) {
            this.db
              .prepare(
                "UPDATE dossier SET status = 'stale', stale_reason = 'source_purged', body_markdown = '[Conteúdo removido após replay de purga do artefato-fonte]', updated_at = ? WHERE id = ?",
              )
              .run(now, did);
          }
          for (const matId of deps.affectedMatrixIds) {
            this.db
              .prepare(
                "UPDATE comparison_cell SET value_text = '[purged]', verdict_status = CASE WHEN verdict_status = 'missing' THEN 'missing' ELSE 'stale' END, updated_at = ? WHERE matrix_id = ? AND artifact_id = ?",
              )
              .run(now, matId, artRow.id);
          }
          this.db.prepare("DELETE FROM artifact WHERE id = ?").run(artRow.id);
          artifactsRemoved += 1;
        });
      }

      for (const mid of [...memIdsToRedact]) {
        if (!this.isMemoryAlreadyRedacted(mid)) {
          await this.relembra.redact(principal, { memoryId: mid });
          memoriesRedacted += 1;
        }
      }

      for (const eid of [...envIdsToShred]) {
        try {
          shredEnvelope(this.studioDb.vaultDir, eid);
          this.db.prepare("UPDATE vault_envelope SET shredded_at = ? WHERE id = ?").run(now, eid);
          envelopesShredded += 1;
        } catch {
          // A missing envelope does not throw, so this one may still be on disk.
          envelopesFailed += 1;
        }
      }
    }

    let walCheck: readonly [number, number, number];
    if (tombstones.length > 0) {
      if (artifactsRemoved > 0 || memoriesRedacted > 0) {
        this.db.prepare("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1").run();
      }
      this.db.exec("VACUUM");
      const recordReplay = (outcome: "ok" | "partial") =>
        this.recordSecurityEvent({
          actor: principal.id,
          eventType: "erasure_replayed",
          scope: tombstones[0]?.scope ?? null,
          outcome,
          detail: `tombstones=${tombstones.length} artifacts=${artifactsRemoved} memories=${memoriesRedacted} envelopes=${envelopesShredded} failed=${envelopesFailed}`,
        });
      const finished = this.finishErasure(envelopesFailed === 0, () => recordReplay("ok"));
      if (!finished.clean) recordReplay("partial");
      walCheck = finished.wal;
    } else {
      walCheck = this.truncateWal();
    }
    return {
      tombstonesProcessed: tombstones.length,
      artifactsRemoved,
      memoriesRedacted,
      envelopesShredded,
      envelopesFailed,
      walCheck,
    };
  }

  /** The erasure is already committed, so a checkpoint that throws is one more unclean result. */
  private truncateWal(): readonly [number, number, number] {
    try {
      return this.studioDb.walCheckpointTruncate();
    } catch {
      return [1, -1, -1];
    }
  }

  /**
   * Runs `claim` only after a clean checkpoint, in one transaction with the scrub counter. Until
   * then the stored records must say "partial": whatever stops this leaves an erasure to resume.
   */
  private finishErasure(
    eligible: boolean,
    claim: () => void,
  ): { readonly wal: readonly [number, number, number]; readonly clean: boolean } {
    // Read first: another process may erase more before the claim, and this cleanup misses it.
    const { redacted } = this.db.prepare("SELECT redacted FROM wal_scrub WHERE id = 1").get() as {
      redacted: number;
    };
    const wal = this.truncateWal();
    const clean = eligible && wal.every((count) => count === 0);
    if (clean) {
      this.runImmediate(() => {
        this.db
          .prepare("UPDATE wal_scrub SET scrubbed = max(scrubbed, ?) WHERE id = 1")
          .run(redacted);
        claim();
      });
      // Only tidies up: the log now holds the claim itself, never erased content.
      this.truncateWal();
    }
    return { wal, clean };
  }

  getCemeteryStats(principal: StudioPrincipal, scopes?: readonly string[]): CemeteryStat[] {
    const allowed = this.requireReadableScopes(principal, scopes);
    if (allowed.length === 0) return [];
    const ph = allowed.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM v_cemetery_stats WHERE scope IN (${ph}) ORDER BY reuse_rate ASC`)
      .all(...allowed) as Record<string, unknown>[];
    return rows.map((r) => ({
      scope: r["scope"] as string,
      modality: r["modality"] as Modality,
      totalArtifacts: r["total_artifacts"] as number,
      usedArtifacts: r["used_artifacts"] as number,
      reuseRate: r["reuse_rate"] as number,
    }));
  }

  getDerivedPurgeTrail(principal: StudioPrincipal): {
    readonly id: string;
    readonly scope: string;
    readonly derivedKind: string;
    readonly derivedId: string;
    readonly purgedItemId: string;
    readonly recordedAt: number;
  }[] {
    const scopes = this.requireReadableScopes(principal);
    if (scopes.length === 0) return [];
    const ph = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM derived_purge_trail WHERE scope IN (${ph}) ORDER BY recorded_at DESC LIMIT 100`,
      )
      .all(...scopes) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r["id"] as string,
      scope: r["scope"] as string,
      derivedKind: r["derived_kind"] as string,
      derivedId: r["derived_id"] as string,
      purgedItemId: r["purged_item_id"] as string,
      recordedAt: r["recorded_at"] as number,
    }));
  }

  // ---------------------------------------------------------------- Living Documents, Diffs, Drafts & Rollback

  private resolveReadableArtifact(
    principal: StudioPrincipal,
    ref: {
      readonly artifactId?: string | undefined;
      readonly scope?: string | undefined;
      readonly docPath?: string | undefined;
    },
    allowedScopes: readonly string[] = principal.readable,
  ): Artifact {
    if (allowedScopes.length === 0) throw new MemoryNotFoundError();
    let row: Record<string, unknown> | undefined;
    if (ref.artifactId !== undefined && ref.artifactId.trim() !== "") {
      row = this.db
        .prepare("SELECT * FROM artifact WHERE id = ? AND deleted_at IS NULL")
        .get(ref.artifactId.trim()) as Record<string, unknown> | undefined;
    } else if (ref.docPath !== undefined && ref.docPath.trim() !== "") {
      const canonicalKey = docCanonicalKey(ref.docPath);
      if (ref.scope !== undefined && ref.scope.trim() !== "") {
        if (!allowedScopes.includes(ref.scope.trim())) throw new MemoryNotFoundError();
        row = this.db
          .prepare(
            "SELECT * FROM artifact WHERE scope = ? AND canonical_key = ? AND deleted_at IS NULL",
          )
          .get(ref.scope.trim(), canonicalKey) as Record<string, unknown> | undefined;
      } else {
        const ph = allowedScopes.map(() => "?").join(", ");
        row = this.db
          .prepare(
            `SELECT * FROM artifact
             WHERE scope IN (${ph}) AND canonical_key = ? AND deleted_at IS NULL
             ORDER BY scope ASC LIMIT 1`,
          )
          .get(...allowedScopes, canonicalKey) as Record<string, unknown> | undefined;
      }
    }
    if (!row) throw new MemoryNotFoundError();
    const scope = row["scope"] as string;
    if (!allowedScopes.includes(scope)) throw new MemoryNotFoundError();
    return this.mapArtifact(row);
  }

  private assertNotPurging(scope: string, canonicalKey: string): void {
    const activePurges = this.db
      .prepare(
        "SELECT proof_json FROM deletion_ledger WHERE scope = ? AND reason = 'owner_purge' AND status = 'running'",
      )
      .all(scope) as { proof_json: string | null }[];
    for (const ap of activePurges) {
      if (!ap.proof_json) continue;
      try {
        const parsed = JSON.parse(ap.proof_json) as { canonicalKey?: string };
        if (parsed.canonicalKey === canonicalKey) throw new OpConflictError();
      } catch (err) {
        if (err instanceof OpConflictError) throw err;
      }
    }
  }

  private parseItemMeta(raw: string | null): Record<string, unknown> {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  private primaryLogicalIdForArtifact(artifact: Artifact): {
    readonly itemKind: ItemKind;
    readonly logicalId: string;
  } {
    const current = artifact.currentItemId
      ? (this.db
          .prepare("SELECT kind, logical_id FROM item WHERE id = ?")
          .get(artifact.currentItemId) as { kind: ItemKind; logical_id: string } | undefined)
      : undefined;
    if (current) return { itemKind: current.kind, logicalId: current.logical_id };

    const first = this.db
      .prepare(
        `SELECT kind, logical_id FROM item
         WHERE artifact_id = ? AND deleted_at IS NULL
         ORDER BY CASE branch_status WHEN 'canonical' THEN 0 WHEN 'superseded_branch' THEN 1 ELSE 2 END, revision DESC
         LIMIT 1`,
      )
      .get(artifact.id) as { kind: ItemKind; logical_id: string } | undefined;
    if (first) return { itemKind: first.kind, logicalId: first.logical_id };

    const fallbackKind: ItemKind =
      artifact.canonicalKey.startsWith("doc:") || artifact.modality !== "agent_note"
        ? "project_doc"
        : "agent_note";
    return {
      itemKind: fallbackKind,
      logicalId: `${artifact.scope}::${artifact.canonicalKey}::${fallbackKind}`,
    };
  }

  private commitCanonicalRevision(input: {
    readonly principal: StudioPrincipal;
    readonly scope: string;
    readonly artifactId: string;
    readonly canonicalKey: string;
    readonly modality: Modality;
    readonly itemKind: ItemKind;
    readonly logicalId: string;
    readonly currentHeadId: string | null;
    readonly nextRev: number;
    readonly title: string;
    readonly text: string;
    readonly rawRef: string;
    readonly whySaved: string;
    readonly parserVersion: "draft_publish" | "rollback";
    readonly licenseSpdx: string | null;
    readonly cleanRoomTier: CleanRoomTier;
    readonly trust: Trust;
    readonly itemMeta: Record<string, unknown>;
    readonly opId: string;
    readonly now: number;
    readonly publishedAt?: number | null | undefined;
    readonly createdEnvIds: string[];
    readonly retireDraft?: {
      readonly draftItemId: string;
      readonly retiredMeta: Record<string, unknown>;
    };
  }): { readonly itemId: string; readonly spanCount: number } {
    const existingOp = this.db
      .prepare("SELECT id FROM capture_event WHERE principal_id = ? AND op_id = ?")
      .get(input.principal.id, input.opId) as { id: string } | undefined;
    if (existingOp) {
      throw new OpConflictError();
    }

    const textHash = sha256Hex(input.text);
    const snapshotBuf = Buffer.from(input.text, "utf8");
    const envId = `env_${randomUUID().replace(/-/g, "")}`;
    const sealed = sealEnvelope(this.studioDb.vaultDir, envId, snapshotBuf);
    input.createdEnvIds.push(envId);
    const snapshotSha256 = sha256Hex(snapshotBuf);

    this.db
      .prepare(
        `INSERT INTO vault_envelope(
           id, scope, source, account_id, key_id, cipher, vault_path,
           ciphertext_sha256, plaintext_bytes, raw_archive_retained, created_at
         ) VALUES (?, ?, ?, ?, ?, 'aes-256-gcm', ?, ?, ?, 1, ?)`,
      )
      .run(
        envId,
        input.scope,
        input.modality,
        this.studioDb.defaultAccountId,
        sealed.keyId,
        sealed.vaultPath,
        sealed.ciphertextSha256,
        sealed.plaintextBytes,
        input.now,
      );

    if (input.currentHeadId !== null) {
      this.db
        .prepare("UPDATE item SET branch_status = 'superseded_branch' WHERE id = ?")
        .run(input.currentHeadId);
    }

    const newItemId = `itm_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO item(
           id, scope, artifact_id, logical_id, revision, supersedes_id, branch_status,
           source, account_id, envelope_id, synthetic_key, id_quality, kind,
           author_raw, sent_at, ingested_at, text, context_header, text_hash,
           raw_ref, raw_sha256, parser_version, license_spdx, clean_room_tier, trust, metadata_json
         ) VALUES (?, ?, ?, ?, ?, ?, 'canonical', ?, ?, ?, ?, 'synthetic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newItemId,
        input.scope,
        input.artifactId,
        input.logicalId,
        input.nextRev,
        input.currentHeadId,
        input.modality,
        this.studioDb.defaultAccountId,
        envId,
        `${input.canonicalKey}:${input.itemKind}:${newItemId}`,
        input.itemKind,
        input.principal.id,
        input.publishedAt ?? null,
        input.now,
        input.text,
        input.title,
        textHash,
        input.rawRef,
        snapshotSha256,
        input.parserVersion,
        input.licenseSpdx,
        input.cleanRoomTier,
        input.trust,
        JSON.stringify({
          ...input.itemMeta,
          hasExplicitSourceDate: input.publishedAt !== null,
        }),
      );

    const spans = chunkStructuredMarkdown({ title: input.title, text: input.text });
    const insertSpan = this.db.prepare(
      `INSERT INTO span(
         id, scope, item_id, ordinal, start_offset, end_offset, text, context_header,
         text_hash, section_path, time_start_ms, time_end_ms, page_number,
         file_path, symbol_name, keyframe_attachment_id, parser_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let idx = 0; idx < spans.length; idx++) {
      const sp = spans[idx] as BuiltSpan;
      insertSpan.run(
        `spn_${randomUUID()}`,
        input.scope,
        newItemId,
        idx,
        sp.startOffset,
        sp.endOffset,
        sp.text,
        sp.contextHeader,
        sp.textHash,
        sp.sectionPath,
        sp.timeStartMs,
        sp.timeEndMs,
        sp.pageNumber,
        sp.filePath,
        sp.symbolName,
        null,
        input.parserVersion,
      );
    }

    this.db
      .prepare(
        `UPDATE artifact
         SET title = ?, published_at = ?, last_fetched_at = ?, last_checked_at = ?, freshness_status = 'fresh',
             snapshot_envelope_id = ?, snapshot_sha256 = ?, snapshot_format = 'markdown',
             current_item_id = ?, trust = ?
         WHERE id = ?`,
      )
      .run(
        input.title,
        input.publishedAt ?? null,
        input.now,
        input.now,
        envId,
        snapshotSha256,
        newItemId,
        input.trust,
        input.artifactId,
      );

    if (input.retireDraft) {
      this.db.prepare("UPDATE item SET deleted_at = ?, metadata_json = ? WHERE id = ?").run(
        input.now,
        JSON.stringify({
          ...input.retireDraft.retiredMeta,
          publishedItemId: newItemId,
          publishedRevision: input.nextRev,
        }),
        input.retireDraft.draftItemId,
      );
    }

    this.db
      .prepare(
        `INSERT INTO capture_event(
           id, scope, artifact_id, principal_id, op_id, raw_submitted_ref,
           why_saved, agent, harness, model, host, captured_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `cap_${randomUUID()}`,
        input.scope,
        input.artifactId,
        input.principal.id,
        input.opId,
        input.rawRef,
        input.whySaved,
        input.principal.provenance.agent,
        input.principal.provenance.harness,
        input.principal.provenance.model,
        input.principal.provenance.host,
        input.now,
      );

    return { itemId: newItemId, spanCount: spans.length };
  }

  private isArtifactTextCleanRoomVisible(
    principal: StudioPrincipal,
    artifact: Artifact,
    itemKind: ItemKind,
    itemTier: CleanRoomTier,
  ): boolean {
    const effectiveMode = strictestCleanRoomMode([
      principal.cleanRoomMode,
      this.resolveScopePolicyRow(artifact.scope).cleanRoomMode,
    ]);
    const isRepoLike = artifact.modality === "github_repo" || artifact.modality === "local_doc";
    return isCleanRoomVisible(effectiveMode, itemTier, itemKind, isRepoLike);
  }

  listLivingDocumentsPage(
    principal: StudioPrincipal,
    options?: {
      readonly scopes?: readonly string[] | undefined;
      readonly prefix?: string | undefined;
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    },
  ): {
    readonly documents: LivingDocumentSummary[];
    readonly nextOffset: number;
    readonly hasMore: boolean;
  } {
    const scopes = this.requireReadableScopes(principal, options?.scopes);
    if (scopes.length === 0) return { documents: [], nextOffset: 0, hasMore: false };
    const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(options?.offset ?? 0));
    const ph = scopes.map(() => "?").join(", ");
    const params: (string | number)[] = [...scopes];
    let prefixSql = "AND a.canonical_key LIKE 'doc:%'";
    if (options?.prefix && options.prefix.trim() !== "") {
      const normPrefix = normalizeDocPath(options.prefix.replace(/\/+$/, ""));
      const exactKey = docCanonicalKey(normPrefix);
      const prefixDir = `${exactKey}/`;
      prefixSql = "AND (a.canonical_key = ? OR substr(a.canonical_key, 1, ?) = ?)";
      params.push(exactKey, prefixDir.length, prefixDir);
    }
    params.push(limit, offset);

    const rows = this.db
      .prepare(
        `SELECT a.*,
                i.revision AS current_revision, i.clean_room_tier AS current_tier, i.kind AS current_kind,
                (SELECT COUNT(*) FROM item d WHERE d.artifact_id = a.id AND d.branch_status = 'draft' AND d.deleted_at IS NULL) AS open_drafts
         FROM artifact a
         LEFT JOIN item i ON i.id = a.current_item_id AND i.deleted_at IS NULL
         WHERE a.scope IN (${ph})
           AND a.deleted_at IS NULL
           ${prefixSql}
         ORDER BY a.last_fetched_at DESC, a.canonical_key ASC, a.scope ASC, a.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Record<string, unknown>[];

    const out: LivingDocumentSummary[] = [];
    for (const r of rows) {
      const art = this.mapArtifact(r);
      const path = docPathFromCanonicalKey(art.canonicalKey);
      if (!path) continue;
      const tier = ((r["current_tier"] as CleanRoomTier | null) ?? art.cleanRoomTier) || "unknown";
      const kind = (r["current_kind"] as ItemKind | null) ?? "project_doc";
      if (art.currentItemId && !this.isArtifactTextCleanRoomVisible(principal, art, kind, tier)) {
        continue;
      }
      out.push({
        artifactId: art.id,
        scope: art.scope,
        path,
        canonicalKey: art.canonicalKey,
        title: art.title ?? path,
        modality: art.modality,
        currentRevision: Number(r["current_revision"] ?? 0),
        openDraftsCount: Number(r["open_drafts"] ?? 0),
        freshnessStatus: art.freshnessStatus,
        updatedAt: art.lastFetchedAt ?? art.firstIngestedAt,
      });
    }
    return {
      documents: out,
      nextOffset: offset + rows.length,
      hasMore: rows.length === limit,
    };
  }

  listLivingDocuments(
    principal: StudioPrincipal,
    options?: {
      readonly scopes?: readonly string[] | undefined;
      readonly prefix?: string | undefined;
      readonly limit?: number | undefined;
    },
  ): LivingDocumentSummary[] {
    return this.listLivingDocumentsPage(principal, options).documents;
  }

  listArtifactRevisions(
    principal: StudioPrincipal,
    ref: {
      readonly artifactId?: string | undefined;
      readonly scope?: string | undefined;
      readonly docPath?: string | undefined;
    },
  ): { readonly artifact: Artifact; readonly revisions: readonly ArtifactRevisionEntry[] } {
    const artifact = this.resolveReadableArtifact(principal, ref);
    const { logicalId } = this.primaryLogicalIdForArtifact(artifact);
    const rows = this.db
      .prepare(
        `SELECT i.*,
                (SELECT c.why_saved FROM capture_event c
                 WHERE c.artifact_id = i.artifact_id AND c.captured_at = i.ingested_at
                 ORDER BY c.captured_at DESC LIMIT 1) AS capture_why_saved
         FROM item i
         WHERE i.artifact_id = ? AND i.logical_id = ?
           AND (i.deleted_at IS NULL OR i.branch_status = 'draft')
         ORDER BY i.revision DESC`,
      )
      .all(artifact.id, logicalId) as Record<string, unknown>[];

    const revisions: ArtifactRevisionEntry[] = rows.map((r) => {
      const meta = this.parseItemMeta((r["metadata_json"] as string | null) ?? null);
      const kind = r["kind"] as ItemKind;
      const tier = ((r["clean_room_tier"] as CleanRoomTier | null) ?? "unknown") || "unknown";
      const isRetiredDraft = r["branch_status"] === "draft" && r["deleted_at"] !== null;
      const visible =
        !isRetiredDraft && this.isArtifactTextCleanRoomVisible(principal, artifact, kind, tier);
      const draftState =
        meta["draftState"] === "open" ||
        meta["draftState"] === "published" ||
        meta["draftState"] === "discarded"
          ? meta["draftState"]
          : null;
      return {
        itemId: r["id"] as string,
        revision: Number(r["revision"]),
        branchStatus: r["branch_status"] as "canonical" | "superseded_branch" | "draft",
        supersedesId: (r["supersedes_id"] as string | null) ?? null,
        ingestedAt: Number(r["ingested_at"]),
        textHash: r["text_hash"] as string,
        authorRaw:
          typeof meta["proposedBy"] === "string"
            ? meta["proposedBy"]
            : ((r["author_raw"] as string | null) ?? null),
        whySaved:
          typeof meta["whySaved"] === "string"
            ? meta["whySaved"]
            : ((r["capture_why_saved"] as string | null) ?? null),
        basedOnRevision:
          typeof meta["basedOnRevision"] === "number" ? meta["basedOnRevision"] : null,
        draftState,
        rolledBackToRevision:
          typeof meta["rolledBackToRevision"] === "number" ? meta["rolledBackToRevision"] : null,
        text: visible ? ((r["text"] as string | null) ?? "") : null,
      };
    });
    return { artifact, revisions };
  }

  diffArtifactRevisions(
    principal: StudioPrincipal,
    ref: {
      readonly artifactId?: string | undefined;
      readonly scope?: string | undefined;
      readonly docPath?: string | undefined;
    },
    options?: {
      readonly fromRevision?: number | undefined;
      readonly toRevision?: number | undefined;
      readonly draftItemId?: string | undefined;
    },
  ): DocumentDiffResult {
    const artifact = this.resolveReadableArtifact(principal, ref);
    const { logicalId } = this.primaryLogicalIdForArtifact(artifact);
    const path = docPathFromCanonicalKey(artifact.canonicalKey);

    const loadItemRow = (sql: string, ...args: (string | number)[]) =>
      this.db.prepare(sql).get(...args) as Record<string, unknown> | undefined;

    const assertReadableItem = (row: Record<string, unknown> | undefined) => {
      if (!row) throw new MemoryNotFoundError();
      const kind = row["kind"] as ItemKind;
      const tier = ((row["clean_room_tier"] as CleanRoomTier | null) ?? "unknown") || "unknown";
      if (!this.isArtifactTextCleanRoomVisible(principal, artifact, kind, tier)) {
        throw new MemoryNotFoundError();
      }
      return row;
    };

    let toRow: Record<string, unknown> | undefined;
    let fromRow: Record<string, unknown> | undefined;
    let draftItemId: string | null = null;

    if (options?.draftItemId) {
      toRow = assertReadableItem(
        loadItemRow(
          `SELECT * FROM item
           WHERE id = ? AND artifact_id = ? AND scope = ? AND branch_status = 'draft' AND deleted_at IS NULL`,
          options.draftItemId,
          artifact.id,
          artifact.scope,
        ),
      );
      draftItemId = toRow["id"] as string;
    } else if (options?.toRevision !== undefined) {
      toRow = assertReadableItem(
        loadItemRow(
          `SELECT * FROM item
           WHERE artifact_id = ? AND logical_id = ? AND revision = ? AND deleted_at IS NULL`,
          artifact.id,
          logicalId,
          options.toRevision,
        ),
      );
    } else {
      toRow = assertReadableItem(
        loadItemRow(
          `SELECT * FROM item
           WHERE artifact_id = ? AND logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
          artifact.id,
          logicalId,
        ),
      );
    }

    const toRevision = Number(toRow["revision"]);
    if (options?.fromRevision !== undefined) {
      if (options.fromRevision === 0) {
        fromRow = undefined;
      } else {
        fromRow = assertReadableItem(
          loadItemRow(
            `SELECT * FROM item
             WHERE artifact_id = ? AND logical_id = ? AND revision = ? AND deleted_at IS NULL`,
            artifact.id,
            logicalId,
            options.fromRevision,
          ),
        );
      }
    } else if (draftItemId !== null) {
      const head = loadItemRow(
        `SELECT * FROM item
         WHERE artifact_id = ? AND logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
        artifact.id,
        logicalId,
      );
      fromRow = head ? assertReadableItem(head) : undefined;
    } else {
      const supersedesId = toRow["supersedes_id"] as string | null;
      if (supersedesId) {
        const prev = loadItemRow(
          "SELECT * FROM item WHERE id = ? AND artifact_id = ? AND deleted_at IS NULL",
          supersedesId,
          artifact.id,
        );
        fromRow = prev ? assertReadableItem(prev) : undefined;
      }
    }

    const fromRevision = fromRow ? Number(fromRow["revision"]) : 0;
    const fromText = fromRow ? ((fromRow["text"] as string | null) ?? "") : "";
    const toText = (toRow["text"] as string | null) ?? "";
    const baseName = path ?? artifact.canonicalKey;
    const diff = computeLineDiff(fromText, toText, {
      fromLabel: `${baseName}@v${fromRevision}`,
      toLabel: draftItemId ? `${baseName}@draft(v${toRevision})` : `${baseName}@v${toRevision}`,
    });

    return {
      artifactId: artifact.id,
      scope: artifact.scope,
      path,
      canonicalKey: artifact.canonicalKey,
      fromRevision,
      toRevision,
      draftItemId,
      ...diff,
    };
  }

  proposeDocumentDraft(
    principal: StudioPrincipal,
    input: {
      readonly scope: string;
      readonly docPath: string;
      readonly title?: string | undefined;
      readonly text: string;
      readonly whySaved: string;
      readonly expectedRevision?: number | undefined;
      readonly taskContext?: string | undefined;
      readonly tags?: readonly string[] | undefined;
      readonly opId: string;
    },
  ): {
    readonly artifact: Artifact;
    readonly draft: DocumentDraftSummary;
    readonly diff: DocumentDiffResult;
    readonly secretsBlocked: number;
  } {
    this.requireWritableScope(principal, input.scope);
    const normPath = normalizeDocPath(input.docPath);
    const canonicalKey = docCanonicalKey(normPath);
    const whySaved = assertValidWhySaved(input.whySaved);
    if (typeof input.text !== "string" || input.text.trim() === "") {
      throw new RangeError("draft text cannot be empty");
    }
    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)
    ) {
      throw new RangeError("expectedRevision must be a non-negative integer");
    }

    let secretsBlocked = 0;
    const scanText = (val: string): string => {
      const res = scanAndRedactSecrets(val);
      secretsBlocked += res.findingsCount;
      return res.redactedText;
    };
    const safeTitle = scanText(input.title?.trim() || normPath);
    const safeText = scanText(input.text.trim());
    const safeWhy = assertValidWhySaved(scanText(whySaved));
    const safeTaskCtx = input.taskContext !== undefined ? scanText(input.taskContext) : undefined;
    const safeTags = input.tags !== undefined ? input.tags.map((t) => scanText(t)) : undefined;
    const effectiveTrust: Trust =
      TRUST_RANK[principal.trustCeiling] >= TRUST_RANK["agent"] ? "agent" : "untrusted";
    const now = this.clock.now();
    const createdEnvIds: string[] = [];

    try {
      return this.runImmediate(() => {
        const existingOp = this.db
          .prepare("SELECT * FROM capture_event WHERE principal_id = ? AND op_id = ?")
          .get(principal.id, input.opId) as Record<string, unknown> | undefined;
        if (existingOp) {
          throw new OpConflictError();
        }
        this.assertNotPurging(input.scope, canonicalKey);

        const existingArtRow = this.db
          .prepare(
            "SELECT * FROM artifact WHERE scope = ? AND canonical_key = ? AND deleted_at IS NULL",
          )
          .get(input.scope, canonicalKey) as Record<string, unknown> | undefined;

        if (
          existingArtRow &&
          existingArtRow["modality"] !== "local_doc" &&
          existingArtRow["modality"] !== "agent_note"
        ) {
          throw new OpConflictError();
        }

        const itemKind: ItemKind = "project_doc";
        const logicalId = `${input.scope}::${canonicalKey}::${itemKind}`;
        const currentHead = this.db
          .prepare(
            `SELECT id, revision, text FROM item
             WHERE logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
          )
          .get(logicalId) as { id: string; revision: number; text: string | null } | undefined;
        const currentHeadRev = currentHead?.revision ?? 0;

        if (input.expectedRevision !== undefined && currentHeadRev !== input.expectedRevision) {
          throw new OpConflictError();
        }

        const scopeDraftCount = Number(
          (
            this.db
              .prepare(
                `SELECT COUNT(*) AS c FROM item
                 WHERE scope = ? AND branch_status = 'draft' AND deleted_at IS NULL`,
              )
              .get(input.scope) as { c: number }
          ).c,
        );
        if (scopeDraftCount >= MAX_OPEN_DRAFTS_PER_SCOPE) {
          throw new RangeError(
            `open draft limit reached for scope "${input.scope}" (max ${MAX_OPEN_DRAFTS_PER_SCOPE})`,
          );
        }
        if (existingArtRow) {
          const artDraftCount = Number(
            (
              this.db
                .prepare(
                  `SELECT COUNT(*) AS c FROM item
                   WHERE artifact_id = ? AND branch_status = 'draft' AND deleted_at IS NULL`,
                )
                .get(existingArtRow["id"] as string) as { c: number }
            ).c,
          );
          if (artDraftCount >= MAX_OPEN_DRAFTS_PER_ARTIFACT) {
            throw new RangeError(
              `open draft limit reached for document "${normPath}" (max ${MAX_OPEN_DRAFTS_PER_ARTIFACT})`,
            );
          }
        }

        const lineDiff = computeLineDiff(currentHead?.text ?? "", safeText);

        const nextRev = this.nextRevision(logicalId);

        const snapshotBuf = Buffer.from(safeText, "utf8");
        const envId = `env_${randomUUID().replace(/-/g, "")}`;
        const sealed = sealEnvelope(this.studioDb.vaultDir, envId, snapshotBuf);
        createdEnvIds.push(envId);
        const snapshotSha256 = sha256Hex(snapshotBuf);

        this.db
          .prepare(
            `INSERT INTO vault_envelope(
               id, scope, source, account_id, key_id, cipher, vault_path,
               ciphertext_sha256, plaintext_bytes, raw_archive_retained, created_at
             ) VALUES (?, ?, 'local_doc', ?, ?, 'aes-256-gcm', ?, ?, ?, 1, ?)`,
          )
          .run(
            envId,
            input.scope,
            this.studioDb.defaultAccountId,
            sealed.keyId,
            sealed.vaultPath,
            sealed.ciphertextSha256,
            sealed.plaintextBytes,
            now,
          );

        let artifactId: string;
        if (existingArtRow) {
          artifactId = existingArtRow["id"] as string;
        } else {
          artifactId = `art_${randomUUID()}`;
          const ttlDays = this.resolveScopePolicyRow(input.scope).defaultFreshnessDays;
          this.db
            .prepare(
              `INSERT INTO artifact(
                 id, scope, modality, canonical_key, canonical_url, title,
                 first_ingested_at, last_fetched_at, last_checked_at,
                 freshness_ttl_days, freshness_status, snapshot_format,
                 clean_room_tier, trust, current_item_id
               ) VALUES (?, ?, 'local_doc', ?, NULL, ?, ?, ?, ?, ?, 'fresh', 'markdown', 'owner_authored', ?, NULL)`,
            )
            .run(
              artifactId,
              input.scope,
              canonicalKey,
              safeTitle,
              now,
              now,
              now,
              ttlDays,
              effectiveTrust,
            );
        }

        const draftItemId = `itm_${randomUUID()}`;
        const textHash = sha256Hex(safeText);
        const meta = {
          draftState: "open",
          basedOnRevision: currentHeadRev,
          draftTitle: safeTitle,
          proposedBy: principal.id,
          whySaved: safeWhy,
          opId: input.opId,
          addedLines: lineDiff.addedLines,
          removedLines: lineDiff.removedLines,
        };
        this.db
          .prepare(
            `INSERT INTO item(
               id, scope, artifact_id, logical_id, revision, supersedes_id, branch_status,
               source, account_id, envelope_id, synthetic_key, id_quality, kind,
               author_raw, sent_at, ingested_at, text, context_header, text_hash,
               raw_ref, raw_sha256, parser_version, license_spdx, clean_room_tier, trust, metadata_json
             ) VALUES (?, ?, ?, ?, ?, NULL, 'draft', 'local_doc', ?, ?, ?, 'synthetic', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft_proposal', NULL, 'owner_authored', ?, ?)`,
          )
          .run(
            draftItemId,
            input.scope,
            artifactId,
            logicalId,
            nextRev,
            this.studioDb.defaultAccountId,
            envId,
            `${canonicalKey}:${itemKind}:${draftItemId}`,
            itemKind,
            principal.id,
            now,
            now,
            safeText,
            safeTitle,
            textHash,
            normPath,
            snapshotSha256,
            effectiveTrust,
            JSON.stringify(meta),
          );

        this.db
          .prepare(
            `INSERT INTO capture_event(
               id, scope, artifact_id, principal_id, op_id, raw_submitted_ref,
               why_saved, task_context, tags_json, agent, harness, model, host, captured_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            `cap_${randomUUID()}`,
            input.scope,
            artifactId,
            principal.id,
            input.opId,
            normPath,
            safeWhy,
            safeTaskCtx ?? null,
            safeTags === undefined ? null : JSON.stringify(safeTags),
            principal.provenance.agent,
            principal.provenance.harness,
            principal.provenance.model,
            principal.provenance.host,
            now,
          );

        const artifact = this.readArtifactById(artifactId) as Artifact;
        const diff = this.diffArtifactRevisions(principal, { artifactId }, { draftItemId });
        const draft: DocumentDraftSummary = {
          itemId: draftItemId,
          artifactId,
          scope: input.scope,
          path: normPath,
          canonicalKey,
          title: safeTitle,
          draftRevision: nextRev,
          basedOnRevision: currentHeadRev,
          currentHeadRevision: currentHeadRev,
          staleBase: false,
          proposedBy: principal.id,
          whySaved: safeWhy,
          createdAt: now,
          addedLines: diff.addedLines,
          removedLines: diff.removedLines,
        };
        return { artifact, draft, diff, secretsBlocked };
      });
    } catch (err) {
      for (const eid of createdEnvIds) {
        try {
          shredEnvelope(this.studioDb.vaultDir, eid);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
  }

  private mapDraftRow(r: Record<string, unknown>): DocumentDraftSummary | null {
    const scope = r["scope"] as string;
    const meta = this.parseItemMeta((r["metadata_json"] as string | null) ?? null);
    const canonicalKey = r["canonical_key"] as string;
    const path = docPathFromCanonicalKey(canonicalKey);
    const basedOnRevision =
      typeof meta["basedOnRevision"] === "number" ? meta["basedOnRevision"] : 0;
    const currentHeadRevision = Number(r["head_rev"] ?? 0);
    return {
      itemId: r["id"] as string,
      artifactId: r["artifact_id"] as string,
      scope,
      path,
      canonicalKey,
      title:
        typeof meta["draftTitle"] === "string"
          ? meta["draftTitle"]
          : ((r["artifact_title"] as string | null) ?? path ?? canonicalKey),
      draftRevision: Number(r["revision"]),
      basedOnRevision,
      currentHeadRevision,
      staleBase: basedOnRevision !== currentHeadRevision,
      proposedBy:
        typeof meta["proposedBy"] === "string"
          ? meta["proposedBy"]
          : ((r["author_raw"] as string | null) ?? "unknown"),
      whySaved: typeof meta["whySaved"] === "string" ? meta["whySaved"] : "",
      createdAt: Number(r["ingested_at"]),
      addedLines: typeof meta["addedLines"] === "number" ? meta["addedLines"] : 0,
      removedLines: typeof meta["removedLines"] === "number" ? meta["removedLines"] : 0,
    };
  }

  getOpenDraftOverview(principal: StudioPrincipal): {
    readonly count: number;
    readonly first?: DocumentDraftSummary | undefined;
  } {
    const scopes = this.requireReadableScopes(principal);
    if (scopes.length === 0) return { count: 0 };
    const ph = scopes.map(() => "?").join(", ");
    const visibleScopes: string[] = [];
    for (const s of scopes) {
      const effectiveMode = strictestCleanRoomMode([
        principal.cleanRoomMode,
        this.resolveScopePolicyRow(s).cleanRoomMode,
      ]);
      if (isCleanRoomVisible(effectiveMode, "owner_authored", "project_doc", true)) {
        visibleScopes.push(s);
      }
    }
    if (visibleScopes.length === 0) return { count: 0 };
    const vph = visibleScopes.map(() => "?").join(", ");
    const countRow = this.db
      .prepare(
        `SELECT COUNT(*) AS c
         FROM item i
         JOIN artifact a ON a.id = i.artifact_id
         WHERE i.scope IN (${vph})
           AND i.branch_status = 'draft'
           AND i.deleted_at IS NULL
           AND a.deleted_at IS NULL
           AND i.clean_room_tier = 'owner_authored'`,
      )
      .get(...visibleScopes) as { c: number };
    const count = Number(countRow.c);
    if (count === 0) {
      // Fall back to exact count if non-owner_authored drafts exist in visible scopes.
      const total = Number(
        (
          this.db
            .prepare(
              `SELECT COUNT(*) AS c FROM item i JOIN artifact a ON a.id = i.artifact_id
               WHERE i.scope IN (${ph}) AND i.branch_status = 'draft' AND i.deleted_at IS NULL AND a.deleted_at IS NULL`,
            )
            .get(...scopes) as { c: number }
        ).c,
      );
      if (total === 0) return { count: 0 };
      const all = this.listDocumentDrafts(principal, { scopes });
      return all.length > 0 ? { count: all.length, first: all[0] } : { count: 0 };
    }
    const firstRow = this.db
      .prepare(
        `SELECT i.*,
                a.canonical_key,
                a.title AS artifact_title,
                a.modality AS artifact_modality,
                (SELECT h.revision FROM item h
                 WHERE h.logical_id = i.logical_id AND h.branch_status = 'canonical' AND h.deleted_at IS NULL) AS head_rev
         FROM item i
         JOIN artifact a ON a.id = i.artifact_id
         WHERE i.scope IN (${vph})
           AND i.branch_status = 'draft'
           AND i.deleted_at IS NULL
           AND a.deleted_at IS NULL
           AND i.clean_room_tier = 'owner_authored'
         ORDER BY i.ingested_at DESC
         LIMIT 1`,
      )
      .get(...visibleScopes) as Record<string, unknown> | undefined;
    const mapped = firstRow ? this.mapDraftRow(firstRow) : undefined;
    return { count, ...(mapped ? { first: mapped } : {}) };
  }

  listDocumentDrafts(
    principal: StudioPrincipal,
    options?: {
      readonly scopes?: readonly string[] | undefined;
      readonly artifactId?: string | undefined;
    },
  ): DocumentDraftSummary[] {
    const scopes = this.requireReadableScopes(principal, options?.scopes);
    if (scopes.length === 0) return [];
    const ph = scopes.map(() => "?").join(", ");
    const params: string[] = [...scopes];
    let artSql = "";
    if (options?.artifactId) {
      artSql = "AND i.artifact_id = ?";
      params.push(options.artifactId);
    }
    const rows = this.db
      .prepare(
        `SELECT i.*,
                a.canonical_key,
                a.title AS artifact_title,
                a.modality AS artifact_modality,
                (SELECT h.revision FROM item h
                 WHERE h.logical_id = i.logical_id AND h.branch_status = 'canonical' AND h.deleted_at IS NULL) AS head_rev
         FROM item i
         JOIN artifact a ON a.id = i.artifact_id
         WHERE i.scope IN (${ph})
           AND i.branch_status = 'draft'
           AND i.deleted_at IS NULL
           AND a.deleted_at IS NULL
           ${artSql}
         ORDER BY i.ingested_at DESC
         LIMIT 100`,
      )
      .all(...params) as Record<string, unknown>[];

    const out: DocumentDraftSummary[] = [];
    for (const r of rows) {
      const scope = r["scope"] as string;
      const modality = r["artifact_modality"] as Modality;
      const kind = r["kind"] as ItemKind;
      const tier = ((r["clean_room_tier"] as CleanRoomTier | null) ?? "unknown") || "unknown";
      const effectiveMode = strictestCleanRoomMode([
        principal.cleanRoomMode,
        this.resolveScopePolicyRow(scope).cleanRoomMode,
      ]);
      const isRepoLike = modality === "github_repo" || modality === "local_doc";
      if (!isCleanRoomVisible(effectiveMode, tier, kind, isRepoLike)) continue;
      const mapped = this.mapDraftRow(r);
      if (mapped) out.push(mapped);
    }
    return out;
  }

  publishDocumentDraft(
    principal: StudioPrincipal,
    input: {
      readonly draftItemId: string;
      readonly expectedRevision?: number | undefined;
      readonly force?: boolean | undefined;
      readonly whySaved?: string | undefined;
      readonly opId?: string | undefined;
    },
  ): {
    readonly artifact: Artifact;
    readonly publishedRevision: number;
    readonly publishedItemId: string;
    readonly supersededItemId: string | null;
    readonly spanCount: number;
  } {
    // HN-01: check owner capability BEFORE any DB lookup so unowned/foreign IDs stay indistinguishable.
    if (principal.actorKind !== "human" || principal.trustCeiling !== "owner") {
      throw new ScopeDeniedError("own");
    }
    const now = this.clock.now();
    const createdEnvIds: string[] = [];

    try {
      return this.runImmediate(() => {
        const draftRow = this.db
          .prepare("SELECT * FROM item WHERE id = ?")
          .get(input.draftItemId) as Record<string, unknown> | undefined;
        if (!draftRow) throw new MemoryNotFoundError();
        const scope = draftRow["scope"] as string;
        if (!principal.owned.includes(scope)) throw new MemoryNotFoundError();
        if (draftRow["branch_status"] !== "draft" || draftRow["deleted_at"] !== null) {
          throw new OpConflictError();
        }
        const artifactId = draftRow["artifact_id"] as string | null;
        if (!artifactId) throw new MemoryNotFoundError();
        const artifactRow = this.db
          .prepare("SELECT * FROM artifact WHERE id = ? AND deleted_at IS NULL")
          .get(artifactId) as Record<string, unknown> | undefined;
        if (!artifactRow) throw new MemoryNotFoundError();

        const canonicalKey = artifactRow["canonical_key"] as string;
        this.assertNotPurging(scope, canonicalKey);
        const logicalId = draftRow["logical_id"] as string;
        const itemKind = draftRow["kind"] as ItemKind;
        const draftMeta = this.parseItemMeta((draftRow["metadata_json"] as string | null) ?? null);
        const basedOnRevision =
          typeof draftMeta["basedOnRevision"] === "number" ? draftMeta["basedOnRevision"] : 0;

        const currentHead = this.db
          .prepare(
            `SELECT id, revision FROM item
             WHERE logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
          )
          .get(logicalId) as { id: string; revision: number } | undefined;
        const currentHeadRev = currentHead?.revision ?? 0;

        if (input.expectedRevision !== undefined && currentHeadRev !== input.expectedRevision) {
          throw new OpConflictError();
        }
        if (basedOnRevision !== currentHeadRev && input.force !== true) {
          throw new OpConflictError();
        }

        const nextRev = this.nextRevision(logicalId);
        const publishWhy = assertValidWhySaved(
          scanAndRedactSecrets(
            input.whySaved ??
              (typeof draftMeta["whySaved"] === "string"
                ? draftMeta["whySaved"]
                : "Approved draft revision by owner"),
          ).redactedText,
        );
        const draftTitle =
          typeof draftMeta["draftTitle"] === "string"
            ? draftMeta["draftTitle"]
            : ((artifactRow["title"] as string | null) ?? canonicalKey);
        const draftText = (draftRow["text"] as string | null) ?? "";
        const opId = input.opId ?? `publish_${input.draftItemId}`;
        const publishedMeta = {
          publishedFromDraftId: input.draftItemId,
          proposedBy: draftMeta["proposedBy"] ?? draftRow["author_raw"] ?? null,
          approvedBy: principal.id,
          whySaved: publishWhy,
        };
        const retiredMeta = {
          ...draftMeta,
          draftState: "published",
          approvedBy: principal.id,
        };
        const committed = this.commitCanonicalRevision({
          principal,
          scope,
          artifactId,
          canonicalKey,
          modality: artifactRow["modality"] as Modality,
          itemKind,
          logicalId,
          currentHeadId: currentHead?.id ?? null,
          nextRev,
          title: draftTitle,
          text: draftText,
          rawRef: (draftRow["raw_ref"] as string) ?? canonicalKey,
          whySaved: publishWhy,
          parserVersion: "draft_publish",
          licenseSpdx: (draftRow["license_spdx"] as string | null) ?? null,
          cleanRoomTier: (draftRow["clean_room_tier"] as CleanRoomTier) ?? "owner_authored",
          trust: "owner",
          itemMeta: publishedMeta,
          opId,
          now,
          publishedAt: null,
          createdEnvIds,
          retireDraft: {
            draftItemId: input.draftItemId,
            retiredMeta,
          },
        });

        return {
          artifact: this.readArtifactById(artifactId) as Artifact,
          publishedRevision: nextRev,
          publishedItemId: committed.itemId,
          supersededItemId: currentHead?.id ?? null,
          spanCount: committed.spanCount,
        };
      });
    } catch (err) {
      for (const eid of createdEnvIds) {
        try {
          shredEnvelope(this.studioDb.vaultDir, eid);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
  }

  discardDocumentDraft(
    principal: StudioPrincipal,
    draftItemId: string,
  ): { readonly discarded: string; readonly artifactId: string; readonly scope: string } {
    const orphanEnvIds: string[] = [];
    let orphanDeleted = false;
    const result = this.runImmediate(() => {
      const row = this.db.prepare("SELECT * FROM item WHERE id = ?").get(draftItemId) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new MemoryNotFoundError();
      const scope = row["scope"] as string;
      const meta = this.parseItemMeta((row["metadata_json"] as string | null) ?? null);
      const isScopeOwner =
        principal.actorKind === "human" &&
        principal.trustCeiling === "owner" &&
        principal.owned.includes(scope);
      const isAuthor =
        meta["proposedBy"] === principal.id &&
        principal.readable.includes(scope) &&
        principal.writable.includes(scope);
      if (!isScopeOwner && !isAuthor) throw new MemoryNotFoundError();
      if (row["branch_status"] !== "draft" || row["deleted_at"] !== null) {
        throw new OpConflictError();
      }
      const now = this.clock.now();
      const nextMeta = { ...meta, draftState: "discarded", discardedBy: principal.id };
      this.db
        .prepare("UPDATE item SET deleted_at = ?, metadata_json = ? WHERE id = ?")
        .run(now, JSON.stringify(nextMeta), draftItemId);
      const artifactId = (row["artifact_id"] as string) ?? "";
      if (artifactId !== "") {
        const remaining = Number(
          (
            this.db
              .prepare(
                "SELECT COUNT(*) AS c FROM item WHERE artifact_id = ? AND deleted_at IS NULL",
              )
              .get(artifactId) as { c: number }
          ).c,
        );
        if (remaining === 0) {
          const envs = this.db
            .prepare(
              "SELECT DISTINCT envelope_id AS id FROM item WHERE artifact_id = ? AND envelope_id IS NOT NULL",
            )
            .all(artifactId) as { id: string }[];
          const gone = this.db
            .prepare("DELETE FROM artifact WHERE id = ? AND current_item_id IS NULL")
            .run(artifactId);
          if (gone.changes === 1) {
            orphanDeleted = true;
            orphanEnvIds.push(...envs.map((e) => e.id));
          }
        }
      }
      if (orphanDeleted) {
        this.recordAudit({
          actor: principal.id,
          action: "shred",
          scope,
          resultCount: orphanEnvIds.length,
          egress: false,
          detail: `discard_orphan_draft draft=${draftItemId} artifact=${artifactId}`,
        });
        this.recordSecurityEvent({
          actor: principal.id,
          eventType: "draft_orphan_discarded",
          scope,
          outcome: "shredded",
          detail: `artifact=${artifactId} draft=${draftItemId} envelopes=${orphanEnvIds.length}`,
        });
      } else {
        this.recordSecurityEvent({
          actor: principal.id,
          eventType: "draft_discarded",
          scope,
          outcome: "discarded",
          detail: `artifact=${artifactId} draft=${draftItemId}`,
        });
      }
      return {
        discarded: draftItemId,
        artifactId,
        scope,
      };
    });
    for (const envId of orphanEnvIds) {
      shredEnvelope(this.studioDb.vaultDir, envId);
      this.db
        .prepare("UPDATE vault_envelope SET shredded_at = ? WHERE id = ?")
        .run(this.clock.now(), envId);
    }
    if (orphanDeleted) {
      try {
        this.studioDb.walCheckpointTruncate();
      } catch {
        // concurrent reader may hold WAL mark; purge still guarantees full VACUUM+TRUNCATE
      }
    }
    return result;
  }

  rollbackArtifactRevision(
    principal: StudioPrincipal,
    input: {
      readonly artifactId?: string | undefined;
      readonly scope?: string | undefined;
      readonly docPath?: string | undefined;
      readonly toRevision: number;
      readonly whySaved: string;
      readonly expectedRevision?: number | undefined;
      readonly opId?: string | undefined;
    },
  ): {
    readonly artifact: Artifact;
    readonly newRevision: number;
    readonly restoredFromRevision: number;
    readonly itemId: string;
  } {
    // HN-01: check owner capability BEFORE lookup.
    if (principal.actorKind !== "human" || principal.trustCeiling !== "owner") {
      throw new ScopeDeniedError("own");
    }
    if (!Number.isInteger(input.toRevision) || input.toRevision < 1) {
      throw new RangeError("toRevision must be a positive integer");
    }
    const whySaved = assertValidWhySaved(scanAndRedactSecrets(input.whySaved).redactedText);
    const now = this.clock.now();
    const createdEnvIds: string[] = [];

    try {
      return this.runImmediate(() => {
        const artifact = this.resolveReadableArtifact(principal, input, principal.owned);
        if (!artifact.canonicalKey.startsWith("doc:")) {
          throw new RangeError("rollback is only supported for living documents");
        }
        this.assertNotPurging(artifact.scope, artifact.canonicalKey);
        const { itemKind, logicalId } = this.primaryLogicalIdForArtifact(artifact);

        const targetRow = this.db
          .prepare(
            `SELECT * FROM item
             WHERE artifact_id = ? AND logical_id = ? AND revision = ?
               AND branch_status IN ('canonical', 'superseded_branch') AND deleted_at IS NULL`,
          )
          .get(artifact.id, logicalId, input.toRevision) as Record<string, unknown> | undefined;
        if (!targetRow) throw new MemoryNotFoundError();

        const currentHead = this.db
          .prepare(
            `SELECT id, revision FROM item
             WHERE logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL`,
          )
          .get(logicalId) as { id: string; revision: number } | undefined;
        const currentHeadRev = currentHead?.revision ?? 0;

        if (input.expectedRevision !== undefined && currentHeadRev !== input.expectedRevision) {
          throw new OpConflictError();
        }
        if (currentHeadRev === input.toRevision) {
          throw new OpConflictError();
        }

        const nextRev = this.nextRevision(logicalId);
        const restoredText = (targetRow["text"] as string | null) ?? "";
        const restoredTitle =
          (targetRow["context_header"] as string | null) ??
          artifact.title ??
          docPathFromCanonicalKey(artifact.canonicalKey) ??
          artifact.canonicalKey;
        const restoredTrust = (targetRow["trust"] as Trust) ?? artifact.trust;
        const opId = input.opId ?? `rollback_${artifact.id}_${nextRev}`;
        const meta = {
          rolledBackToRevision: input.toRevision,
          rolledBackFromRevision: currentHead?.revision ?? null,
          whySaved,
          approvedBy: principal.id,
        };
        const committed = this.commitCanonicalRevision({
          principal,
          scope: artifact.scope,
          artifactId: artifact.id,
          canonicalKey: artifact.canonicalKey,
          modality: artifact.modality,
          itemKind,
          logicalId,
          currentHeadId: currentHead?.id ?? null,
          nextRev,
          title: restoredTitle,
          text: restoredText,
          rawRef: (targetRow["raw_ref"] as string) ?? artifact.canonicalKey,
          whySaved,
          parserVersion: "rollback",
          licenseSpdx: (targetRow["license_spdx"] as string | null) ?? null,
          cleanRoomTier: (targetRow["clean_room_tier"] as CleanRoomTier) ?? artifact.cleanRoomTier,
          trust: restoredTrust,
          itemMeta: meta,
          opId,
          now,
          publishedAt: resolveExplicitItemSourceDate(
            (targetRow["sent_at"] as number | null) ?? null,
            targetRow["ingested_at"] as number,
            (targetRow["metadata_json"] as string | null) ?? null,
          ),
          createdEnvIds,
        });

        return {
          artifact: this.readArtifactById(artifact.id) as Artifact,
          newRevision: nextRev,
          restoredFromRevision: input.toRevision,
          itemId: committed.itemId,
        };
      });
    } catch (err) {
      for (const eid of createdEnvIds) {
        try {
          shredEnvelope(this.studioDb.vaultDir, eid);
        } catch {
          // ignore cleanup failure
        }
      }
      throw err;
    }
  }
}
