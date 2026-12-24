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
  | "project_doc"
  | "web_article"
  | "video_transcript"
  | "pdf_paper"
  | "github_doc"
  | "github_ast_map"
  | "github_release"
  | "agent_note";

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
  readonly cleanRoomMode: CleanRoomMode;
  readonly defaultFreshnessDays: number;
  readonly updatedAt: number;
}

export interface Artifact {
  readonly id: string;
  readonly scope: string;
  readonly modality: Modality;
  readonly canonicalKey: string;
  readonly canonicalUrl: string | null;
  readonly title: string;
  readonly authorOrChannel: string | null;
  readonly publishedAt: number | null;
  readonly firstIngestedAt: number;
  readonly lastFetchedAt: number;
  readonly lastCheckedAt: number;
  readonly freshnessTtlDays: number;
  readonly freshnessStatus: FreshnessStatus;
  readonly httpEtag: string | null;
  readonly httpLastModified: string | null;
  readonly fileSha256: string | null;
  readonly repoFullName: string | null;
  readonly repoDefaultBranch: string | null;
  readonly repoCommitSha: string | null;
  readonly licenseSpdx: string | null;
  readonly cleanRoomTier: CleanRoomTier;
  readonly durationMs: number | null;
  readonly doiOrArxiv: string | null;
  readonly trust: Trust;
  readonly currentItemId: string | null;
}

export interface CaptureEvent {
  readonly id: string;
  readonly artifactId: string;
  readonly principalId: string;
  readonly opId: string;
  readonly rawSubmittedRef: string;
  readonly whySaved: string;
  readonly taskContext: string | null;
  readonly tags: readonly string[];
  readonly capturedAt: number;
}

export type JobState =
  "queued" | "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface IngestJob {
  readonly taskId: string;
  readonly scope: string;
  readonly principalId: string;
  readonly opId: string;
  readonly artifactId: string | null;
  readonly submittedUrl: string | null;
  readonly modality: Modality;
  readonly state: JobState;
  readonly progressPct: number;
  readonly stage: string | null;
  readonly extractorUsed: string | null;
  readonly errorCode: string | null;
  readonly errorDetail: string | null;
  readonly resultJson: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

/** A passage as a reader gets it: its text, where it is in the source, and how to cite it. */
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
  readonly citation: string;
  readonly text: string;
  readonly score: number;
}

export interface SearchResult {
  readonly query: string;
  readonly scopes: readonly string[];
  readonly effectiveCleanRoomMode: CleanRoomMode;
  readonly abstained: boolean;
  readonly abstainReason?: "empty_query" | "no_candidates" | "no_matches" | "below_min_score";
  readonly hits: readonly SpanHit[];
  /** The best passages when none of them reached the minimum score asked for. */
  readonly nearMisses: readonly SpanHit[];
}

/** Why something made from a revision no longer holds. */
export type StaleReason =
  "source_purged" | "artifact_deleted" | "newer_source_revision" | "artifact_freshness_changed";

export interface DossierRecord {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly topicKind: "topic" | "entity" | "technology" | "architecture" | "project";
  readonly status: "fresh" | "stale";
  readonly staleReason: StaleReason | null;
  readonly bodyMarkdown: string;
  readonly compiledAt: number;
  readonly updatedAt: number;
  readonly claims: readonly {
    readonly id: string;
    readonly ordinal: number;
    readonly claimText: string;
    readonly claimStatus: "supported" | "contradicted" | "stale";
    readonly confidence: number;
    readonly sources: readonly {
      readonly itemId: string;
      readonly spanId: string;
      readonly sourceRevision: number;
    }[];
  }[];
}

export type CellVerdict = "verified" | "inferred" | "missing" | "contradicted" | "stale";

export interface ComparisonMatrixRecord {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly title: string;
  readonly status: "fresh" | "stale";
  readonly staleReason: StaleReason | null;
  readonly criteria: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly cells: readonly {
    readonly id: string;
    readonly artifactId: string;
    readonly criterionKey: string;
    readonly valueText: string;
    readonly verdictStatus: CellVerdict;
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
  readonly envelopesCount: number;
  readonly affectedDossiers: readonly string[];
  readonly affectedMatrices: readonly string[];
}

/** `[busy, log, checkpointed]` as SQLite reports them: all zero once the log holds nothing. */
export type WalCheckpoint = readonly [number, number, number];

export interface PurgeReceipt {
  readonly ledgerId: string;
  readonly artifactId: string;
  readonly scope: string;
  readonly stateReached: "wal_purged" | "partial";
  readonly walCheckpoint: WalCheckpoint;
  /** What had to go, and whether it did. */
  readonly targets: readonly {
    readonly kind: "artifact" | "memory" | "envelope" | "copy" | "promotion";
    readonly id: string;
    readonly erased: boolean;
  }[];
}

/** What a restored backup needs to know to erase the same things again. */
export interface ErasureTombstone {
  readonly ledgerId: string;
  readonly scope: string;
  readonly requestedAt: number;
  readonly artifactId: string | null;
  readonly canonicalKey: string | null;
  readonly envelopeIds: readonly string[];
  readonly memoryIds: readonly string[];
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
  /** `null` for a retired draft, and for a licence this reader may not see. */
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
