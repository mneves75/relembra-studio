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
  | "web_article"
  | "link"
  | "pdf_paper"
  | "video"
  | "github_repo"
  | "local_doc"
  | "agent_note";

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
  | "queued"
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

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

export interface AttachmentTicketRecord {
  readonly ticketId: string;
  readonly scope: string;
  readonly principalId: string;
  readonly attachmentId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
}

export class SemanticUnavailableError extends Error {
  override readonly name = "SemanticUnavailableError";
  readonly code = "semantic_unavailable";

  constructor(reason = "no local Embedder is configured for semantic search") {
    super(reason);
  }
}

export type SessionRole = "user" | "assistant" | "tool" | "system";

export interface SessionTurnInput {
  readonly turnIndex?: number | undefined;
  readonly role: SessionRole;
  readonly content: string;
  readonly createdAt?: number | undefined;
}

export interface SessionLogSummary {
  readonly id: string;
  readonly scope: string;
  readonly externalSessionId: string;
  readonly agentName: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly turnCount: number;
  readonly preview: string;
}

export interface SessionTurnRecord {
  readonly seq: number;
  readonly sessionId: string;
  readonly scope: string;
  readonly turnIndex: number;
  readonly role: SessionRole;
  readonly content: string;
  readonly createdAt: number;
  readonly truncated?: boolean | undefined;
}

export interface SessionSearchHit {
  readonly sessionId: string;
  readonly externalSessionId: string;
  readonly scope: string;
  readonly agentName: string | null;
  readonly turnIndex: number;
  readonly role: SessionRole;
  readonly snippet: string;
  readonly score: number;
  readonly createdAt: number;
}

export interface SessionSearchResult {
  readonly query: string;
  readonly scopes: readonly string[];
  readonly hits: readonly SessionSearchHit[];
  readonly more: boolean;
  readonly aggregation?: Readonly<Record<string, number>> | undefined;
}

export interface ScopeDescribeSummary {
  readonly scope: string;
  readonly artifactCount: number;
  readonly freshArtifacts: number;
  readonly staleArtifacts: number;
  readonly spanCount: number;
  readonly dossierCount: number;
  readonly freshDossiers: number;
  readonly staleDossiers: number;
  readonly sessionCount: number;
  readonly turnCount: number;
  readonly oldestTurnAt: number | null;
  readonly newestTurnAt: number | null;
  readonly l0MemoryCount: number;
}

export interface DescribeResult {
  readonly scopes: readonly ScopeDescribeSummary[];
  readonly generatedAt: number;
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
