import type { Trust } from "relembra";

export type CleanRoomMode = "strict_mit" | "standard" | "unrestricted";

export type CleanRoomTier =
  | "permissive"
  | "weak_copyleft"
  | "strong_copyleft"
  | "proprietary"
  | "unlicensed"
  | "unknown"
  | "owner_authored";

export type Modality =
  "web_article" | "link" | "pdf_paper" | "video" | "github_repo" | "local_doc" | "agent_note";

export type FreshnessStatus = "fresh" | "stale" | "superseded" | "unreachable" | "archived_only";

export type ItemKind =
  | "message"
  | "email"
  | "document"
  | "project_doc"
  | "event"
  | "note"
  | "transcript"
  | "attachment_text"
  | "web_article"
  | "video_transcript"
  | "video_keyframe"
  | "pdf_paper"
  | "github_doc"
  | "github_ast_map"
  | "github_release"
  | "agent_note";

export type SnapshotFormat = "singlefile_html" | "markdown" | "pdf" | "warc" | "json";

export type JobState =
  "queued" | "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface StudioPrincipal {
  readonly id: string;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
  readonly promotable: readonly string[];
  readonly owned: readonly string[];
  readonly pinnable: readonly string[];
  readonly trustCeiling: Trust;
  readonly cleanRoomMode: CleanRoomMode;
  readonly actorKind: "human" | "agent";
  readonly provenance: {
    readonly agent: string;
    readonly harness: string;
    readonly model: string;
    readonly host: string;
  };
}

export interface ScopePolicy {
  readonly scope: string;
  readonly allowExternalFetch: boolean;
  readonly allowExternalApis: boolean;
  readonly cleanRoomMode: CleanRoomMode;
  readonly defaultFreshnessDays: number;
  readonly retentionDays: number | null;
  readonly updatedAt: number;
}

export interface SetScopePolicyInput {
  readonly scope: string;
  readonly allowExternalFetch?: boolean | undefined;
  readonly allowExternalApis?: boolean | undefined;
  readonly cleanRoomMode?: CleanRoomMode | undefined;
  readonly defaultFreshnessDays?: number | undefined;
  readonly retentionDays?: number | null | undefined;
}

export interface Artifact {
  readonly id: string;
  readonly scope: string;
  readonly modality: Modality;
  readonly canonicalKey: string;
  readonly canonicalUrl: string | null;
  readonly title: string | null;
  readonly authorOrChannel: string | null;
  readonly publishedAt: number | null;
  readonly firstIngestedAt: number;
  readonly lastFetchedAt: number | null;
  readonly lastCheckedAt: number | null;
  readonly freshnessTtlDays: number;
  readonly freshnessStatus: FreshnessStatus;
  readonly httpStatus: number | null;
  readonly httpEtag: string | null;
  readonly httpLastModified: string | null;
  readonly snapshotEnvelopeId: string | null;
  readonly snapshotSha256: string | null;
  readonly snapshotFormat: SnapshotFormat | null;
  readonly repoFullName: string | null;
  readonly repoDefaultBranch: string | null;
  readonly repoCommitSha: string | null;
  readonly repoArchived: boolean | null;
  readonly licenseSpdx: string | null;
  readonly cleanRoomTier: CleanRoomTier;
  readonly durationMs: number | null;
  readonly doiOrArxiv: string | null;
  readonly trust: Trust;
  readonly currentItemId: string | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
}

export interface CaptureEvent {
  readonly id: string;
  readonly scope: string;
  readonly artifactId: string;
  readonly principalId: string;
  readonly opId: string;
  readonly rawSubmittedRef: string;
  readonly whySaved: string;
  readonly taskContext: string | null;
  readonly tags: readonly string[];
  readonly capturedAt: number;
}

export interface IngestJob {
  readonly taskId: string;
  readonly scope: string;
  readonly principalId: string;
  readonly opId: string;
  readonly artifactId: string | null;
  readonly captureEventId: string | null;
  readonly submittedUrl: string | null;
  readonly modality: Modality | "refresh";
  readonly state: JobState;
  readonly progressPct: number;
  readonly stage: string | null;
  readonly retriable: boolean;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly extractorUsed: string | null;
  readonly ssrfPolicyOk: boolean;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
  readonly resultJson: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export interface SpanHit {
  readonly spanId: string;
  readonly itemId: string;
  readonly artifactId: string;
  readonly scope: string;
  readonly modality: Modality;
  readonly itemKind: ItemKind;
  readonly title: string;
  readonly canonicalUrl: string | null;
  readonly canonicalKey: string;
  readonly repoFullName: string | null;
  readonly repoCommitSha: string | null;
  readonly licenseSpdx: string | null;
  readonly cleanRoomTier: CleanRoomTier;
  readonly freshnessStatus: FreshnessStatus;
  readonly trust: Trust;
  readonly revision: number;
  readonly ordinal: number;
  readonly sectionPath: string | null;
  readonly pageNumber: number | null;
  readonly timeStartMs: number | null;
  readonly timeEndMs: number | null;
  readonly filePath: string | null;
  readonly symbolName: string | null;
  readonly keyframeAttachmentId: string | null;
  readonly citation: string;
  readonly text: string;
  readonly score: number;
  readonly publishedAt: number | null;
  readonly ingestedAt: number;
}

export interface SearchResult {
  readonly query: string;
  readonly scopes: readonly string[];
  readonly effectiveCleanRoomMode: CleanRoomMode;
  readonly abstained: boolean;
  readonly abstainReason?: string | undefined;
  readonly hits: readonly SpanHit[];
  readonly nearMisses: readonly SpanHit[];
}

export interface RecallInput {
  readonly query: string;
  readonly altQueries?: readonly string[] | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly modality?: Modality | undefined;
  readonly freshness?: "fresh_only" | "all" | undefined;
  readonly cleanRoomMode?: CleanRoomMode | undefined;
  readonly limit?: number | undefined;
  readonly maxPerArtifact?: number | undefined;
  readonly budgetBytes?: number | undefined;
  readonly explain?: boolean | undefined;
}

export interface RecallMemoryHit {
  readonly id: string;
  readonly scope: string;
  readonly text: string;
  readonly revision: number;
  readonly trust: Trust;
  readonly pinned: boolean;
  readonly at: string;
  readonly seq: number;
  readonly score: number;
}

export interface RecallDossierHit {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly status: "fresh";
  readonly updatedAt: number;
  readonly excerpt: string;
  readonly score: number;
}

export interface RecallPendingCounts {
  readonly openDrafts: number;
  readonly proposedFacts: number;
}

export interface RecallExplainNearMiss {
  readonly spanId: string;
  readonly artifactId: string;
  readonly scope: string;
  readonly citation: string;
  readonly score: number;
  readonly publishedAt: number | null;
  readonly ingestedAt: number;
  readonly reason: "below_min_score" | "no_lexical_overlap" | "empty_query";
}

export interface RecallExplain {
  readonly authorizedScopes: readonly string[];
  readonly effectiveCleanRoomMode: CleanRoomMode;
  readonly queriesEvaluated: readonly {
    readonly query: string;
    readonly tokens: readonly string[];
  }[];
  readonly layer3WakeStatus: readonly {
    readonly memoryId: string;
    readonly scope: string;
    readonly status: "in_wake" | "evicted_to_index";
  }[];
  readonly authorizedNearMisses: readonly RecallExplainNearMiss[];
  readonly pendingCounts: RecallPendingCounts;
  readonly suggestedActions: readonly string[];
}

export interface RecallResult {
  readonly query: string;
  readonly queriesUsed: readonly string[];
  readonly scopes: readonly string[];
  readonly effectiveCleanRoomMode: CleanRoomMode;
  readonly abstained: boolean;
  readonly abstainReason?: string | undefined;
  readonly curatedMemories: readonly RecallMemoryHit[];
  readonly canonicalDocs: readonly SpanHit[];
  readonly dossiers: readonly RecallDossierHit[];
  readonly rawEvidence: readonly SpanHit[];
  readonly pendingCounts: RecallPendingCounts;
  readonly renderedXml: string;
  readonly explain?: RecallExplain | undefined;
}

export interface DossierClaimInput {
  readonly claimText: string;
  readonly status: "supported" | "contradicted";
  readonly confidence?: number | undefined;
  readonly sources: readonly {
    readonly itemId: string;
    readonly spanId: string;
    readonly sourceRevision?: number | undefined;
  }[];
}

export interface DossierRecord {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly topicKind: "topic" | "entity" | "technology" | "architecture" | "project";
  readonly status: "fresh" | "stale" | "rebuilding" | "archived";
  readonly staleReason: string | null;
  readonly bodyMarkdown: string;
  readonly compiledAt: number;
  readonly updatedAt: number;
  readonly claims: readonly {
    readonly id: string;
    readonly ordinal: number;
    readonly claimText: string;
    readonly claimStatus: "draft" | "supported" | "contradicted" | "stale" | "retracted";
    readonly confidence: number;
    readonly sources: readonly {
      readonly itemId: string;
      readonly spanId: string;
      readonly sourceRevision: number;
    }[];
  }[];
}

export interface ComparisonCellInput {
  readonly artifactId: string;
  readonly criterionKey: string;
  readonly valueText: string;
  readonly verdictStatus: "verified" | "inferred" | "missing" | "contradicted" | "stale";
  readonly itemId?: string | undefined;
  readonly spanId?: string | undefined;
}

export interface ComparisonMatrixRecord {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly status: "fresh" | "stale" | "archived";
  readonly staleReason: string | null;
  readonly criteria: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly cells: readonly {
    readonly id: string;
    readonly artifactId: string;
    readonly criterionKey: string;
    readonly valueText: string;
    readonly verdictStatus: "verified" | "inferred" | "missing" | "contradicted" | "stale";
    readonly itemId: string | null;
    readonly spanId: string | null;
  }[];
}

export interface PurgePlan {
  readonly artifactId: string;
  readonly scope: string;
  readonly canonicalKey: string;
  readonly confirmToken: string;
  readonly itemsCount: number;
  readonly spansCount: number;
  readonly attachmentsCount: number;
  readonly envelopesCount: number;
  readonly affectedDossiers: readonly string[];
  readonly affectedMatrices: readonly string[];
}

export interface PurgeReceipt {
  readonly ledgerId: string;
  readonly artifactId: string;
  readonly scope: string;
  readonly stateReached: "wal_purged" | "partial";
  readonly walCheckpoint: readonly [number, number, number];
  readonly integrityOk: boolean;
  readonly targets: readonly {
    readonly kind: string;
    readonly id: string;
    readonly state: string;
    readonly proofKind: string | null;
  }[];
}

export interface CemeteryStat {
  readonly scope: string;
  readonly modality: Modality;
  readonly totalArtifacts: number;
  readonly usedArtifacts: number;
  readonly reuseRate: number;
}

export interface AuditReadEntry {
  readonly id: string;
  readonly at: number;
  readonly actor: string;
  readonly action: string;
  readonly scope: string;
  readonly queryHash: string | null;
  readonly resultCount: number | null;
  readonly egress: boolean;
  readonly detail: string | null;
}

export interface SecurityAuditEvent {
  readonly id: string;
  readonly at: number;
  readonly actor: string;
  readonly eventType: string;
  readonly scope: string | null;
  readonly outcome: string;
  readonly detail: string | null;
}

export interface ErasureTombstone {
  readonly ledgerId: string;
  readonly scope: string;
  readonly artifactId: string | null;
  readonly canonicalKey: string | null;
  readonly envelopeIds: readonly string[];
  readonly memoryIds: readonly string[];
  readonly opRefs: readonly { readonly principalId: string; readonly opId: string }[];
  readonly completedAt: number | null;
}

export interface PartialPurgeResumeResult {
  readonly resumed: number;
  readonly completed: number;
  readonly remainingPartial: number;
  readonly walCheck: readonly [number, number, number];
}

export interface BackupErasureReplayResult {
  readonly tombstonesProcessed: number;
  readonly artifactsRemoved: number;
  readonly memoriesRedacted: number;
  readonly envelopesShredded: number;
  readonly envelopesFailed: number;
  readonly walCheck: readonly [number, number, number];
}

export interface AttachmentTicketRecord {
  readonly ticketId: string;
  readonly scope: string;
  readonly principalId: string;
  readonly attachmentId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
}

export interface Embedder {
  readonly modelId: string;
  readonly dimensions: number;
  embed(texts: readonly string[]): Promise<readonly Int8Array[]>;
}

export class SemanticUnavailableError extends Error {
  override readonly name = "SemanticUnavailableError";
  readonly code = "semantic_unavailable";

  constructor(reason = "no local Embedder is configured for semantic search") {
    super(reason);
  }
}

export interface EvalRunReport {
  readonly runId: string;
  readonly corpusHash: string;
  readonly judgeConfigHash: string;
  readonly totalQuestions: number;
  readonly bm25Correct: number;
  readonly grepCorrect: number;
  readonly bm25Accuracy: number;
  readonly grepAccuracy: number;
  readonly citationPrecision: number;
  readonly abstentionF1: number;
  readonly camelInjectionsExecuted: number;
  readonly cleanRoomLeaks: number;
  readonly mcnemarPValue: number;
  readonly categories: Readonly<
    Record<string, { readonly total: number; readonly passed: number }>
  >;
}

export interface LivingDocumentSummary {
  readonly artifactId: string;
  readonly scope: string;
  readonly path: string;
  readonly canonicalKey: string;
  readonly title: string;
  readonly modality: Modality;
  readonly currentRevision: number;
  readonly openDraftsCount: number;
  readonly freshnessStatus: FreshnessStatus;
  readonly updatedAt: number;
}

export interface ArtifactRevisionEntry {
  readonly itemId: string;
  readonly revision: number;
  readonly branchStatus: "canonical" | "superseded_branch" | "draft";
  readonly supersedesId: string | null;
  readonly ingestedAt: number;
  readonly textHash: string;
  readonly authorRaw: string | null;
  readonly whySaved: string | null;
  readonly basedOnRevision: number | null;
  readonly draftState: "open" | "published" | "discarded" | null;
  readonly rolledBackToRevision: number | null;
  readonly text: string | null;
}

export interface DocumentDraftSummary {
  readonly itemId: string;
  readonly artifactId: string;
  readonly scope: string;
  readonly path: string | null;
  readonly canonicalKey: string;
  readonly title: string;
  readonly draftRevision: number;
  readonly basedOnRevision: number;
  readonly currentHeadRevision: number;
  readonly staleBase: boolean;
  readonly proposedBy: string;
  readonly whySaved: string;
  readonly createdAt: number;
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface DocumentDiffResult {
  readonly artifactId: string;
  readonly scope: string;
  readonly path: string | null;
  readonly canonicalKey: string;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly draftItemId: string | null;
  readonly truncated: boolean;
  readonly equal: boolean;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly unchangedLines: number;
  readonly hunks: readonly {
    readonly oldStart: number;
    readonly oldLines: number;
    readonly newStart: number;
    readonly newLines: number;
    readonly lines: readonly {
      readonly kind: "context" | "add" | "remove";
      readonly text: string;
      readonly oldLine: number | null;
      readonly newLine: number | null;
    }[];
  }[];
  readonly unified: string;
}

export interface MarkdownExportResult {
  readonly outDir: string;
  readonly exportedAt: string;
  readonly scopes: readonly string[];
  readonly documentsExported: number;
  readonly dossiersExported: number;
  readonly memoriesExported: number;
  readonly manifestPath: string;
}

export interface DirectoryImportResult {
  readonly scope: string;
  readonly dryRun: boolean;
  readonly imported: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly skipped: number;
  readonly files: readonly {
    readonly path: string;
    readonly status: "imported" | "updated" | "unchanged" | "skipped";
    readonly reason?: string | undefined;
    readonly revision?: number | undefined;
  }[];
}
