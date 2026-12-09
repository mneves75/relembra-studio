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
  sliceUtf8,
  systemClock,
  type Trust,
} from "relembra";
import { redactUrlSecrets } from "../security/canonicalize.js";
import {
  isCleanRoomVisible,
  resolveSpdxAndTier,
  strictestCleanRoomMode,
} from "../security/policy.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import { openEnvelope, sealEnvelope, shredEnvelope } from "../security/vault.js";
import {
  consumeAttachmentTicketState,
  initialAttachmentTicketState,
} from "../state/attachment-ticket.js";
import { initialCryptoPurgeState, transitionCryptoPurge } from "../state/crypto-purge.js";
import {
  initialDossierFreshnessState,
  transitionDossierFreshness,
} from "../state/dossier-freshness.js";
import {
  type Artifact,
  type AttachmentTicketRecord,
  type AuditReadEntry,
  type CaptureEvent,
  type CemeteryStat,
  type CleanRoomMode,
  type CleanRoomTier,
  type ComparisonCellInput,
  type ComparisonMatrixRecord,
  type DescribeResult,
  type DossierClaimInput,
  type DossierRecord,
  type FreshnessStatus,
  type IngestJob,
  type ItemKind,
  type Modality,
  type PurgePlan,
  type PurgeReceipt,
  type ScopeDescribeSummary,
  type ScopePolicy,
  type SearchResult,
  SemanticUnavailableError,
  type SessionLogSummary,
  type SessionRole,
  type SessionSearchHit,
  type SessionSearchResult,
  type SessionTurnInput,
  type SessionTurnRecord,
  type SetScopePolicyInput,
  type SnapshotFormat,
  type SpanHit,
  type StudioPrincipal,
} from "../types.js";
import { type BuiltSpan, chunkStructuredMarkdown, formatMmSs, sha256Hex } from "./chunker.js";
import {
  buildSafeFtsQuery,
  escapeXmlEvidence,
  type StudioDatabase,
  tokenizeSearchQuery,
  utf8Bytes,
} from "./database.js";
import { indexSpanRow } from "./term-index.js";

const TRUST_RANK: Readonly<Record<Trust, number>> = { untrusted: 0, agent: 1, owner: 2 };
const K1 = 1.2;
const B = 0.75;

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
  readonly defaultEgressFilter?: EgressFilter | undefined;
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

export class StudioHub {
  readonly db: StudioDatabase["db"];
  readonly relembra: Relembra<StudioPrincipal>;
  private readonly studioDb: StudioDatabase;
  private readonly clock: Clock;
  private readonly defaultEgress: EgressFilter;

  constructor(options: StudioHubOptions) {
    this.studioDb = options.studioDb;
    this.db = options.studioDb.db;
    this.clock = options.clock ?? systemClock;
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
    const row = this.db.prepare("SELECT * FROM scope_policy WHERE scope = ?").get(scope) as
      | Record<string, unknown>
      | undefined;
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
    const rows = this.db.prepare("SELECT scope FROM scope_policy ORDER BY scope ASC").all() as {
      scope: string;
    }[];
    const scopes = new Set<string>([
      ...allowed,
      ...rows.map((r) => r.scope).filter((s) => allowed.has(s)),
    ]);
    return [...scopes].sort().map((s) => this.resolveScopePolicyRow(s));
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

    return this.resolveScopePolicyRow(input.scope);
  }

  recordAudit(entry: {
    readonly actor: string;
    readonly action: string;
    readonly scope: string;
    readonly queryHash?: string | null | undefined;
    readonly resultCount?: number | null | undefined;
    readonly egress?: boolean | undefined;
    readonly detail?: string | null | undefined;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_read(id, at, actor, action, scope, query_hash, result_count, egress, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `aud_${randomUUID()}`,
        this.clock.now(),
        entry.actor,
        entry.action,
        entry.scope,
        entry.queryHash ?? null,
        entry.resultCount ?? null,
        entry.egress ? 1 : 0,
        entry.detail ?? null,
      );
  }

  listAuditReads(principal: StudioPrincipal, limit = 100): AuditReadEntry[] {
    const scopes = [...new Set([...principal.readable, ...principal.owned])];
    if (scopes.length === 0) return [];
    const ph = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM audit_read WHERE scope IN (${ph}) ORDER BY at DESC LIMIT ?`)
      .all(...scopes, limit) as Record<string, unknown>[];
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

  ingestExtractedArtifact(
    principal: StudioPrincipal,
    input: IngestExtractedArtifactInput,
  ): {
    readonly artifact: Artifact;
    readonly captureEvent: CaptureEvent;
    readonly deduped: boolean;
    readonly revision: number;
    readonly secretsBlocked: number;
    readonly spanCount: number;
  } {
    this.requireWritableScope(principal, input.scope);
    const whySaved = assertValidWhySaved(input.whySaved);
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
          return {
            artifact: existingArt,
            captureEvent: this.mapCaptureEvent(existingOp),
            deduped: true,
            revision: 1,
            secretsBlocked: 0,
            spanCount: 0,
          };
        }

        const existingArtifactRow = this.db
          .prepare(
            "SELECT * FROM artifact WHERE scope = ? AND canonical_key = ? AND deleted_at IS NULL",
          )
          .get(input.scope, input.canonicalKey) as Record<string, unknown> | undefined;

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
            input.tags === undefined ? null : JSON.stringify(input.tags),
            principal.provenance.agent,
            principal.provenance.harness,
            principal.provenance.model,
            principal.provenance.host,
            now,
          );

        let maxRevision = 1;
        let totalSpans = 0;
        let primaryItemId: string | null = null;

        for (const subItem of cleanedItems) {
          const logicalId = `${input.scope}::${input.canonicalKey}::${subItem.itemKind}`;
          const prevItem = this.db
            .prepare(
              `SELECT id, revision FROM item
             WHERE logical_id = ? AND branch_status = 'canonical' AND deleted_at IS NULL
             ORDER BY revision DESC LIMIT 1`,
            )
            .get(logicalId) as { id: string; revision: number } | undefined;

          const nextRevision = prevItem ? prevItem.revision + 1 : 1;
          if (nextRevision > maxRevision) maxRevision = nextRevision;

          if (prevItem) {
            this.db
              .prepare("UPDATE item SET branch_status = 'superseded_branch' WHERE id = ?")
              .run(prevItem.id);
          }

          const itemId = `itm_${randomUUID()}`;
          if (primaryItemId === null) primaryItemId = itemId;
          const itemTextHash = sha256Hex(subItem.text);
          this.db
            .prepare(
              `INSERT INTO item(
               id, scope, artifact_id, logical_id, revision, supersedes_id, branch_status,
               source, account_id, envelope_id, synthetic_key, id_quality, kind,
               author_raw, source_url, git_commit_sha, sent_at, ingested_at,
               text, context_header, text_hash, raw_ref, raw_sha256, parser_version,
               license_spdx, clean_room_tier, trust
             ) VALUES (?, ?, ?, ?, ?, ?, 'canonical', ?, ?, ?, ?, 'synthetic', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              itemId,
              input.scope,
              artifactId,
              logicalId,
              nextRevision,
              prevItem ? prevItem.id : null,
              input.modality,
              this.studioDb.defaultAccountId,
              envelopeId,
              `${input.canonicalKey}:${subItem.itemKind}:${itemId}`,
              subItem.itemKind,
              safeAuthor ?? null,
              input.canonicalUrl ?? null,
              input.repoCommitSha ?? null,
              input.publishedAt ?? now,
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
            const spanInfo = insertSpan.run(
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
            indexSpanRow(this.db, {
              spanSeq: Number(spanInfo.lastInsertRowid),
              spanId,
              scope: input.scope,
              artifactId,
              itemId,
              contextHeader: sp.contextHeader,
              text: sp.text,
              modality: input.modality,
              itemKind: subItem.itemKind,
              cleanRoomTier,
              freshnessStatus: "fresh",
              branchStatus: "canonical",
              ingestedAt: now,
            });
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
                 last_fetched_at = ?, last_checked_at = ?, freshness_status = 'fresh',
                 http_status = COALESCE(?, http_status),
                 http_etag = COALESCE(?, http_etag),
                 http_last_modified = COALESCE(?, http_last_modified),
                 snapshot_envelope_id = COALESCE(?, snapshot_envelope_id),
                 snapshot_sha256 = COALESCE(?, snapshot_sha256),
                 snapshot_format = COALESCE(?, snapshot_format),
                 repo_commit_sha = COALESCE(?, repo_commit_sha),
                 license_spdx = ?, clean_room_tier = ?,
                 current_item_id = COALESCE(?, current_item_id)
             WHERE id = ?`,
            )
            .run(
              safeTitle,
              safeAuthor ?? null,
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
        return {
          artifact,
          captureEvent: this.mapCaptureEvent(capRow),
          deduped: false,
          revision: maxRevision,
          secretsBlocked,
          spanCount: totalSpans,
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

  listArtifacts(
    principal: StudioPrincipal,
    options?: {
      readonly scopes?: readonly string[] | undefined;
      readonly limit?: number | undefined;
    },
  ): Artifact[] {
    const scopes = this.requireReadableScopes(principal, options?.scopes);
    if (scopes.length === 0) return [];
    const ph = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM artifact WHERE scope IN (${ph}) AND deleted_at IS NULL ORDER BY first_ingested_at DESC LIMIT ?`,
      )
      .all(...scopes, options?.limit ?? 100) as Record<string, unknown>[];
    return rows.map((r) => this.mapArtifact(r));
  }

  listJobs(principal: StudioPrincipal, limit = 100): IngestJob[] {
    const scopes = this.requireReadableScopes(principal);
    if (scopes.length === 0) return [];
    const ph = scopes.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM ingest_job WHERE scope IN (${ph}) ORDER BY updated_at DESC LIMIT ?`)
      .all(...scopes, limit) as Record<string, unknown>[];
    return rows.map((r) => ({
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
    }));
  }

  async search(principal: StudioPrincipal, input: SearchQueryInput): Promise<SearchResult> {
    const scopes = this.requireReadableScopes(principal, input.scopes);
    const scopeModes = scopes.map((s) => this.resolveScopePolicyRow(s).cleanRoomMode);
    const effectiveMode = strictestCleanRoomMode([
      principal.cleanRoomMode,
      ...scopeModes,
      ...(input.cleanRoomMode === undefined ? [] : [input.cleanRoomMode]),
    ]);

    if (input.mode === "semantic") {
      throw new SemanticUnavailableError("semantic_unavailable: no local Embedder is configured");
    }

    const queryTokens = tokenizeSearchQuery(input.query);
    if (scopes.length === 0 || queryTokens.length === 0) {
      return {
        query: input.query,
        scopes,
        effectiveCleanRoomMode: effectiveMode,
        abstained: true,
        abstainReason: "empty_query",
        hits: [],
        nearMisses: [],
      };
    }

    const limit = input.limit ?? 10;
    const maxPerArtifact = input.maxPerArtifact ?? 2;
    const minScore = input.minScore ?? 0;

    const phScopes = scopes.map(() => "?").join(", ");
    const cleanRoomMetaSql =
      effectiveMode === "unrestricted"
        ? "1=1"
        : effectiveMode === "standard"
          ? "(m.modality NOT IN ('github_repo','local_doc') OR m.clean_room_tier IN ('permissive','weak_copyleft','strong_copyleft','owner_authored'))"
          : "(m.modality NOT IN ('github_repo','local_doc') OR m.clean_room_tier IN ('permissive','owner_authored') OR (m.clean_room_tier IN ('weak_copyleft','strong_copyleft') AND m.item_kind = 'github_release'))";

    let aggRow: { n: number; sum_dl: number };
    const postingParams: (string | number)[] = [...scopes];
    let postingFilterSql: string;
    if (input.asOf !== undefined) {
      const asOfParams: (string | number)[] = [...scopes, input.asOf, input.asOf];
      let extraSql = "";
      if (input.modality !== undefined) {
        extraSql += " AND m.modality = ?";
        asOfParams.push(input.modality);
      }
      if (input.freshness === "fresh_only") {
        extraSql += " AND m.freshness_status = 'fresh'";
      }
      const asOfJoin = `
        FROM span_doc_meta m
        JOIN item i ON i.id = m.item_id
        WHERE m.scope IN (${phScopes})
          AND m.is_deleted = 0
          AND i.ingested_at <= ?
          AND i.revision = (
            SELECT MAX(i2.revision) FROM item i2
            WHERE i2.logical_id = i.logical_id AND i2.deleted_at IS NULL AND i2.ingested_at <= ?
          )${extraSql} AND ${cleanRoomMetaSql}`;
      aggRow = this.db
        .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(m.dl), 0) AS sum_dl ${asOfJoin}`)
        .get(...asOfParams) as { n: number; sum_dl: number };
      postingFilterSql = `p.scope IN (${phScopes}) AND m.scope IN (${phScopes}) AND m.is_deleted = 0 AND i.ingested_at <= ? AND i.revision = (SELECT MAX(i2.revision) FROM item i2 WHERE i2.logical_id = i.logical_id AND i2.deleted_at IS NULL AND i2.ingested_at <= ?)${extraSql} AND ${cleanRoomMetaSql}`;
      postingParams.push(...asOfParams);
    } else {
      const metaParams: (string | number)[] = [...scopes];
      let metaWhere = `m.scope IN (${phScopes}) AND m.is_deleted = 0 AND m.branch_status = 'canonical'`;
      if (input.modality !== undefined) {
        metaWhere += " AND m.modality = ?";
        metaParams.push(input.modality);
      }
      if (input.freshness === "fresh_only") {
        metaWhere += " AND m.freshness_status = 'fresh'";
      }
      metaWhere += ` AND ${cleanRoomMetaSql}`;
      aggRow = this.db
        .prepare(
          `SELECT COUNT(*) AS n, COALESCE(SUM(m.dl), 0) AS sum_dl FROM span_doc_meta m WHERE ${metaWhere}`,
        )
        .get(...metaParams) as { n: number; sum_dl: number };
      postingFilterSql = `p.scope IN (${phScopes}) AND ${metaWhere}`;
      postingParams.push(...metaParams);
    }

    if (aggRow.n === 0) {
      this.recordAudit({
        actor: principal.id,
        action: "search",
        scope: scopes[0] as string,
        queryHash: sha256Hex(input.query),
        resultCount: 0,
      });
      return {
        query: input.query,
        scopes,
        effectiveCleanRoomMode: effectiveMode,
        abstained: true,
        abstainReason: "no_candidates",
        hits: [],
        nearMisses: [],
      };
    }

    const queryParsed = queryTokens.map((t) => {
      const dt = documentTerms(t);
      const exact = [...dt.exact.keys()][0] ?? t.toLowerCase();
      const stem = [...dt.stems.keys()][0] ?? exact;
      return { exact, stem };
    });

    const uniqueExact = [...new Set(queryParsed.map((q) => q.exact))];
    const uniqueStem = [...new Set(queryParsed.map((q) => q.stem))];
    const uniqueExactSet = new Set(uniqueExact);
    const uniqueStemSet = new Set(uniqueStem);
    const termPreds: string[] = [];
    const termParams: string[] = [];
    if (uniqueExact.length > 0) {
      termPreds.push(
        `(p.kind IN ('e','b') AND p.term IN (${uniqueExact.map(() => "?").join(", ")}))`,
      );
      termParams.push(...uniqueExact);
    }
    if (uniqueStem.length > 0) {
      termPreds.push(
        `(p.kind IN ('s','b') AND p.term IN (${uniqueStem.map(() => "?").join(", ")}))`,
      );
      termParams.push(...uniqueStem);
    }

    const fromPostings =
      input.asOf !== undefined
        ? "FROM span_term_posting p JOIN span_doc_meta m ON m.span_seq = p.span_seq JOIN item i ON i.id = m.item_id"
        : "FROM span_term_posting p JOIN span_doc_meta m ON m.span_seq = p.span_seq";

    const postingRows =
      termPreds.length === 0
        ? []
        : (this.db
            .prepare(
              `SELECT m.span_id, m.artifact_id, m.dl, p.kind, p.term, p.tf
               ${fromPostings}
               WHERE ${postingFilterSql}
                 AND (${termPreds.join(" OR ")})`,
            )
            .all(...postingParams, ...termParams) as {
            span_id: string;
            artifact_id: string;
            dl: number;
            kind: "e" | "s" | "b";
            term: string;
            tf: number;
          }[]);

    interface PostingDoc {
      readonly spanId: string;
      readonly artifactId: string;
      readonly dl: number;
      readonly exact: Map<string, number>;
      readonly stems: Map<string, number>;
    }
    const matchedDocs = new Map<string, PostingDoc>();
    const dfExact = new Map<string, number>();
    const dfStem = new Map<string, number>();

    for (const pr of postingRows) {
      let doc = matchedDocs.get(pr.span_id);
      if (!doc) {
        doc = {
          spanId: pr.span_id,
          artifactId: pr.artifact_id,
          dl: pr.dl,
          exact: new Map<string, number>(),
          stems: new Map<string, number>(),
        };
        matchedDocs.set(pr.span_id, doc);
      }
      if ((pr.kind === "e" || pr.kind === "b") && uniqueExactSet.has(pr.term)) {
        doc.exact.set(pr.term, pr.tf);
        dfExact.set(pr.term, (dfExact.get(pr.term) ?? 0) + 1);
      }
      if ((pr.kind === "s" || pr.kind === "b") && uniqueStemSet.has(pr.term)) {
        doc.stems.set(pr.term, pr.tf);
        dfStem.set(pr.term, (dfStem.get(pr.term) ?? 0) + 1);
      }
    }

    const n = aggRow.n;
    const avgdl = aggRow.sum_dl / n;
    const idfExact = queryParsed.map((q) => {
      const df = dfExact.get(q.exact) ?? 0;
      return Math.log(1 + (n - df + 0.5) / (df + 0.5));
    });
    const idfStem = queryParsed.map((q) => {
      const df = dfStem.get(q.stem) ?? 0;
      return Math.log(1 + (n - df + 0.5) / (df + 0.5));
    });

    interface RankedCandidate {
      readonly spanId: string;
      readonly artifactId: string;
      readonly score: number;
    }
    const ranked: RankedCandidate[] = [];
    for (const d of matchedDocs.values()) {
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
      ranked.push({ spanId: d.spanId, artifactId: d.artifactId, score: s });
    }
    ranked.sort((a, b) => b.score - a.score || (a.spanId < b.spanId ? -1 : 1));

    const passingRanked = ranked.filter((h) => h.score > minScore && h.score > 0);
    const chosenRanked: RankedCandidate[] = [];
    const perArt = new Map<string, number>();
    for (const h of passingRanked) {
      const cnt = perArt.get(h.artifactId) ?? 0;
      if (cnt >= maxPerArtifact) continue;
      perArt.set(h.artifactId, cnt + 1);
      chosenRanked.push(h);
      if (chosenRanked.length >= limit) break;
    }

    const nearMissRanked = chosenRanked.length === 0 ? ranked.slice(0, 3) : [];
    const toHydrate = chosenRanked.length > 0 ? chosenRanked : nearMissRanked;

    const hydratedMap = new Map<string, Record<string, unknown>>();
    if (toHydrate.length > 0) {
      const winPh = toHydrate.map(() => "?").join(", ");
      const tierExprHyd =
        "CASE WHEN i.clean_room_tier <> 'unknown' THEN i.clean_room_tier ELSE COALESCE(a.clean_room_tier, 'unknown') END";
      const winRows = this.db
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
             a.repo_full_name,
             a.repo_commit_sha,
             COALESCE(i.license_spdx, a.license_spdx) AS license_spdx,
             ${tierExprHyd} AS clean_room_tier,
             a.freshness_status,
             i.trust,
             i.revision,
             s.ordinal,
             s.section_path,
             s.page_number,
             s.time_start_ms,
             s.time_end_ms,
             s.file_path,
             s.symbol_name,
             s.keyframe_attachment_id,
             s.text
           FROM span s
           JOIN item i ON i.id = s.item_id AND i.scope = s.scope
           JOIN artifact a ON a.id = i.artifact_id AND a.scope = s.scope
           WHERE s.id IN (${winPh})`,
        )
        .all(...toHydrate.map((c) => c.spanId)) as Record<string, unknown>[];
      for (const r of winRows) hydratedMap.set(r["span_id"] as string, r);
    }

    const toSpanHit = (c: RankedCandidate): SpanHit | null => {
      const row = hydratedMap.get(c.spanId);
      if (!row) return null;
      return {
        spanId: c.spanId,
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
        score: c.score,
      };
    };

    const hits = chosenRanked.map(toSpanHit).filter((h): h is SpanHit => h !== null);
    const nearMisses =
      hits.length === 0
        ? nearMissRanked.map(toSpanHit).filter((h): h is SpanHit => h !== null)
        : [];
    const now = this.clock.now();
    const usedArtifacts = new Set<string>();
    for (const h of hits) {
      if (!usedArtifacts.has(h.artifactId)) {
        usedArtifacts.add(h.artifactId);
        this.db
          .prepare(
            "INSERT INTO artifact_usage(id, scope, artifact_id, action, actor_kind, at) VALUES (?, ?, ?, 'search_hit', ?, ?)",
          )
          .run(`use_${randomUUID()}`, h.scope, h.artifactId, principal.actorKind, now);
      }
    }

    this.recordAudit({
      actor: principal.id,
      action: "search",
      scope: scopes[0] as string,
      queryHash: sha256Hex(input.query),
      resultCount: hits.length,
    });

    if (hits.length === 0) {
      const topScored = ranked[0];
      return {
        query: input.query,
        scopes,
        effectiveCleanRoomMode: effectiveMode,
        abstained: true,
        abstainReason:
          topScored !== undefined && topScored.score > 0 ? "below_min_score" : "no_matches",
        hits: [],
        nearMisses,
      };
    }

    return {
      query: input.query,
      scopes,
      effectiveCleanRoomMode: effectiveMode,
      abstained: false,
      hits,
      nearMisses: [],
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
    const lines = hits.map(
      (h) =>
        `<evidence span="${escapeXmlEvidence(h.spanId)}" artifact="${escapeXmlEvidence(h.artifactId)}" scope="${escapeXmlEvidence(h.scope)}" trust="${escapeXmlEvidence(h.trust)}" freshness="${escapeXmlEvidence(h.freshnessStatus)}" tier="${escapeXmlEvidence(h.cleanRoomTier)}" cite="${escapeXmlEvidence(h.citation)}">${escapeXmlEvidence(h.text)}</evidence>`,
    );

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
        `SELECT s.*, i.kind AS item_kind, i.revision, i.trust, i.clean_room_tier AS item_clean_room_tier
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
      const itemTier = (r["item_clean_room_tier"] as CleanRoomTier | undefined) ?? "unknown";
      const effectiveTier = itemTier !== "unknown" ? itemTier : artifact.cleanRoomTier;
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
        repoCommitSha: artifact.repoCommitSha,
        licenseSpdx: artifact.licenseSpdx,
        cleanRoomTier: artifact.cleanRoomTier,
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
          repoCommitSha: artifact.repoCommitSha,
          filePath: (r["file_path"] as string | null) ?? null,
          symbolName: (r["symbol_name"] as string | null) ?? null,
        }),
        text: r["text"] as string,
        score: 1,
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

  consumeAttachmentTicket(
    principalId: string,
    ticketId: string,
  ): { readonly mime: string; readonly filename: string; readonly bytes: Buffer } | undefined {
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
           RETURNING attachment_id, scope`,
        )
        .get(now, ticketId, principalId, now) as
        | { attachment_id: string; scope: string }
        | undefined;
      if (!updated) return undefined;
      consumeAttachmentTicketState(initialAttachmentTicketState(), {
        ownerMatches: true,
        expired: false,
      });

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
      const existing = this.db
        .prepare("SELECT id FROM dossier WHERE scope = ? AND slug = ?")
        .get(input.scope, input.slug) as { id: string } | undefined;

      const dossierMachine = transitionDossierFreshness(
        existing
          ? { ...initialDossierFreshnessState(), status: "stale" }
          : initialDossierFreshnessState(),
        "StartRebuild",
      );
      const dossierId = existing ? existing.id : `dos_${randomUUID()}`;
      if (existing) {
        this.db.prepare("DELETE FROM dossier_claim WHERE dossier_id = ?").run(dossierId);
        this.db
          .prepare(
            `UPDATE dossier
             SET title = ?, topic_kind = ?, status = ?, stale_reason = NULL,
                 body_markdown = ?, compiled_at = ?, compiler_model = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.title,
            input.topicKind,
            dossierMachine.status,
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
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rev3.1', ?)`,
          )
          .run(
            dossierId,
            input.scope,
            input.slug,
            input.title,
            input.topicKind,
            dossierMachine.status,
            input.bodyMarkdown,
            now,
            input.compilerModel ?? principal.provenance.model,
            now,
          );
      }

      for (let i = 0; i < input.claims.length; i++) {
        const claim = input.claims[i] as DossierClaimInput;
        if (claim.sources.length === 0) {
          throw new RangeError("every dossier claim requires at least one immutable span source");
        }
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
          const itemRow = this.db
            .prepare("SELECT revision, artifact_id FROM item WHERE id = ? AND scope = ?")
            .get(src.itemId, input.scope) as
            | { revision: number; artifact_id: string | null }
            | undefined;
          if (!itemRow) throw new ScopeDeniedError("write");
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

      const finalDossier = transitionDossierFreshness(dossierMachine, "FinishRebuild");
      this.db
        .prepare("UPDATE dossier SET status = ?, updated_at = ? WHERE id = ?")
        .run(finalDossier.status, now, dossierId);
      this.recordAudit({
        actor: principal.id,
        action: "dossier_compile",
        scope: input.scope,
        resultCount: input.claims.length,
        detail: input.slug,
      });

      return this.getDossierById(principal, dossierId) as DossierRecord;
    });
  }

  getDossierById(
    principal: StudioPrincipal,
    idOrSlug: string,
    scope?: string,
  ): DossierRecord | undefined {
    const row = (
      scope !== undefined
        ? this.db
            .prepare("SELECT * FROM dossier WHERE scope = ? AND (id = ? OR slug = ?)")
            .get(scope, idOrSlug, idOrSlug)
        : this.db.prepare("SELECT * FROM dossier WHERE id = ? OR slug = ?").get(idOrSlug, idOrSlug)
    ) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const dScope = row["scope"] as string;
    if (!principal.readable.includes(dScope)) throw new ScopeDeniedError("read");

    const claimRows = this.db
      .prepare("SELECT * FROM dossier_claim WHERE dossier_id = ? ORDER BY ordinal ASC")
      .all(row["id"] as string) as Record<string, unknown>[];

    const claims = claimRows.map((c) => {
      const sources = (
        this.db
          .prepare(
            "SELECT item_id, span_id, source_revision FROM dossier_claim_source WHERE claim_id = ?",
          )
          .all(c["id"] as string) as { item_id: string; span_id: string; source_revision: number }[]
      ).map((s) => ({
        itemId: s.item_id,
        spanId: s.span_id,
        sourceRevision: s.source_revision,
      }));
      return {
        id: c["id"] as string,
        ordinal: c["ordinal"] as number,
        claimText: c["claim_text"] as string,
        claimStatus: c["claim_status"] as DossierRecord["claims"][number]["claimStatus"],
        confidence: c["confidence"] as number,
        sources,
      };
    });

    return {
      id: row["id"] as string,
      scope: dScope,
      slug: row["slug"] as string,
      title: row["title"] as string,
      topicKind: row["topic_kind"] as DossierRecord["topicKind"],
      status: row["status"] as DossierRecord["status"],
      staleReason: (row["stale_reason"] as string | null) ?? null,
      bodyMarkdown: row["body_markdown"] as string,
      compiledAt: row["compiled_at"] as number,
      updatedAt: row["updated_at"] as number,
      claims,
    };
  }

  listDossiers(principal: StudioPrincipal, scopes?: readonly string[]): DossierRecord[] {
    const allowed = this.requireReadableScopes(principal, scopes);
    if (allowed.length === 0) return [];
    const ph = allowed.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT id FROM dossier WHERE scope IN (${ph}) ORDER BY updated_at DESC`)
      .all(...allowed) as { id: string }[];
    return rows.map((r) => this.getDossierById(principal, r.id) as DossierRecord);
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

      return this.getComparisonMatrix(principal, matrixId) as ComparisonMatrixRecord;
    });
  }

  getComparisonMatrix(
    principal: StudioPrincipal,
    idOrSlug: string,
  ): ComparisonMatrixRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM comparison_matrix WHERE id = ? OR slug = ?")
      .get(idOrSlug, idOrSlug) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const mScope = row["scope"] as string;
    if (!principal.readable.includes(mScope)) throw new ScopeDeniedError("read");

    const cellRows = this.db
      .prepare("SELECT * FROM comparison_cell WHERE matrix_id = ?")
      .all(row["id"] as string) as Record<string, unknown>[];

    return {
      id: row["id"] as string,
      scope: mScope,
      slug: row["slug"] as string,
      title: row["title"] as string,
      status: row["status"] as ComparisonMatrixRecord["status"],
      staleReason: (row["stale_reason"] as string | null) ?? null,
      criteria: JSON.parse(row["criteria_json"] as string) as string[],
      createdAt: row["created_at"] as number,
      updatedAt: row["updated_at"] as number,
      cells: cellRows.map((c) => ({
        id: c["id"] as string,
        artifactId: c["artifact_id"] as string,
        criterionKey: c["criterion_key"] as string,
        valueText: c["value_text"] as string,
        verdictStatus: c[
          "verdict_status"
        ] as ComparisonMatrixRecord["cells"][number]["verdictStatus"],
        itemId: (c["item_id"] as string | null) ?? null,
        spanId: (c["span_id"] as string | null) ?? null,
      })),
    };
  }

  listComparisonMatrices(
    principal: StudioPrincipal,
    scopes?: readonly string[],
  ): ComparisonMatrixRecord[] {
    const allowed = this.requireReadableScopes(principal, scopes);
    if (allowed.length === 0) return [];
    const ph = allowed.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT id FROM comparison_matrix WHERE scope IN (${ph}) ORDER BY updated_at DESC`)
      .all(...allowed) as { id: string }[];
    return rows.map((r) => this.getComparisonMatrix(principal, r.id) as ComparisonMatrixRecord);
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
      const subjName = (input.subjectName ?? "knowledge-fact").trim() || "knowledge-fact";
      const factId = `fct_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO fact(
             id, scope, subject_name, predicate, object_text, asserted_at, ingested_at,
             confidence, status, source_item_id, source_span_id, created_at
           ) VALUES (?, ?, ?, 'curated_fact', ?, ?, ?, 0.9, 'proposed', ?, ?, ?)`,
        )
        .run(factId, input.scope, subjName, trimmed, now, now, input.itemId, input.spanId, now);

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

  listProposedFacts(principal: StudioPrincipal, scopes?: readonly string[]): ProposedFactRow[] {
    const allowed = this.requireReadableScopes(principal, scopes);
    if (allowed.length === 0) return [];
    const ph = allowed.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM fact
         WHERE scope IN (${ph}) AND status IN ('proposed', 'accepted', 'rejected')
         ORDER BY created_at DESC LIMIT 100`,
      )
      .all(...allowed) as Record<string, unknown>[];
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

  /**
   * Layer 3 human gate: only a human principal owning the scope (trustCeiling='owner') can
   * approve a proposed fact into curated `relembra` memory (`trust='owner'`).
   */
  async approveFactToRelembra(
    principal: StudioPrincipal,
    input: { readonly factId: string; readonly editedText?: string | undefined },
  ): Promise<{ readonly memoryId: string; readonly bridgeId: string; readonly scope: string }> {
    if (principal.actorKind !== "human" || principal.trustCeiling !== "owner") {
      throw new ScopeDeniedError("own");
    }
    const fact = this.db.prepare("SELECT * FROM fact WHERE id = ?").get(input.factId) as
      | Record<string, unknown>
      | undefined;
    if (!fact) throw new MemoryNotFoundError();
    const fScope = fact["scope"] as string;
    this.requireOwnedScope(principal, fScope);

    const textToPromote = (input.editedText ?? (fact["object_text"] as string)).trim();
    const itemId = fact["source_item_id"] as string | null;
    const spanId = fact["source_span_id"] as string | null;
    if (!itemId) throw new RangeError("fact must cite an immutable source item");

    const noted = await this.relembra.note(principal, {
      scope: fScope,
      text: textToPromote,
      opId: `promote_${input.factId}`,
      provenance: {
        ...principal.provenance,
        trust: "owner",
        source: `studio:${itemId}${spanId ? `:${spanId}` : ""}`,
      },
    });

    const bridgeId = `brg_${randomUUID()}`;
    const now = this.clock.now();
    this.runImmediate(() => {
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
    });

    return { memoryId: noted.id, bridgeId, scope: fScope };
  }

  rejectFactCandidate(principal: StudioPrincipal, factId: string): void {
    const fact = this.db.prepare("SELECT scope FROM fact WHERE id = ?").get(factId) as
      | { scope: string }
      | undefined;
    if (!fact) throw new MemoryNotFoundError();
    this.requireOwnedScope(principal, fact.scope);
    this.db.prepare("UPDATE fact SET status = 'rejected' WHERE id = ?").run(factId);
  }

  private hashPurgeNonce(nonce: string, principalId: string, artifactId: string): string {
    return createHash("sha256")
      .update(`${nonce.trim().toUpperCase()}::${principalId}::${artifactId}`, "utf8")
      .digest("hex");
  }

  planPurge(principal: StudioPrincipal, artifactId: string): PurgePlan {
    const art = this.readArtifactById(artifactId);
    if (!art) throw new MemoryNotFoundError();
    this.requireOwnedScope(principal, art.scope);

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

  async executePurge(
    principal: StudioPrincipal,
    artifactId: string,
    confirmToken: string,
  ): Promise<PurgeReceipt> {
    const art = this.readArtifactById(artifactId);
    if (!art) throw new MemoryNotFoundError();
    this.requireOwnedScope(principal, art.scope);

    const now = this.clock.now();
    const candidateHash = Buffer.from(
      this.hashPurgeNonce(confirmToken, principal.id, artifactId),
      "hex",
    );
    const pendingPlans = this.db
      .prepare(
        "SELECT id, proof_json FROM deletion_ledger WHERE scope = ? AND status = 'pending' AND reason = 'owner_purge_plan' ORDER BY requested_at DESC LIMIT 50",
      )
      .all(art.scope) as { id: string; proof_json: string | null }[];

    let matchedPlanId: string | undefined;
    for (const p of pendingPlans) {
      if (!p.proof_json) continue;
      try {
        const meta = JSON.parse(p.proof_json) as {
          nonceHash?: string;
          principalId?: string;
          artifactId?: string;
          expiresAt?: number;
        };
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
      } catch {
        // ignore invalid proof JSON
      }
    }
    if (!matchedPlanId) {
      throw new ScopeDeniedError("own");
    }
    let purgeMachine = transitionCryptoPurge(initialCryptoPurgeState(), { type: "Plan" });

    // Collect dependencies BEFORE deleting anything in SQLite.
    const itemRows = this.db
      .prepare("SELECT id, envelope_id FROM item WHERE artifact_id = ?")
      .all(artifactId) as { id: string; envelope_id: string | null }[];
    const envelopeIds: string[] = [];
    if (art.snapshotEnvelopeId) envelopeIds.push(art.snapshotEnvelopeId);
    const itemIds = itemRows.map((r) => {
      if (r.envelope_id) envelopeIds.push(r.envelope_id);
      return r.id;
    });

    let bridgedMemoryIds: string[] = [];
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
          `SELECT DISTINCT relembra_memory_id FROM memory_citation_bridge
           WHERE item_id IN (${ph}) AND redacted_at IS NULL`,
        )
        .all(...itemIds) as { relembra_memory_id: string }[];
      bridgedMemoryIds = bridgeRows.map((r) => r.relembra_memory_id);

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
    const uniqueEnvs = [...new Set(envelopeIds)];

    // Redact bridged Layer 3 relembra memories cleanly first!
    const memResults: { readonly memoryId: string; readonly ok: boolean }[] = [];
    for (const memId of bridgedMemoryIds) {
      try {
        await this.relembra.redact(principal, { memoryId: memId });
        memResults.push({ memoryId: memId, ok: true });
      } catch {
        memResults.push({ memoryId: memId, ok: false });
      }
    }

    const ledgerId = `del_${randomUUID()}`;
    this.runImmediate(() => {
      // Consume one-use purge plan nonce cleanly
      this.db
        .prepare("UPDATE deletion_ledger SET status = 'done', completed_at = ? WHERE id = ?")
        .run(now, matchedPlanId);

      this.db
        .prepare(
          "INSERT INTO deletion_ledger(id, scope, requested_at, reason, status) VALUES (?, ?, ?, 'owner_purge', 'running')",
        )
        .run(ledgerId, art.scope, now);

      // Scrub readable body text on derived dossiers/matrices before artifact cascade deletes links
      for (const did of affectedDossierIds) {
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

      for (const mid of affectedMatrixIds) {
        this.db
          .prepare(
            "UPDATE comparison_cell SET value_text = '[purged]', verdict_status = CASE WHEN verdict_status = 'missing' THEN 'missing' ELSE 'stale' END, updated_at = ? WHERE matrix_id = ? AND artifact_id = ?",
          )
          .run(now, mid, artifactId);
      }

      for (const mr of memResults) {
        this.db
          .prepare(
            "INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'relembra_memory', ?, ?, 'relembra_redact', ?)",
          )
          .run(`dt_${randomUUID()}`, ledgerId, mr.memoryId, mr.ok ? "purged" : "failed", now);
      }

      // Step 1: hidden (soft delete)
      purgeMachine = transitionCryptoPurge(purgeMachine, { type: "Hide", validToken: true });
      this.db.prepare("UPDATE artifact SET deleted_at = ? WHERE id = ?").run(now, artifactId);
      this.db.prepare("UPDATE item SET deleted_at = ? WHERE artifact_id = ?").run(now, artifactId);
      this.db
        .prepare(
          "INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'artifact', ?, 'hidden', 'search', ?)",
        )
        .run(`dt_${randomUUID()}`, ledgerId, artifactId, now);

      // Step 2: unindexed (hard delete cascades items/spans/FTS5/trigram & records derived_purge_trail)
      purgeMachine = transitionCryptoPurge(purgeMachine, { type: "Unindex" });
      this.db.prepare("DELETE FROM artifact WHERE id = ?").run(artifactId);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, updated_at) VALUES (?, ?, 'artifact', ?, 'unindexed', 'scan', ?)",
        )
        .run(`dt_${randomUUID()}`, ledgerId, artifactId, now);

      this.db.prepare("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1").run();
    });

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

    const memFailed = memResults.filter((m) => !m.ok).length;
    purgeMachine = transitionCryptoPurge(purgeMachine, {
      type: "ShredEnvelopes",
      failedCount: envFailed + memFailed,
    });
    const redactedCount = (
      this.db.prepare("SELECT redacted FROM wal_scrub WHERE id = 1").get() as { redacted: number }
    ).redacted;
    this.db
      .prepare("UPDATE wal_scrub SET scrubbed = max(scrubbed, ?) WHERE id = 1")
      .run(redactedCount);

    // Step 4: VACUUM + initial checkpoint + audit + ledger writes, THEN final truncate checkpoint!
    this.db.exec("VACUUM");
    const walCheck1 = this.studioDb.walCheckpointTruncate();
    const integrity = this.studioDb.checkIntegrity();

    purgeMachine = transitionCryptoPurge(purgeMachine, {
      type: "CheckWal",
      walZero: walCheck1[0] === 0 && walCheck1[1] === 0 && walCheck1[2] === 0,
      integrityOk: integrity.dbOk && integrity.ftsOk,
    });
    purgeMachine = transitionCryptoPurge(
      purgeMachine,
      purgeMachine.walZero && purgeMachine.integrityOk && purgeMachine.envFailed === 0
        ? { type: "WalPurge" }
        : { type: "MarkPartial" },
    );
    const walPurged = purgeMachine.phase === "wal_purged";

    const finishedAt = this.clock.now();
    this.db
      .prepare(
        `INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, proof_kind, detail, updated_at)
         VALUES (?, ?, 'wal_truncate', 'main_wal', ?, 'wal_checkpoint_truncate', ?, ?)`,
      )
      .run(
        `dt_${randomUUID()}`,
        ledgerId,
        walPurged ? "wal_purged" : "failed",
        JSON.stringify({ walCheck1, integrity, envFailed, memFailed }),
        finishedAt,
      );

    this.db
      .prepare(
        "UPDATE deletion_ledger SET status = ?, completed_at = ?, proof_json = ? WHERE id = ?",
      )
      .run(
        walPurged ? "done" : "partial",
        finishedAt,
        JSON.stringify({ walCheck1, integrity, envFailed, memFailed }),
        ledgerId,
      );

    this.recordAudit({
      actor: principal.id,
      action: "shred",
      scope: art.scope,
      resultCount: 1,
      detail: `purged ${art.canonicalKey}`,
    });

    // Final WAL truncation AFTER all ledger & audit writes so -wal on disk ends strictly at [0,0,0]!
    const walFinal = this.studioDb.walCheckpointTruncate();
    const finalOk = walPurged && walFinal[0] === 0 && walFinal[1] === 0 && walFinal[2] === 0;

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

  // ---------------------------------------------------------------- Bitter Lesson L2 & Foraging

  async describe(
    principal: StudioPrincipal,
    requestedScopes?: readonly string[] | undefined,
  ): Promise<DescribeResult> {
    const scopes = this.requireReadableScopes(principal, requestedScopes);
    const summaries: ScopeDescribeSummary[] = [];
    for (const scope of scopes) {
      const art = this.db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN freshness_status = 'fresh' THEN 1 ELSE 0 END), 0) AS fresh_cnt,
             COALESCE(SUM(CASE WHEN freshness_status = 'stale' THEN 1 ELSE 0 END), 0) AS stale_cnt
           FROM artifact WHERE scope = ? AND deleted_at IS NULL`,
        )
        .get(scope) as { total: number; fresh_cnt: number; stale_cnt: number };
      const spn = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM span s
           JOIN item i ON i.id = s.item_id
           LEFT JOIN artifact a ON a.id = i.artifact_id
           WHERE s.scope = ? AND i.deleted_at IS NULL AND i.branch_status = 'canonical'
             AND (a.id IS NULL OR a.deleted_at IS NULL)`,
        )
        .get(scope) as { cnt: number };
      const dos = this.db
        .prepare(
          `SELECT
             COUNT(*) AS total,
             COALESCE(SUM(CASE WHEN status = 'fresh' THEN 1 ELSE 0 END), 0) AS fresh_cnt,
             COALESCE(SUM(CASE WHEN status = 'stale' THEN 1 ELSE 0 END), 0) AS stale_cnt
           FROM dossier WHERE scope = ?`,
        )
        .get(scope) as { total: number; fresh_cnt: number; stale_cnt: number };
      const ses = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(turn_count), 0) AS turns
           FROM session_log WHERE scope = ? AND deleted_at IS NULL`,
        )
        .get(scope) as { cnt: number; turns: number };
      const turnRange = this.db
        .prepare(
          `SELECT MIN(t.created_at) AS min_at, MAX(t.created_at) AS max_at
           FROM session_turn t
           JOIN session_log sl ON sl.id = t.session_id
           WHERE t.scope = ? AND sl.deleted_at IS NULL`,
        )
        .get(scope) as { min_at: number | null; max_at: number | null };
      const l0List = await this.relembra.recall(principal, { scope, limit: 200 });
      summaries.push({
        scope,
        artifactCount: art.total,
        freshArtifacts: art.fresh_cnt,
        staleArtifacts: art.stale_cnt,
        spanCount: spn.cnt,
        dossierCount: dos.total,
        freshDossiers: dos.fresh_cnt,
        staleDossiers: dos.stale_cnt,
        sessionCount: ses.cnt,
        turnCount: ses.turns,
        oldestTurnAt: turnRange.min_at,
        newestTurnAt: turnRange.max_at,
        l0MemoryCount: l0List.length,
      });
    }
    if (scopes.length > 0) {
      this.recordAudit({
        actor: principal.id,
        action: "describe",
        scope: scopes[0] as string,
        resultCount: summaries.length,
      });
    }
    return { scopes: summaries, generatedAt: this.clock.now() };
  }

  appendSessionTurns(
    principal: StudioPrincipal,
    input: {
      readonly scope: string;
      readonly externalSessionId: string;
      readonly agentName?: string | undefined;
      readonly startedAt?: number | undefined;
      readonly endedAt?: number | undefined;
      readonly turns: readonly SessionTurnInput[];
    },
  ): {
    readonly sessionId: string;
    readonly scope: string;
    readonly appended: number;
    readonly secretsBlocked: number;
    readonly turnCount: number;
  } {
    this.requireWritableScope(principal, input.scope);
    const extId = input.externalSessionId.trim();
    if (extId === "") throw new RangeError("externalSessionId must not be blank");
    const now = this.clock.now();
    const startedAt = input.startedAt ?? now;
    let secretsBlocked = 0;

    const cleanedTurns = input.turns.map((t, i) => {
      const res = scanAndRedactSecrets(t.content);
      secretsBlocked += res.findingsCount;
      return {
        turnIndex: t.turnIndex ?? i,
        role: t.role,
        content: res.redactedText,
        createdAt: t.createdAt ?? now,
      };
    });

    const out = this.runImmediate(() => {
      const existing = this.db
        .prepare(
          "SELECT id, turn_count, preview FROM session_log WHERE scope = ? AND external_session_id = ?",
        )
        .get(input.scope, extId) as { id: string; turn_count: number; preview: string } | undefined;
      const sessionId = existing ? existing.id : `ses_${randomUUID()}`;
      if (!existing) {
        const first = cleanedTurns[0];
        const preview = first
          ? sliceUtf8(`${first.role}: ${first.content.replace(/\s+/g, " ").trim()}`, {
              offsetBytes: 0,
              maxBytes: 180,
            }).text
          : "";
        this.db
          .prepare(
            `INSERT INTO session_log(id, scope, external_session_id, agent_name, started_at, ended_at, turn_count, preview)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(
            sessionId,
            input.scope,
            extId,
            input.agentName ?? principal.provenance.agent,
            startedAt,
            input.endedAt ?? null,
            preview,
          );
      }

      const insertTurn = this.db.prepare(
        `INSERT OR IGNORE INTO session_turn(session_id, scope, turn_index, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      let appended = 0;
      for (const turn of cleanedTurns) {
        const info = insertTurn.run(
          sessionId,
          input.scope,
          turn.turnIndex,
          turn.role,
          turn.content,
          turn.createdAt,
        );
        appended += Number(info.changes);
      }

      const cntRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM session_turn WHERE session_id = ?")
        .get(sessionId) as { cnt: number };
      const previewRow = this.db
        .prepare(
          "SELECT role, content FROM session_turn WHERE session_id = ? ORDER BY turn_index ASC LIMIT 1",
        )
        .get(sessionId) as { role: string; content: string } | undefined;
      const nextPreview = previewRow
        ? sliceUtf8(`${previewRow.role}: ${previewRow.content.replace(/\s+/g, " ").trim()}`, {
            offsetBytes: 0,
            maxBytes: 180,
          }).text
        : (existing?.preview ?? "");

      this.db
        .prepare(
          `UPDATE session_log
           SET turn_count = ?, preview = ?, ended_at = COALESCE(?, ended_at)
           WHERE id = ?`,
        )
        .run(cntRow.cnt, nextPreview, input.endedAt ?? null, sessionId);

      return {
        sessionId,
        scope: input.scope,
        appended,
        secretsBlocked,
        turnCount: cntRow.cnt,
      };
    });

    this.recordAudit({
      actor: principal.id,
      action: "session_append",
      scope: input.scope,
      resultCount: out.appended,
      detail: `${extId} (secrets=${secretsBlocked})`,
    });
    return out;
  }

  listSessions(
    principal: StudioPrincipal,
    options?: {
      readonly scopes?: readonly string[] | undefined;
      readonly fromTime?: number | undefined;
      readonly toTime?: number | undefined;
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    },
  ): { readonly sessions: readonly SessionLogSummary[]; readonly nextOffset: number | null } {
    const scopes = this.requireReadableScopes(principal, options?.scopes);
    if (scopes.length === 0) return { sessions: [], nextOffset: null };
    const limit = Math.min(Math.max(1, options?.limit ?? 50), 100);
    const offset = Math.max(0, options?.offset ?? 0);
    const ph = scopes.map(() => "?").join(", ");
    const where = [`scope IN (${ph})`, "deleted_at IS NULL"];
    const params: (string | number)[] = [...scopes];
    if (options?.fromTime !== undefined) {
      where.push("started_at >= ?");
      params.push(options.fromTime);
    }
    if (options?.toTime !== undefined) {
      where.push("started_at <= ?");
      params.push(options.toTime);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM session_log WHERE ${where.join(" AND ")} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit + 1, offset) as Record<string, unknown>[];
    const more = rows.length > limit;
    const sliced = rows.slice(0, limit);
    return {
      sessions: sliced.map((r) => ({
        id: r["id"] as string,
        scope: r["scope"] as string,
        externalSessionId: r["external_session_id"] as string,
        agentName: (r["agent_name"] as string | null) ?? null,
        startedAt: r["started_at"] as number,
        endedAt: (r["ended_at"] as number | null) ?? null,
        turnCount: r["turn_count"] as number,
        preview: r["preview"] as string,
      })),
      nextOffset: more ? offset + sliced.length : null,
    };
  }

  searchSessions(
    principal: StudioPrincipal,
    input: {
      readonly query: string;
      readonly scopes?: readonly string[] | undefined;
      readonly sessionIds?: readonly string[] | undefined;
      readonly role?: SessionRole | undefined;
      readonly fromTime?: number | undefined;
      readonly toTime?: number | undefined;
      readonly contains?: string | undefined;
      readonly limit?: number | undefined;
      readonly aggregate?: "none" | "count_by_role" | "count_by_session" | undefined;
    },
  ): SessionSearchResult {
    const scopes = this.requireReadableScopes(principal, input.scopes);
    const ftsQuery = buildSafeFtsQuery(input.query, "or");
    if (scopes.length === 0 || ftsQuery === "") {
      return { query: input.query, scopes, hits: [], more: false };
    }

    const limit = Math.min(Math.max(1, input.limit ?? 25), 100);
    const phScopes = scopes.map(() => "?").join(", ");
    const where: string[] = [
      "session_turn_fts MATCH ?",
      `t.scope IN (${phScopes})`,
      "sl.deleted_at IS NULL",
    ];
    const params: (string | number)[] = [ftsQuery, ...scopes];

    if (input.sessionIds && input.sessionIds.length > 0) {
      where.push(`t.session_id IN (${input.sessionIds.map(() => "?").join(", ")})`);
      params.push(...input.sessionIds);
    }
    if (input.role) {
      where.push("t.role = ?");
      params.push(input.role);
    }
    if (input.fromTime !== undefined) {
      where.push("t.created_at >= ?");
      params.push(input.fromTime);
    }
    if (input.toTime !== undefined) {
      where.push("t.created_at <= ?");
      params.push(input.toTime);
    }
    if (input.contains && input.contains.trim() !== "") {
      where.push("instr(lower(t.content), lower(?)) > 0");
      params.push(input.contains.trim());
    }

    const rows = this.db
      .prepare(
        `SELECT
           t.session_id,
           sl.external_session_id,
           t.scope,
           sl.agent_name,
           t.turn_index,
           t.role,
           snippet(session_turn_fts, 0, '[', ']', '...', 32) AS snippet,
           bm25(session_turn_fts) AS score,
           t.created_at
         FROM session_turn_fts
         JOIN session_turn t ON t.seq = session_turn_fts.rowid
         JOIN session_log sl ON sl.id = t.session_id
         WHERE ${where.join(" AND ")}
         ORDER BY score ASC, t.created_at DESC
         LIMIT ?`,
      )
      .all(...params, limit + 1) as Record<string, unknown>[];

    const more = rows.length > limit;
    const hits: SessionSearchHit[] = rows.slice(0, limit).map((r) => ({
      sessionId: r["session_id"] as string,
      externalSessionId: r["external_session_id"] as string,
      scope: r["scope"] as string,
      agentName: (r["agent_name"] as string | null) ?? null,
      turnIndex: r["turn_index"] as number,
      role: r["role"] as SessionRole,
      snippet: r["snippet"] as string,
      score: Number.isFinite(r["score"] as number) ? (r["score"] as number) : 0,
      createdAt: r["created_at"] as number,
    }));

    let aggregation: Record<string, number> | undefined;
    if (input.aggregate && input.aggregate !== "none") {
      aggregation = {};
      const aggCol = input.aggregate === "count_by_role" ? "t.role" : "t.session_id";
      const aggRows = this.db
        .prepare(
          `SELECT ${aggCol} AS grp, COUNT(*) AS cnt
           FROM session_turn_fts
           JOIN session_turn t ON t.seq = session_turn_fts.rowid
           JOIN session_log sl ON sl.id = t.session_id
           WHERE ${where.join(" AND ")}
           GROUP BY ${aggCol}`,
        )
        .all(...params) as { grp: string; cnt: number }[];
      for (const a of aggRows) {
        aggregation[a.grp] = a.cnt;
      }
    }

    this.recordAudit({
      actor: principal.id,
      action: "session_search",
      scope: scopes[0] as string,
      queryHash: sha256Hex(input.query),
      resultCount: hits.length,
    });

    return {
      query: input.query,
      scopes,
      hits,
      more,
      ...(aggregation !== undefined ? { aggregation } : {}),
    };
  }

  readSessionTurns(
    principal: StudioPrincipal,
    input: {
      readonly sessionId: string;
      readonly fromTurn?: number | undefined;
      readonly toTurn?: number | undefined;
      readonly role?: SessionRole | undefined;
      readonly limit?: number | undefined;
      readonly budgetBytes?: number | undefined;
    },
  ): {
    readonly session: SessionLogSummary;
    readonly turns: readonly SessionTurnRecord[];
    readonly more: boolean;
  } {
    const sessRow = this.db
      .prepare(
        "SELECT * FROM session_log WHERE (id = ? OR external_session_id = ?) AND deleted_at IS NULL",
      )
      .get(input.sessionId, input.sessionId) as Record<string, unknown> | undefined;
    if (!sessRow) throw new MemoryNotFoundError();
    const sScope = sessRow["scope"] as string;
    if (!principal.readable.includes(sScope)) throw new ScopeDeniedError("read");

    const limit = Math.min(Math.max(1, input.limit ?? 60), 200);
    const budgetBytes = Math.min(Math.max(256, input.budgetBytes ?? 24_000), 256_000);
    const where: string[] = ["session_id = ?"];
    const params: (string | number)[] = [sessRow["id"] as string];
    if (input.fromTurn !== undefined) {
      where.push("turn_index >= ?");
      params.push(input.fromTurn);
    }
    if (input.toTurn !== undefined) {
      where.push("turn_index <= ?");
      params.push(input.toTurn);
    }
    if (input.role !== undefined) {
      where.push("role = ?");
      params.push(input.role);
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM session_turn WHERE ${where.join(" AND ")} ORDER BY turn_index ASC LIMIT ?`,
      )
      .all(...params, limit + 1) as Record<string, unknown>[];

    let more = rows.length > limit;
    let remaining = budgetBytes;
    const turns: SessionTurnRecord[] = [];
    for (const r of rows.slice(0, limit)) {
      if (remaining < 64) {
        more = true;
        break;
      }
      const raw = r["content"] as string;
      const sliced = sliceUtf8(raw, { offsetBytes: 0, maxBytes: remaining });
      remaining = Math.max(0, remaining - utf8Bytes(sliced.text));
      turns.push({
        seq: r["seq"] as number,
        sessionId: r["session_id"] as string,
        scope: r["scope"] as string,
        turnIndex: r["turn_index"] as number,
        role: r["role"] as SessionRole,
        content: sliced.text,
        createdAt: r["created_at"] as number,
        ...(sliced.truncatedAfter ? { truncated: true } : {}),
      });
    }

    this.recordAudit({
      actor: principal.id,
      action: "session_read",
      scope: sScope,
      resultCount: turns.length,
      detail: sessRow["external_session_id"] as string,
    });

    return {
      session: {
        id: sessRow["id"] as string,
        scope: sScope,
        externalSessionId: sessRow["external_session_id"] as string,
        agentName: (sessRow["agent_name"] as string | null) ?? null,
        startedAt: sessRow["started_at"] as number,
        endedAt: (sessRow["ended_at"] as number | null) ?? null,
        turnCount: sessRow["turn_count"] as number,
        preview: sessRow["preview"] as string,
      },
      turns,
      more,
    };
  }

  purgeSession(
    principal: StudioPrincipal,
    sessionId: string,
  ): {
    readonly sessionId: string;
    readonly scope: string;
    readonly walCheckpoint: readonly [number, number, number];
    readonly integrityOk: boolean;
  } {
    const sess = this.db
      .prepare("SELECT id, scope FROM session_log WHERE id = ? OR external_session_id = ?")
      .get(sessionId, sessionId) as { id: string; scope: string } | undefined;
    if (!sess) throw new MemoryNotFoundError();
    this.requireOwnedScope(principal, sess.scope);

    const now = this.clock.now();
    this.runImmediate(() => {
      this.db.prepare("UPDATE session_log SET deleted_at = ? WHERE id = ?").run(now, sess.id);
      this.db.prepare("DELETE FROM session_log WHERE id = ?").run(sess.id);
      this.db.prepare("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1").run();
    });

    const redactedCount = (
      this.db.prepare("SELECT redacted FROM wal_scrub WHERE id = 1").get() as { redacted: number }
    ).redacted;
    this.db
      .prepare("UPDATE wal_scrub SET scrubbed = max(scrubbed, ?) WHERE id = 1")
      .run(redactedCount);
    this.db.exec("VACUUM");
    this.studioDb.walCheckpointTruncate();
    const integrity = this.studioDb.checkIntegrity();

    this.recordAudit({
      actor: principal.id,
      action: "session_purge",
      scope: sess.scope,
      resultCount: 1,
      detail: sess.id,
    });
    const walFinal = this.studioDb.walCheckpointTruncate();
    return {
      sessionId: sess.id,
      scope: sess.scope,
      walCheckpoint: walFinal,
      integrityOk: integrity.dbOk && integrity.ftsOk,
    };
  }
}
