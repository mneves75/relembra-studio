import { MemoryNotFoundError } from "relembra";
import { cleanOriginal } from "../connectors/original.js";
import { cleanRoomFilter, readableScopes, requireWritable } from "../security/policy.js";
import { REDACTED } from "../security/secrets.js";
import { openEnvelope } from "../security/vault.js";
import type {
  Artifact,
  CaptureEvent,
  CemeteryStat,
  FreshnessStatus,
  Modality,
  SpanHit,
  StudioPrincipal,
} from "../types.js";
import { cleanRoomModeFor } from "./governance.js";
import { columns, IN, list } from "./sql.js";
import {
  ARTIFACT,
  type ArtifactRef,
  nextRevision,
  readSpans,
  resolveArtifact,
  type Store,
} from "./store.js";

const MAX_SPANS_SHOWN = 120;

const CAPTURE = columns(
  "c",
  "id artifact_id principal_id op_id raw_submitted_ref why_saved task_context captured_at",
);

const ORIGINAL_NAME: Partial<Record<Modality, string>> = {
  web_article: "original.html",
  link: "original.html",
  pdf_paper: "original.pdf",
  video: "original.vtt",
};

/** Reading the library, and relembra's memories where its own interface does not list them. */
export function libraryOperations(store: Store) {
  const { sql, clock } = store;

  /** The sealed original of a source, for whoever may read its text. */
  const originalOf = (principal: StudioPrincipal, artifact: Artifact) => {
    const name = ORIGINAL_NAME[artifact.modality];
    if (!name) return undefined;
    const mode = cleanRoomModeFor(sql, principal, [artifact.scope]);
    // Up to 0.11 a PDF was also kept when its text had shown a secret.
    const sealed = sql.get<{ envelopeId: string }>(
      `SELECT i.envelope_id AS envelopeId FROM item i JOIN artifact a ON a.id = i.artifact_id
       WHERE i.id = ? AND i.envelope_id IS NOT NULL
         AND (a.modality <> 'pdf_paper' OR instr(i.text, ?) = 0) AND ${cleanRoomFilter(mode)}`,
      artifact.currentItemId,
      REDACTED,
    );
    return sealed && { name, envelopeId: sealed.envelopeId };
  };

  return {
    listArtifacts(
      principal: StudioPrincipal,
      options: {
        readonly scopes?: readonly string[] | undefined;
        readonly limit?: number | undefined;
      } = {},
    ): Artifact[] {
      return sql.all<Artifact>(
        `SELECT ${ARTIFACT} FROM artifact a WHERE a.scope ${IN} AND a.deleted_at IS NULL
         ORDER BY a.first_ingested_at DESC, a.rowid DESC LIMIT ?`,
        list(readableScopes(principal, options.scopes)),
        options.limit ?? 100,
      );
    },

    /** A source with its current passages, and who saved it and why. */
    zoomArtifactOrSpan(
      principal: StudioPrincipal,
      input: { readonly artifactId?: string | undefined; readonly spanId?: string | undefined },
    ): {
      readonly artifact: Artifact;
      readonly captureEvents: readonly CaptureEvent[];
      readonly spans: readonly SpanHit[];
      /** `null` when only the text was kept. */
      readonly originalName: string | null;
    } {
      const ofSpan = sql.get<{ artifactId: string }>(
        `SELECT i.artifact_id AS artifactId FROM span s JOIN item i ON i.id = s.item_id
         WHERE s.id = ?`,
        input.spanId,
      );
      const artifact = resolveArtifact(
        sql,
        { artifactId: input.artifactId ?? ofSpan?.artifactId },
        principal.readable,
      );
      const captures = sql.all<Omit<CaptureEvent, "tags"> & { readonly tags: string }>(
        `SELECT ${CAPTURE}, COALESCE(c.tags_json, '[]') AS tags FROM capture_event c
         WHERE c.artifact_id = ? ORDER BY c.captured_at DESC, c.rowid DESC`,
        artifact.id,
      );
      const mode = cleanRoomModeFor(sql, principal, [artifact.scope]);
      const spans = readSpans(
        sql,
        `a.id = ? AND i.branch_status = 'canonical' AND ${cleanRoomFilter(mode)}
         ORDER BY i.seq, s.ordinal LIMIT ${MAX_SPANS_SHOWN}`,
        artifact.id,
      );
      return {
        artifact,
        captureEvents: captures.map((capture) => ({ ...capture, tags: JSON.parse(capture.tags) })),
        spans: [...spans.values()].map((span) => ({ ...span, score: 1 })),
        originalName: originalOf(principal, artifact)?.name ?? null,
      };
    },

    readOriginal(
      principal: StudioPrincipal,
      artifactId: string,
    ): { readonly name: string; readonly bytes: Buffer } {
      const artifact = resolveArtifact(sql, { artifactId }, principal.readable);
      const original = originalOf(principal, artifact);
      if (!original) throw new MemoryNotFoundError();
      const { name, envelopeId } = original;
      const bytes = openEnvelope(store.studioDb.vaultDir, envelopeId);
      if (artifact.modality === "pdf_paper") return { name, bytes };
      // Up to 0.11 a page was kept whatever its tags hid, and one in UTF-16 with a zero byte after
      // each letter, which hid its secrets too.
      const file = cleanOriginal(artifact.modality, bytes.toString("utf8").replaceAll("\0", ""));
      if (file === undefined) throw new MemoryNotFoundError();
      return { name, bytes: Buffer.from(file) };
    },

    /** A source with the text it has now, and the number its next revision will get. */
    readCurrent(principal: StudioPrincipal, ref: ArtifactRef) {
      const artifact = resolveArtifact(sql, ref, principal.readable);
      const mode = cleanRoomModeFor(sql, principal, [artifact.scope]);
      const head = sql.get<{ revision: number; text: string; textHash: string }>(
        `SELECT i.revision, i.text, i.text_hash AS textHash
         FROM item i JOIN artifact a ON a.id = i.artifact_id
         WHERE i.id = ? AND ${cleanRoomFilter(mode)}`,
        artifact.currentItemId,
      );
      return { artifact, head, nextRevision: nextRevision(sql, artifact.id, "project_doc") };
    },

    /** Notes what looking at a source again found. */
    recordCheck(principal: StudioPrincipal, artifactId: string, status: FreshnessStatus): void {
      requireWritable(principal, resolveArtifact(sql, { artifactId }, principal.readable).scope);
      sql.update("artifact", artifactId, {
        last_checked_at: clock.now(),
        freshness_status: status,
      });
    },

    /** How much of what was saved is ever used again. */
    getCemeteryStats(principal: StudioPrincipal, scopes?: readonly string[]): CemeteryStat[] {
      return sql.all<CemeteryStat>(
        `SELECT scope, modality, count(*) AS totalArtifacts, count(used_at) AS usedArtifacts,
                round(1.0 * count(used_at) / count(*), 4) AS reuseRate
         FROM artifact WHERE scope ${IN} AND deleted_at IS NULL
         GROUP BY scope, modality ORDER BY reuseRate, scope, modality`,
        list(readableScopes(principal, scopes)),
      );
    },

    memoryStats(principal: StudioPrincipal) {
      const scopes = sql.all<{ scope: string; count: number }>(
        `SELECT scope, count(*) AS count FROM memories WHERE status = 'live' AND scope ${IN}
         GROUP BY scope ORDER BY count DESC, scope`,
        list(principal.readable),
      );
      const liveMemories = scopes.reduce((sum, { count }) => sum + count, 0);
      return { liveMemories, scopesCount: scopes.length, scopes };
    },

    /** Every live memory, pinned ones first. */
    listMemories(principal: StudioPrincipal, scopes: readonly string[]) {
      return sql.all<{ id: string; scope: string; text: string; pinned: 0 | 1; trust: string }>(
        `SELECT id, scope, text, pinned, COALESCE(provenance ->> '$.trust', 'unknown') AS trust
         FROM memories WHERE status = 'live' AND scope ${IN}
         ORDER BY scope, pinned DESC, noted_at DESC`,
        list(readableScopes(principal, scopes)),
      );
    },
  };
}
