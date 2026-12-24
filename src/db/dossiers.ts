import { MemoryNotFoundError } from "relembra";
import { readableScopes, requireWritable } from "../security/policy.js";
import type {
  CellVerdict,
  ComparisonMatrixRecord,
  DossierRecord,
  StaleReason,
  StudioPrincipal,
} from "../types.js";
import { columns, IN, list, newId, type Value } from "./sql.js";
import { markUsed, type Store } from "./store.js";

// Dossiers and comparisons hold statements about passages. Whether those still stand is read from
// the view `item_state`, never stored, so nothing has to be told when a source changes.

type Claim = DossierRecord["claims"][number];
type Cell = ComparisonMatrixRecord["cells"][number];

const DOSSIER = columns("d", "id scope slug title topic_kind body_markdown compiled_at updated_at");
const MATRIX = columns("m", "id scope slug title created_at updated_at");

/** All records in these scopes, newest first, or the one with this id or slug. An id wins. */
function selection(scopes: readonly string[], key: string | undefined): [string, Value[]] {
  return key === undefined
    ? [`WHERE scope ${IN} ORDER BY updated_at DESC, rowid DESC`, [list(scopes)]]
    : [
        `WHERE scope ${IN} AND (id = ? OR slug = ?) ORDER BY id = ? DESC, scope LIMIT 1`,
        [list(scopes), key, key, key],
      ];
}

interface Statement {
  readonly staleReason: StaleReason | null;
}

const staleReasonOf = (sourcePurgedAt: number | null, statements: readonly Statement[]) =>
  sourcePurgedAt === null
    ? (statements.find(({ staleReason }) => staleReason)?.staleReason ?? null)
    : "source_purged";

export function dossierOperations(store: Store) {
  const { sql, clock } = store;

  /** The source of a passage that a statement in this scope may cite: its current revision. */
  const citedArtifact = (scope: string, itemId: string, spanId: string | undefined): string => {
    const cited = sql.get<{ artifactId: string }>(
      `SELECT a.id AS artifactId FROM item i JOIN artifact a ON a.id = i.artifact_id
       WHERE i.id = ? AND a.scope = ? AND a.deleted_at IS NULL AND i.branch_status = 'canonical'
         AND (? IS NULL OR EXISTS (SELECT 1 FROM span WHERE id = ? AND item_id = i.id))`,
      itemId,
      scope,
      spanId,
      spanId,
    );
    if (!cited) throw new MemoryNotFoundError();
    return cited.artifactId;
  };

  const readDossiers = (scopes: readonly string[], key?: string): DossierRecord[] => {
    const [where, values] = selection(scopes, key);
    type Stored = Omit<DossierRecord, "claims" | "status" | "staleReason">;
    const dossiers = sql.all<Stored & { readonly sourcePurgedAt: number | null }>(
      `SELECT ${DOSSIER}, d.source_purged_at AS sourcePurgedAt FROM dossier d ${where}`,
      ...values,
    );
    // `confidence` is a column of its own: as JSON it would be rounded.
    type ClaimRow = Statement &
      Omit<Claim, "sources"> & { readonly dossierId: string; readonly sources: string };
    const claims = sql.all<ClaimRow>(
      `SELECT c.dossier_id AS dossierId, c.id, c.ordinal, c.claim_text AS claimText,
              c.claim_status AS claimStatus, c.confidence,
              json_group_array(json_object('itemId', st.item_id, 'spanId', s.id,
                'sourceRevision', st.revision) ORDER BY s.seq) AS sources,
              min(st.stale_reason) AS staleReason
       FROM dossier_claim c
       JOIN dossier_claim_source cs ON cs.claim_id = c.id
       JOIN span s ON s.id = cs.span_id
       JOIN item_state st ON st.item_id = s.item_id
       WHERE c.dossier_id ${IN} GROUP BY c.id ORDER BY c.dossier_id, c.ordinal`,
      list(dossiers.map(({ id }) => id)),
    );
    const byDossier = Map.groupBy(claims, ({ dossierId }) => dossierId);
    return dossiers.map(({ sourcePurgedAt, ...dossier }) => {
      const own = byDossier.get(dossier.id) ?? [];
      const staleReason = staleReasonOf(sourcePurgedAt, own);
      const claims = own.map(
        ({ dossierId: _, sources, staleReason: isStale, ...claim }): Claim => ({
          ...claim,
          ...(isStale && { claimStatus: "stale" }),
          sources: JSON.parse(sources) as Claim["sources"],
        }),
      );
      // Up to 0.11 a claim that went stale forgot what it had said, and stays so until rewritten.
      const isStale = staleReason || claims.some(({ claimStatus }) => claimStatus === "stale");
      return { ...dossier, status: isStale ? "stale" : "fresh", staleReason, claims };
    });
  };

  const readMatrices = (scopes: readonly string[], key?: string): ComparisonMatrixRecord[] => {
    const [where, values] = selection(scopes, key);
    type Stored = Omit<ComparisonMatrixRecord, "criteria" | "cells" | "status" | "staleReason">;
    const matrices = sql.all<
      Stored & { readonly criteria: string; readonly sourcePurgedAt: number | null }
    >(
      `SELECT ${MATRIX}, m.criteria_json AS criteria, m.source_purged_at AS sourcePurgedAt
       FROM comparison_matrix m ${where}`,
      ...values,
    );
    type CellRow = Statement & Cell & { readonly matrixId: string };
    const cells = sql.all<CellRow>(
      `SELECT c.matrix_id AS matrixId, c.id, c.artifact_id AS artifactId,
              c.criterion_key AS criterionKey, c.value_text AS valueText,
              c.verdict_status AS verdictStatus, c.item_id AS itemId, c.span_id AS spanId,
              COALESCE(st.stale_reason,
                CASE WHEN a.freshness_status <> 'fresh' THEN 'artifact_freshness_changed' END)
                AS staleReason
       FROM comparison_cell c JOIN artifact a ON a.id = c.artifact_id
       LEFT JOIN item_state st ON st.item_id = c.item_id
       WHERE c.matrix_id ${IN} ORDER BY c.rowid`,
      list(matrices.map(({ id }) => id)),
    );
    const byMatrix = Map.groupBy(cells, ({ matrixId }) => matrixId);
    return matrices.map(({ sourcePurgedAt, criteria, ...matrix }) => {
      const own = byMatrix.get(matrix.id) ?? [];
      const staleReason = staleReasonOf(sourcePurgedAt, own);
      // Only "verified" says something about the source as it is now.
      const cells = own.map(
        ({ matrixId: _, staleReason: isStale, ...cell }): Cell => ({
          ...cell,
          ...(isStale && cell.verdictStatus === "verified" && { verdictStatus: "stale" }),
        }),
      );
      return {
        ...matrix,
        status: staleReason ? "stale" : "fresh",
        staleReason,
        criteria: JSON.parse(criteria) as string[],
        cells,
      };
    });
  };

  /** Replaces what a slug holds, or starts it. Returns its id. */
  const upsert = (
    table: "dossier" | "comparison_matrix",
    prefix: string,
    { scope, slug }: { readonly scope: string; readonly slug: string },
    created: Readonly<Record<string, Value>>,
    content: Readonly<Record<string, Value>>,
  ): string => {
    const existing = sql.get<{ id: string }>(
      `SELECT id FROM ${table} WHERE scope = ? AND slug = ?`,
      scope,
      slug,
    );
    const id = existing?.id ?? newId(prefix);
    if (existing) sql.update(table, id, { ...content, source_purged_at: null });
    else sql.insert(table, { id, scope, slug, ...created, ...content });
    return id;
  };

  return {
    listDossiers(principal: StudioPrincipal, scopes?: readonly string[]): DossierRecord[] {
      return readDossiers(readableScopes(principal, scopes));
    },

    getDossierById(
      principal: StudioPrincipal,
      idOrSlug: string,
      scope?: string,
    ): DossierRecord | undefined {
      return readDossiers(readableScopes(principal, scope ? [scope] : []), idOrSlug)[0];
    },

    /** Saves a dossier an agent wrote, with the passages behind each of its claims. */
    compileDossier(
      principal: StudioPrincipal,
      input: {
        readonly scope: string;
        readonly slug: string;
        readonly title: string;
        readonly topicKind: DossierRecord["topicKind"];
        readonly bodyMarkdown: string;
        readonly claims: readonly {
          readonly claimText: string;
          readonly status: "supported" | "contradicted";
          readonly confidence?: number | undefined;
          readonly sources: readonly { readonly itemId: string; readonly spanId: string }[];
        }[];
      },
    ): DossierRecord {
      const { scope, slug, claims } = input;
      requireWritable(principal, scope);
      if (claims.length === 0) {
        throw new RangeError("a compiled dossier must include at least one span-backed claim");
      }
      if (claims.some(({ sources }) => sources.length === 0)) {
        throw new RangeError("every dossier claim requires at least one immutable span source");
      }
      return sql.transaction(() => {
        const cited = claims.flatMap(({ sources }) =>
          sources.map(({ itemId, spanId }) => citedArtifact(scope, itemId, spanId)),
        );
        const now = clock.now();
        const dossierId = upsert(
          "dossier",
          "dos",
          input,
          {},
          {
            title: input.title,
            topic_kind: input.topicKind,
            body_markdown: input.bodyMarkdown,
            compiled_at: now,
            updated_at: now,
          },
        );
        sql.run("DELETE FROM dossier_claim WHERE dossier_id = ?", dossierId);
        for (const [ordinal, claim] of claims.entries()) {
          const id = newId("dcl");
          sql.insert("dossier_claim", {
            id,
            dossier_id: dossierId,
            ordinal,
            claim_text: claim.claimText,
            claim_status: claim.status,
            confidence: claim.confidence ?? 1,
          });
          for (const spanId of new Set(claim.sources.map((source) => source.spanId))) {
            sql.insert("dossier_claim_source", { claim_id: id, span_id: spanId });
          }
        }
        markUsed(sql, new Set(cited), now);
        store.recordAudit({
          actor: principal.id,
          action: "dossier_compile",
          scope,
          resultCount: claims.length,
          detail: slug,
        });
        return readDossiers([scope], dossierId)[0] as DossierRecord;
      });
    },

    listComparisonMatrices(
      principal: StudioPrincipal,
      scopes?: readonly string[],
    ): ComparisonMatrixRecord[] {
      return readMatrices(readableScopes(principal, scopes));
    },

    getComparisonMatrix(
      principal: StudioPrincipal,
      idOrSlug: string,
    ): ComparisonMatrixRecord | undefined {
      return readMatrices(readableScopes(principal), idOrSlug)[0];
    },

    /** Saves how sources compare on each criterion. "Verified" needs the passage that shows it. */
    upsertComparisonMatrix(
      principal: StudioPrincipal,
      input: {
        readonly scope: string;
        readonly slug: string;
        readonly title: string;
        readonly criteria: readonly string[];
        readonly cells: readonly {
          readonly artifactId: string;
          readonly criterionKey: string;
          readonly valueText: string;
          readonly verdictStatus: CellVerdict;
          readonly itemId?: string | undefined;
          readonly spanId?: string | undefined;
        }[];
      },
    ): ComparisonMatrixRecord {
      const { scope, slug, cells } = input;
      requireWritable(principal, scope);
      return sql.transaction(() => {
        const inScope = "SELECT 1 FROM artifact WHERE id = ? AND scope = ? AND deleted_at IS NULL";
        for (const { artifactId, itemId, spanId, verdictStatus } of cells) {
          if (!sql.get(inScope, artifactId, scope)) throw new MemoryNotFoundError();
          if (spanId && !itemId) throw new RangeError("comparison cell spanId requires itemId");
          if (verdictStatus === "verified" && !(itemId && spanId)) {
            throw new RangeError("verified comparison cell requires itemId and spanId");
          }
          if (itemId && citedArtifact(scope, itemId, spanId || undefined) !== artifactId) {
            throw new MemoryNotFoundError();
          }
        }
        const now = clock.now();
        const matrixId = upsert(
          "comparison_matrix",
          "cmp",
          input,
          { created_at: now },
          { title: input.title, criteria_json: JSON.stringify(input.criteria), updated_at: now },
        );
        sql.run("DELETE FROM comparison_cell WHERE matrix_id = ?", matrixId);
        for (const cell of cells) {
          sql.insert("comparison_cell", {
            id: newId("cc"),
            matrix_id: matrixId,
            artifact_id: cell.artifactId,
            criterion_key: cell.criterionKey,
            value_text: cell.valueText,
            verdict_status: cell.verdictStatus,
            item_id: cell.itemId || undefined,
            span_id: cell.spanId || undefined,
          });
        }
        markUsed(sql, new Set(cells.map(({ artifactId }) => artifactId)), now);
        store.recordAudit({
          actor: principal.id,
          action: "compare",
          scope,
          resultCount: cells.length,
          detail: slug,
        });
        return readMatrices([scope], matrixId)[0] as ComparisonMatrixRecord;
      });
    },
  };
}
