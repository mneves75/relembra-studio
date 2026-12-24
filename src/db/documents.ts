import { MemoryNotFoundError, OpConflictError, type Trust } from "relembra";
import { computeLineDiff } from "../docs/diff.js";
import { docCanonicalKey, docPathFromCanonicalKey, normalizeDocPath } from "../docs/path.js";
import {
  cleanRoomFilter,
  isStudioOwner,
  readableScopes,
  requireOwner,
  requireWritable,
  strictestCleanRoomMode,
} from "../security/policy.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import { shredEnvelope } from "../security/vault.js";
import type {
  Artifact,
  ArtifactRevisionEntry,
  CleanRoomTier,
  DocumentDiffResult,
  DocumentDraftSummary,
  ItemKind,
  LivingDocumentSummary,
  Modality,
  StudioPrincipal,
} from "../types.js";
import { cleanRoomModeFor, scopePolicies } from "./governance.js";
import { IN, list, newId, type Value } from "./sql.js";
import {
  type ArtifactRef,
  addRevision,
  artifactById,
  assertNotPurging,
  assertUnusedOp,
  assertValidWhySaved,
  createRedactor,
  headOf,
  nextRevision,
  recordCapture,
  resolveArtifact,
  type Store,
} from "./store.js";

// Documents under a path, their drafts and their history. The states a draft goes through are in
// docs/formal/DocumentWorkflow.tla, the revision numbers in docs/formal/ItemRevision.tla.

const MAX_OPEN_DRAFTS_PER_SCOPE = 100;
const MAX_OPEN_DRAFTS_PER_DOCUMENT = 20;

/** What a revision says about how it came to be, in `item.metadata_json`. */
interface DraftNotes {
  readonly draftState: "open" | "published" | "discarded";
  readonly basedOnRevision: number;
  readonly proposedBy: string;
  readonly whySaved: string;
  readonly opId: string;
  readonly addedLines: number;
  readonly removedLines: number;
}

interface RevisionText {
  readonly id: string;
  readonly revision: number;
  readonly text: string;
  readonly supersedesId: string | null;
}

/** Text of a revision, with what a later one takes over from it. */
interface Content {
  readonly title: string;
  readonly text: string;
  readonly licenseSpdx: string | null;
  readonly cleanRoomTier: CleanRoomTier;
  readonly trust: Trust;
}

const CONTENT = `i.title, i.text, i.license_spdx AS licenseSpdx,
  i.clean_room_tier AS cleanRoomTier, i.trust`;

const pathOf = ({ canonicalKey }: { readonly canonicalKey: string }) =>
  docPathFromCanonicalKey(canonicalKey);

const cleanReason = (whySaved: string) =>
  scanAndRedactSecrets(assertValidWhySaved(whySaved)).redactedText;

function assertExpected(expected: number | undefined, current: number): void {
  if (expected !== undefined && expected !== current) throw new OpConflictError();
}

export function documentOperations(store: Store) {
  const { sql, clock } = store;

  const kindOf = (artifact: Artifact): ItemKind =>
    sql.get<{ kind: ItemKind }>("SELECT kind FROM item WHERE id = ?", artifact.currentItemId)
      ?.kind ?? "project_doc";

  /** Reads revisions of a source. One whose licence hides it answers like a missing source. */
  const revisionsOf = (principal: StudioPrincipal, artifact: Artifact) => {
    const mode = cleanRoomModeFor(sql, principal, [artifact.scope]);
    const read = (where: string, ...values: readonly Value[]) => {
      const row = sql.get<RevisionText & { readonly visible: 0 | 1 }>(
        `SELECT i.id, i.revision, i.text, i.supersedes_id AS supersedesId,
                ${cleanRoomFilter(mode)} AS visible
         FROM item i JOIN artifact a ON a.id = i.artifact_id
         WHERE a.id = ? AND i.branch_status <> 'retired_draft' AND ${where}`,
        artifact.id,
        ...values,
      );
      if (row && !row.visible) throw new MemoryNotFoundError();
      return row;
    };
    return {
      head: (kind: ItemKind) => read("i.kind = ? AND i.branch_status = 'canonical'", kind),
      numbered: (kind: ItemKind, revision: number) =>
        read("i.kind = ? AND i.revision = ?", kind, revision),
      openDraft: (id: string) => read("i.id = ? AND i.branch_status = 'draft'", id),
      byId: (id: string | null) => read("i.id = ?", id),
    };
  };

  const compare = (
    artifact: Artifact,
    from: Pick<RevisionText, "revision" | "text"> | undefined,
    to: Pick<RevisionText, "revision" | "text">,
    draftItemId: string | null,
  ): DocumentDiffResult => {
    const { id: artifactId, scope, canonicalKey } = artifact;
    const path = pathOf(artifact);
    const name = path ?? canonicalKey;
    const fromRevision = from?.revision ?? 0;
    const toRevision = to.revision;
    const diff = computeLineDiff(from?.text ?? "", to.text, {
      fromLabel: `${name}@v${fromRevision}`,
      toLabel: draftItemId ? `${name}@draft(v${toRevision})` : `${name}@v${toRevision}`,
    });
    const about = { artifactId, scope, path, canonicalKey, fromRevision, toRevision, draftItemId };
    return { ...about, ...diff };
  };

  /** Open drafts, newest first. They are always the author's own text, so no licence hides one. */
  const openDrafts = (where: string, ...values: readonly Value[]): DocumentDraftSummary[] =>
    sql
      .all<Omit<DocumentDraftSummary, "path" | "staleBase">>(
        `SELECT i.id AS itemId, a.id AS artifactId, a.scope, a.canonical_key AS canonicalKey,
                i.title, i.revision AS draftRevision,
                COALESCE(i.metadata_json ->> '$.basedOnRevision', 0) AS basedOnRevision,
                COALESCE(head.revision, 0) AS currentHeadRevision,
                COALESCE(i.metadata_json ->> '$.proposedBy', i.author_raw, 'unknown') AS proposedBy,
                COALESCE(i.metadata_json ->> '$.whySaved', '') AS whySaved,
                i.ingested_at AS createdAt,
                COALESCE(i.metadata_json ->> '$.addedLines', 0) AS addedLines,
                COALESCE(i.metadata_json ->> '$.removedLines', 0) AS removedLines
         FROM item i JOIN artifact a ON a.id = i.artifact_id
         LEFT JOIN item head ON head.artifact_id = a.id AND head.kind = i.kind
           AND head.branch_status = 'canonical'
         WHERE i.branch_status = 'draft' AND a.deleted_at IS NULL AND ${where}
         ORDER BY i.ingested_at DESC, i.seq DESC LIMIT 100`,
        ...values,
      )
      .map((draft) => ({
        ...draft,
        path: pathOf(draft),
        staleBase: draft.basedOnRevision !== draft.currentHeadRevision,
      }));

  const assertRoomForDraft = (scope: string, artifactId: string | undefined, path: string) => {
    const open = sql.get<{ inScope: number; inDocument: number | null }>(
      `SELECT count(*) AS inScope, sum(a.id = ?) AS inDocument
       FROM item i JOIN artifact a ON a.id = i.artifact_id
       WHERE i.branch_status = 'draft' AND a.scope = ?`,
      artifactId,
      scope,
    );
    if ((open?.inScope ?? 0) >= MAX_OPEN_DRAFTS_PER_SCOPE) {
      throw new RangeError(
        `open draft limit reached for scope "${scope}" (max ${MAX_OPEN_DRAFTS_PER_SCOPE})`,
      );
    }
    if ((open?.inDocument ?? 0) >= MAX_OPEN_DRAFTS_PER_DOCUMENT) {
      throw new RangeError(
        `open draft limit reached for document "${path}" (max ${MAX_OPEN_DRAFTS_PER_DOCUMENT})`,
      );
    }
  };

  /** Makes a text the current revision of a document, on the owner's word. */
  const commit = (
    principal: StudioPrincipal,
    artifact: Artifact,
    kind: ItemKind,
    { title, text, licenseSpdx, cleanRoomTier, trust }: Content,
    about: {
      readonly opId: string;
      readonly why: string;
      readonly metadata: Readonly<Record<string, unknown>>;
    },
  ) => {
    assertUnusedOp(sql, principal.id, about.opId);
    const at = clock.now();
    const added = addRevision(sql, {
      artifactId: artifact.id,
      kind,
      title,
      text,
      author: principal.id,
      licenseSpdx,
      cleanRoomTier,
      trust,
      metadata: { ...about.metadata, approvedBy: principal.id, whySaved: about.why },
      at,
    });
    sql.update("artifact", artifact.id, {
      title,
      license_spdx: licenseSpdx,
      clean_room_tier: cleanRoomTier,
      trust,
      last_fetched_at: at,
      last_checked_at: at,
      freshness_status: "fresh",
      current_item_id: added.id,
    });
    const ref = pathOf(artifact) ?? artifact.canonicalKey;
    recordCapture(store, principal, { artifactId: artifact.id, ...about, ref, at });
    return { ...added, artifact: artifactById(sql, artifact.id) as Artifact };
  };

  const retire = (draftItemId: string, notes: object) =>
    sql.update("item", draftItemId, {
      branch_status: "retired_draft",
      metadata_json: JSON.stringify(notes),
    });

  const listLivingDocumentsPage = (
    principal: StudioPrincipal,
    options: {
      readonly scopes?: readonly string[] | undefined;
      /** A folder or a document. */
      readonly prefix?: string | undefined;
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
    } = {},
  ) => {
    const scopes = readableScopes(principal, options.scopes);
    const limit = Math.max(1, Math.min(500, Math.trunc(options.limit ?? 100)));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const prefix = options.prefix?.trim().replace(/\/+$/, "");
    const key = prefix ? docCanonicalKey(prefix) : "doc:";
    const folder = prefix ? `${key}/` : key;

    // Each scope has its own rule for what a licence hides. Filtering here keeps pages full.
    const byMode = Map.groupBy(scopePolicies(sql, scopes), ({ cleanRoomMode }) =>
      strictestCleanRoomMode([principal.cleanRoomMode, cleanRoomMode]),
    );
    const visible = [...byMode.keys()].map(
      (mode) => `(a.scope ${IN} AND (i.id IS NULL OR ${cleanRoomFilter(mode)}))`,
    );
    const documents = sql.all<LivingDocumentSummary>(
      `SELECT a.id AS artifactId, a.scope, substr(a.canonical_key, 5) AS path,
              a.canonical_key AS canonicalKey, a.title, a.modality,
              COALESCE(i.revision, 0) AS currentRevision,
              (SELECT count(*) FROM item WHERE artifact_id = a.id AND branch_status = 'draft')
                AS openDraftsCount,
              a.freshness_status AS freshnessStatus, a.last_fetched_at AS updatedAt
       FROM artifact a LEFT JOIN item i ON i.id = a.current_item_id
       WHERE (${visible.join(" OR ") || "FALSE"}) AND a.deleted_at IS NULL
         AND (a.canonical_key = ? OR substr(a.canonical_key, 1, length(?)) = ?)
       ORDER BY a.last_fetched_at DESC, a.canonical_key, a.scope, a.id LIMIT ? OFFSET ?`,
      ...[...byMode.values()].map((policies) => list(policies.map(({ scope }) => scope))),
      key,
      folder,
      folder,
      limit,
      offset,
    );
    const nextOffset = offset + documents.length;
    return { documents, nextOffset, hasMore: documents.length === limit };
  };

  return {
    listLivingDocumentsPage,

    listLivingDocuments(
      principal: StudioPrincipal,
      options?: Parameters<typeof listLivingDocumentsPage>[1],
    ): LivingDocumentSummary[] {
      return listLivingDocumentsPage(principal, options).documents;
    },

    listArtifactRevisions(
      principal: StudioPrincipal,
      ref: ArtifactRef,
    ): { readonly artifact: Artifact; readonly revisions: readonly ArtifactRevisionEntry[] } {
      const artifact = resolveArtifact(sql, ref, principal.readable);
      const mode = cleanRoomModeFor(sql, principal, [artifact.scope]);
      const revisions = sql.all<ArtifactRevisionEntry>(
        `SELECT i.id AS itemId, i.revision,
                CASE i.branch_status WHEN 'retired_draft' THEN 'draft' ELSE i.branch_status END
                  AS branchStatus,
                i.supersedes_id AS supersedesId, i.ingested_at AS ingestedAt,
                i.text_hash AS textHash,
                COALESCE(i.metadata_json ->> '$.proposedBy', i.author_raw) AS authorRaw,
                COALESCE(i.metadata_json ->> '$.whySaved',
                  (SELECT why_saved FROM capture_event
                   WHERE artifact_id = i.artifact_id AND captured_at = i.ingested_at LIMIT 1))
                  AS whySaved,
                i.metadata_json ->> '$.basedOnRevision' AS basedOnRevision,
                i.metadata_json ->> '$.draftState' AS draftState,
                i.metadata_json ->> '$.rolledBackToRevision' AS rolledBackToRevision,
                CASE WHEN i.branch_status <> 'retired_draft' AND ${cleanRoomFilter(mode)}
                  THEN i.text END AS text
         FROM item i JOIN artifact a ON a.id = i.artifact_id
         WHERE a.id = ? AND i.kind = ? ORDER BY i.revision DESC`,
        artifact.id,
        kindOf(artifact),
      );
      return { artifact, revisions };
    },

    /**
     * Without options, what the current revision changed. A draft is compared with the current
     * revision, and revision 0 is the empty document.
     */
    diffArtifactRevisions(
      principal: StudioPrincipal,
      ref: ArtifactRef,
      options: {
        readonly fromRevision?: number | undefined;
        readonly toRevision?: number | undefined;
        readonly draftItemId?: string | undefined;
      } = {},
    ): DocumentDiffResult {
      const artifact = resolveArtifact(sql, ref, principal.readable);
      const kind = kindOf(artifact);
      const revisions = revisionsOf(principal, artifact);
      const { fromRevision, toRevision, draftItemId } = options;

      const newer = () => {
        if (draftItemId) return revisions.openDraft(draftItemId);
        return toRevision === undefined
          ? revisions.head(kind)
          : revisions.numbered(kind, toRevision);
      };
      const older = (to: RevisionText) => {
        if (fromRevision !== undefined) return revisions.numbered(kind, fromRevision);
        return draftItemId ? revisions.head(kind) : revisions.byId(to.supersedesId);
      };
      const to = newer();
      const from = to && older(to);
      if (!to || (fromRevision && !from)) throw new MemoryNotFoundError();
      return compare(artifact, from, to, draftItemId ? to.id : null);
    },

    listDocumentDrafts(
      principal: StudioPrincipal,
      options: {
        readonly scopes?: readonly string[] | undefined;
        readonly artifactId?: string | undefined;
      } = {},
    ): DocumentDraftSummary[] {
      const scopes = list(readableScopes(principal, options.scopes));
      return options.artifactId
        ? openDrafts(`a.scope ${IN} AND a.id = ?`, scopes, options.artifactId)
        : openDrafts(`a.scope ${IN}`, scopes);
    },

    /** Saves a text for the owner to approve. Until then no search finds it. */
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
      const { scope, opId } = input;
      requireWritable(principal, scope);
      const path = normalizeDocPath(input.docPath);
      const canonicalKey = docCanonicalKey(path);
      if (input.text.trim() === "") throw new RangeError("draft text cannot be empty");
      const redactor = createRedactor();
      const title = redactor.clean(input.title?.trim() || path);
      const text = redactor.clean(input.text.trim());
      const why = redactor.clean(assertValidWhySaved(input.whySaved));
      const taskContext = input.taskContext && redactor.clean(input.taskContext);
      const tags = input.tags?.map(redactor.clean);
      const trust: Trust = principal.trustCeiling === "untrusted" ? "untrusted" : "agent";
      const at = clock.now();

      return sql.transaction(() => {
        assertUnusedOp(sql, principal.id, opId);
        assertNotPurging(sql, scope, canonicalKey);
        const existing = sql.get<{ id: string; modality: Modality }>(
          `SELECT id, modality FROM artifact
           WHERE scope = ? AND canonical_key = ? AND deleted_at IS NULL`,
          scope,
          canonicalKey,
        );
        if (existing && !["local_doc", "agent_note"].includes(existing.modality)) {
          throw new OpConflictError();
        }
        assertRoomForDraft(scope, existing?.id, path);
        const artifactId = existing?.id ?? newId("art");
        if (!existing) {
          sql.insert("artifact", {
            id: artifactId,
            scope,
            modality: "local_doc",
            canonical_key: canonicalKey,
            title,
            first_ingested_at: at,
            last_fetched_at: at,
            last_checked_at: at,
            freshness_ttl_days: scopePolicies(sql, [scope])[0]?.defaultFreshnessDays,
            clean_room_tier: "owner_authored",
            trust,
          });
        }

        const artifact = resolveArtifact(sql, { artifactId }, principal.readable);
        const head = revisionsOf(principal, artifact).head("project_doc");
        const basedOnRevision = head?.revision ?? 0;
        assertExpected(input.expectedRevision, basedOnRevision);
        const { id, number: revision } = addRevision(sql, {
          artifactId,
          kind: "project_doc",
          draft: true,
          title,
          text,
          author: principal.id,
          licenseSpdx: null,
          cleanRoomTier: "owner_authored",
          trust,
          at,
        });
        const diff = compare(artifact, head, { revision, text }, id);
        const notes: DraftNotes = {
          draftState: "open",
          basedOnRevision,
          proposedBy: principal.id,
          whySaved: why,
          opId,
          addedLines: diff.addedLines,
          removedLines: diff.removedLines,
        };
        sql.update("item", id, { metadata_json: JSON.stringify(notes) });
        recordCapture(store, principal, {
          artifactId,
          opId,
          ref: path,
          why,
          taskContext,
          tags,
          at,
        });
        const [draft] = openDrafts("i.id = ?", id);
        if (!draft) throw new MemoryNotFoundError();
        return { artifact, draft, diff, secretsBlocked: redactor.blocked };
      });
    },

    publishDocumentDraft(
      principal: StudioPrincipal,
      input: {
        readonly draftItemId: string;
        readonly expectedRevision?: number | undefined;
        /** Publishes over a revision the draft was not written from. */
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
      requireOwner(principal);
      const { draftItemId, expectedRevision } = input;
      return sql.transaction(() => {
        type Draft = Content & {
          artifactId: string;
          kind: ItemKind;
          status: string;
          notes: string;
        };
        const draft = sql.get<Draft>(
          `SELECT ${CONTENT}, i.artifact_id AS artifactId, i.kind, i.branch_status AS status,
                  COALESCE(i.metadata_json, '{}') AS notes
           FROM item i JOIN artifact a ON a.id = i.artifact_id
           WHERE i.id = ? AND a.deleted_at IS NULL AND a.scope ${IN}`,
          draftItemId,
          list(principal.owned),
        );
        if (!draft) throw new MemoryNotFoundError();
        if (draft.status !== "draft") throw new OpConflictError();
        const artifact = artifactById(sql, draft.artifactId) as Artifact;
        assertNotPurging(sql, artifact.scope, artifact.canonicalKey);

        const notes = JSON.parse(draft.notes) as Partial<DraftNotes>;
        const current = headOf(sql, artifact.id, draft.kind)?.revision ?? 0;
        assertExpected(expectedRevision, current);
        if (!input.force) assertExpected(notes.basedOnRevision ?? 0, current);

        const published = commit(
          principal,
          artifact,
          draft.kind,
          { ...draft, trust: "owner" },
          {
            opId: input.opId ?? `publish_${draftItemId}`,
            why: cleanReason(
              input.whySaved ?? notes.whySaved ?? "Approved draft revision by owner",
            ),
            metadata: { publishedFromDraftId: draftItemId, proposedBy: notes.proposedBy ?? null },
          },
        );
        retire(draftItemId, {
          ...notes,
          draftState: "published",
          approvedBy: principal.id,
          publishedItemId: published.id,
          publishedRevision: published.number,
        });
        return {
          artifact: published.artifact,
          publishedRevision: published.number,
          publishedItemId: published.id,
          supersededItemId: published.superseded ?? null,
          spanCount: published.spanCount,
        };
      });
    },

    /** For the owner of the scope, and for whoever proposed the draft. */
    discardDocumentDraft(
      principal: StudioPrincipal,
      draftItemId: string,
    ): { readonly discarded: string; readonly artifactId: string; readonly scope: string } {
      const { scope, artifactId, isOrphan, envelopes } = sql.transaction(() => {
        const draft = sql.get<{ artifactId: string; scope: string; status: string; notes: string }>(
          `SELECT a.id AS artifactId, a.scope, i.branch_status AS status,
                  COALESCE(i.metadata_json, '{}') AS notes
           FROM item i JOIN artifact a ON a.id = i.artifact_id
           WHERE i.id = ? AND a.deleted_at IS NULL`,
          draftItemId,
        );
        if (!draft) throw new MemoryNotFoundError();
        const notes = JSON.parse(draft.notes) as Partial<DraftNotes>;
        const isOwner = isStudioOwner(principal) && principal.owned.includes(draft.scope);
        const isAuthor =
          notes.proposedBy === principal.id &&
          principal.readable.includes(draft.scope) &&
          principal.writable.includes(draft.scope);
        if (!isOwner && !isAuthor) throw new MemoryNotFoundError();
        if (draft.status !== "draft") throw new OpConflictError();

        retire(draftItemId, { ...notes, draftState: "discarded", discardedBy: principal.id });
        const about = `artifact=${draft.artifactId} draft=${draftItemId}`;
        // Up to 0.11 a draft had a sealed copy.
        const sealed = sql.all<{ id: string }>(
          "SELECT DISTINCT envelope_id AS id FROM item WHERE artifact_id = ? AND envelope_id IS NOT NULL",
          draft.artifactId,
        );
        const deleted = sql.run(
          `DELETE FROM artifact WHERE id = ? AND current_item_id IS NULL AND NOT EXISTS (
             SELECT 1 FROM item WHERE artifact_id = artifact.id AND branch_status <> 'retired_draft')`,
          draft.artifactId,
        );
        if (deleted === 1) {
          store.recordAudit({
            actor: principal.id,
            action: "shred",
            scope: draft.scope,
            resultCount: sealed.length,
            detail: `discard_orphan_draft draft=${draftItemId} artifact=${draft.artifactId}`,
          });
        }
        store.recordSecurityEvent({
          actor: principal.id,
          eventType: deleted === 1 ? "draft_orphan_discarded" : "draft_discarded",
          scope: draft.scope,
          outcome: deleted === 1 ? "shredded" : "discarded",
          detail: deleted === 1 ? `${about} envelopes=${sealed.length}` : about,
        });
        return { ...draft, isOrphan: deleted === 1, envelopes: sealed };
      });

      if (isOrphan) {
        for (const { id } of envelopes) shredEnvelope(store.studioDb.vaultDir, id);
        try {
          store.studioDb.walCheckpointTruncate();
        } catch {
          // Someone is reading. The log is emptied by the next checkpoint, or by a purge.
        }
      }
      return { discarded: draftItemId, artifactId, scope };
    },

    /** Makes an earlier revision the current one again, as a new revision. */
    rollbackArtifactRevision(
      principal: StudioPrincipal,
      input: ArtifactRef & {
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
      requireOwner(principal);
      const { toRevision, expectedRevision } = input;
      if (!Number.isInteger(toRevision) || toRevision < 1) {
        throw new RangeError("toRevision must be a positive integer");
      }
      const why = cleanReason(input.whySaved);
      return sql.transaction(() => {
        const artifact = resolveArtifact(sql, input, principal.owned);
        if (!pathOf(artifact)) {
          throw new RangeError("rollback is only supported for living documents");
        }
        assertNotPurging(sql, artifact.scope, artifact.canonicalKey);
        const kind = kindOf(artifact);
        const target = sql.get<Content>(
          `SELECT ${CONTENT} FROM item i WHERE i.artifact_id = ? AND i.kind = ? AND i.revision = ?
             AND i.branch_status IN ('canonical', 'superseded_branch')`,
          artifact.id,
          kind,
          toRevision,
        );
        if (!target) throw new MemoryNotFoundError();
        const current = headOf(sql, artifact.id, kind)?.revision ?? 0;
        assertExpected(expectedRevision, current);
        if (toRevision === current) throw new OpConflictError();

        const next = nextRevision(sql, artifact.id, kind);
        const restored = commit(principal, artifact, kind, target, {
          opId: input.opId ?? `rollback_${artifact.id}_${next}`,
          why,
          metadata: { rolledBackToRevision: toRevision, rolledBackFromRevision: current },
        });
        return {
          artifact: restored.artifact,
          newRevision: restored.number,
          restoredFromRevision: toRevision,
          itemId: restored.id,
        };
      });
    },
  };
}
