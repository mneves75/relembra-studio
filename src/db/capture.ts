import { OpConflictError, type Trust } from "relembra";
import { cleanOriginal } from "../connectors/original.js";
import { redactUrlSecrets } from "../security/canonicalize.js";
import { requireWritable, resolveSpdxAndTier } from "../security/policy.js";
import { passageCleaner, scanAndRedactSecrets } from "../security/secrets.js";
import { sealEnvelope, shredEnvelope } from "../security/vault.js";
import type { Artifact, CleanRoomTier, ItemKind, Modality, StudioPrincipal } from "../types.js";
import { scopePolicies } from "./governance.js";
import type { Passage } from "./passages.js";
import { newId } from "./sql.js";
import {
  addRevision,
  artifactById,
  assertNotPurging,
  assertValidWhySaved,
  createRedactor,
  headOf,
  recordCapture,
  type Store,
} from "./store.js";

export interface SourceItem {
  readonly itemKind: ItemKind;
  /** The title of the source when absent. */
  readonly title?: string | undefined;
  readonly text: string;
  /** For places that no heading shows, such as a page or a minute. */
  readonly passages?: readonly Passage[] | undefined;
}

/** What a connector reads from a source. In a new capture of it, `null` clears what was known. */
export interface ExtractedSource {
  readonly modality: Modality;
  readonly canonicalKey: string;
  readonly canonicalUrl?: string | null | undefined;
  readonly title: string;
  readonly authorOrChannel?: string | undefined;
  readonly publishedAt?: number | undefined;
  readonly httpEtag?: string | null | undefined;
  readonly httpLastModified?: string | null | undefined;
  readonly fileSha256?: string | null | undefined;
  /** The page or the captions as received. A PDF comes with all the text that was found in it. */
  readonly original?: string | { readonly bytes: Buffer; readonly text: string } | undefined;
  readonly repoFullName?: string | undefined;
  readonly repoDefaultBranch?: string | undefined;
  readonly repoCommitSha?: string | undefined;
  readonly licenseSpdx?: string | null | undefined;
  readonly declaredCleanRoomTier?: CleanRoomTier | undefined;
  readonly durationMs?: number | undefined;
  readonly doiOrArxiv?: string | undefined;
  /** What it says, by kind. A reader opens the first one. */
  readonly items: readonly [SourceItem, ...SourceItem[]];
}

export interface CaptureInput extends ExtractedSource {
  readonly opId: string;
  readonly scope: string;
  readonly rawSubmittedRef: string;
  readonly whySaved: string;
  readonly taskContext?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  /** The revision this one was written from. Anything newer in the library is a conflict. */
  readonly expectedRevision?: number | undefined;
}

export interface StoredCapture {
  readonly artifact: Artifact;
  /** An earlier request with the same id had already saved it. */
  readonly deduped: boolean;
  readonly revision: number;
  readonly secretsBlocked: number;
  readonly spanCount: number;
}

/** How long a source counts as fresh. Others follow the policy of their scope. */
const FRESH_DAYS: Partial<Record<Modality, number>> = {
  github_repo: 14,
  web_article: 60,
  pdf_paper: 180,
  video: 180,
};

const isDocument = (canonicalKey: string) => canonicalKey.startsWith("doc:");

/** A path has one current text, whatever a caller calls what it saves there. */
const kindOf = (input: CaptureInput, item: SourceItem): ItemKind =>
  isDocument(input.canonicalKey) ? "project_doc" : item.itemKind;

function cleanPassages(passages: readonly Passage[], cleanText: string): Passage[] {
  const cleanLines = passageCleaner(cleanText);
  return passages.map((passage) => {
    const fields = Object.entries(passage).map(([name, value]) => [
      name,
      typeof value === "string" ? scanAndRedactSecrets(value).redactedText : value,
    ]);
    const { text, ...place } = Object.fromEntries(fields) as Passage;
    return { ...place, text: cleanLines(text) };
  });
}

/** The parts of a capture that a person or a page wrote, without the secrets in them. */
function withoutSecrets(input: CaptureInput) {
  const redactor = createRedactor();
  const { clean } = redactor;
  const title = clean(input.title);
  const items = input.items.map((item) => {
    const text = clean(item.text);
    return {
      kind: kindOf(input, item),
      title: item.title === undefined ? title : clean(item.title),
      text,
      passages: item.passages && cleanPassages(item.passages, text),
    };
  });

  // Nothing can be removed from a PDF, so one that shows a secret is not kept.
  const keepClean = ({ bytes, text }: { readonly bytes: Buffer; readonly text: string }) =>
    clean(text) === text ? bytes : undefined;

  return {
    title,
    items,
    original:
      typeof input.original === "string"
        ? cleanOriginal(input.modality, input.original, clean)
        : input.original && keepClean(input.original),
    author: input.authorOrChannel && clean(input.authorOrChannel),
    ref: clean(redactUrlSecrets(input.rawSubmittedRef)),
    why: clean(input.whySaved),
    taskContext: input.taskContext && clean(input.taskContext),
    tags: input.tags?.map(clean),
    secretsBlocked: redactor.blocked,
  };
}

export function captureOperations(store: Store) {
  const { sql, clock } = store;
  const { vaultDir } = store.studioDb;

  /** What an earlier request with this id saved. The same id for another source is refused. */
  const savedBefore = (principal: StudioPrincipal, input: CaptureInput): Artifact | undefined => {
    const capture = sql.get<{ artifactId: string }>(
      "SELECT artifact_id AS artifactId FROM capture_event WHERE principal_id = ? AND op_id = ?",
      principal.id,
      input.opId,
    );
    if (!capture) return undefined;
    const artifact = artifactById(sql, capture.artifactId);
    if (artifact?.scope !== input.scope || artifact.canonicalKey !== input.canonicalKey) {
      throw new OpConflictError();
    }
    return artifact;
  };

  /** The revision a reader of this source has in front of them, or 0 before the first. */
  const revisionInUse = (artifactId: string | undefined, kind: ItemKind): number => {
    if (!artifactId) return 0;
    const head =
      headOf(sql, artifactId, kind) ??
      sql.get<{ revision: number }>(
        `SELECT i.revision FROM artifact a JOIN item i ON i.id = a.current_item_id
         WHERE a.id = ? AND i.branch_status = 'canonical'`,
        artifactId,
      );
    return head?.revision ?? 0;
  };

  return {
    /** `onStored` runs in the same transaction: if it throws, nothing is stored. */
    ingestExtractedArtifact(
      principal: StudioPrincipal,
      input: CaptureInput,
      onStored?: (stored: StoredCapture) => void,
    ): StoredCapture {
      const { scope, canonicalKey, modality, expectedRevision } = input;
      requireWritable(principal, scope);
      const isOwnText = modality === "agent_note" || modality === "local_doc";
      const { licenseSpdx, cleanRoomTier } = resolveSpdxAndTier(
        input.licenseSpdx,
        input.declaredCleanRoomTier ?? (isOwnText ? "owner_authored" : undefined),
      );
      const trust: Trust =
        modality === "agent_note" && principal.trustCeiling !== "untrusted" ? "agent" : "untrusted";
      const { original, items, secretsBlocked, ...safe } = withoutSecrets({
        ...input,
        whySaved: assertValidWhySaved(input.whySaved),
      });
      const envelopeId = original === undefined ? undefined : newId("env");
      const at = clock.now();

      const save = (): StoredCapture => {
        const known = savedBefore(principal, input);
        if (known) {
          return { artifact: known, deduped: true, revision: 1, secretsBlocked: 0, spanCount: 0 };
        }
        assertNotPurging(sql, scope, canonicalKey);
        const existing = sql.get<{ id: string }>(
          "SELECT id FROM artifact WHERE scope = ? AND canonical_key = ? AND deleted_at IS NULL",
          scope,
          canonicalKey,
        );
        const mainKind = kindOf(input, input.items[0]);
        if (
          expectedRevision !== undefined &&
          expectedRevision !== revisionInUse(existing?.id, mainKind)
        ) {
          throw new OpConflictError();
        }

        const about = {
          canonical_url: input.canonicalUrl,
          title: safe.title,
          author_or_channel: safe.author,
          published_at: input.publishedAt,
          last_fetched_at: at,
          last_checked_at: at,
          freshness_status: "fresh",
          http_etag: input.httpEtag,
          http_last_modified: input.httpLastModified,
          file_sha256: input.fileSha256,
          repo_full_name: input.repoFullName,
          repo_default_branch: input.repoDefaultBranch,
          repo_commit_sha: input.repoCommitSha,
          license_spdx: licenseSpdx,
          clean_room_tier: cleanRoomTier,
          duration_ms: input.durationMs,
          doi_or_arxiv: input.doiOrArxiv,
        };
        const artifactId = existing?.id ?? newId("art");
        if (existing) {
          // Only a document changes hands. Any other source stays as trusted as when it came in.
          const newTrust = isDocument(canonicalKey) ? trust : undefined;
          sql.update("artifact", artifactId, { ...about, trust: newTrust });
        } else {
          const [policy] = scopePolicies(sql, [scope]);
          sql.insert("artifact", {
            id: artifactId,
            scope,
            modality,
            canonical_key: canonicalKey,
            first_ingested_at: at,
            freshness_ttl_days: FRESH_DAYS[modality] ?? policy?.defaultFreshnessDays,
            trust,
            ...about,
          });
        }

        if (envelopeId && original !== undefined) sealEnvelope(vaultDir, envelopeId, original);
        const revisions = items.map((item) =>
          addRevision(sql, {
            artifactId,
            kind: item.kind,
            title: item.title,
            text: item.text,
            passages: item.passages,
            author: safe.author ?? null,
            licenseSpdx,
            cleanRoomTier,
            trust,
            commitSha: input.repoCommitSha,
            envelopeId,
            at,
          }),
        );
        sql.update("artifact", artifactId, {
          current_item_id: headOf(sql, artifactId, mainKind)?.id,
        });
        recordCapture(store, principal, { artifactId, opId: input.opId, at, ...safe });
        if (secretsBlocked > 0) {
          store.recordAudit({
            actor: principal.id,
            action: "ingest",
            scope,
            resultCount: secretsBlocked,
            detail: `redacted ${secretsBlocked} pre-ingest secrets`,
          });
        }
        return {
          artifact: artifactById(sql, artifactId) as Artifact,
          deduped: false,
          revision: Math.max(...revisions.map(({ number }) => number)),
          secretsBlocked,
          spanCount: revisions.reduce((sum, { spanCount }) => sum + spanCount, 0),
        };
      };

      try {
        return sql.transaction(() => {
          const stored = save();
          onStored?.(stored);
          return stored;
        });
      } catch (err) {
        // The row that would name this envelope was never written.
        if (envelopeId) shredEnvelope(vaultDir, envelopeId);
        throw err;
      }
    },
  };
}
