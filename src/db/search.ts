import { BudgetError, EgressDeniedError, type EgressFilter } from "relembra";
import { cleanRoomFilter, readableScopes } from "../security/policy.js";
import { escapeXmlEvidence, sha256Hex, utf8Bytes } from "../text.js";
import type { CleanRoomMode, Modality, SearchResult, SpanHit, StudioPrincipal } from "../types.js";
import { cleanRoomModeFor } from "./governance.js";
import { IN, list, type Sql, type Value } from "./sql.js";
import { markUsed, readSpans, type Store } from "./store.js";
import { type QueryTerm, queryTerms } from "./terms.js";

const K1 = 1.2;
const B = 0.75;
/** What a word counts for when only its stem is there. */
const STEM_WEIGHT = 0.5;

export interface SearchQueryInput {
  readonly query: string;
  readonly scopes?: readonly string[] | undefined;
  readonly modality?: Modality | undefined;
  readonly freshness?: "fresh_only" | "all" | undefined;
  /** Searches the revisions that were current at this time. */
  readonly asOf?: number | undefined;
  readonly limit?: number | undefined;
  readonly maxPerArtifact?: number | undefined;
  readonly minScore?: number | undefined;
  readonly cleanRoomMode?: CleanRoomMode | undefined;
}

/** The spans a search may see. Position `n` of each list is about the same span. */
interface Eligible {
  readonly seqs: readonly number[];
  readonly lengths: readonly number[];
  readonly artifacts: readonly number[];
}

/** Filters before anything is counted: a text the reader may not see changes no score. */
function eligibleSpans(sql: Sql, scopes: string[], mode: CleanRoomMode, input: SearchQueryInput) {
  const where = [`a.scope ${IN}`, "a.deleted_at IS NULL", cleanRoomFilter(mode)];
  const values: Value[] = [list(scopes)];
  if (input.asOf === undefined) {
    where.push("i.branch_status = 'canonical'");
  } else {
    where.push(`i.revision = (SELECT max(revision) FROM item
      WHERE artifact_id = i.artifact_id AND kind = i.kind AND ingested_at <= ?
        AND branch_status IN ('canonical', 'superseded_branch'))`);
    values.push(input.asOf);
  }
  if (input.modality !== undefined) {
    where.push("a.modality = ?");
    values.push(input.modality);
  }
  if (input.freshness === "fresh_only") where.push("a.freshness_status = 'fresh'");

  // One row of three lists: reading thousands of rows one by one costs more than the search.
  const row = sql.get<{ seqs: string; lengths: string; artifacts: string }>(
    `SELECT json_group_array(s.seq) AS seqs, json_group_array(s.term_count) AS lengths,
            json_group_array(a.rowid) AS artifacts
     FROM artifact a JOIN item i ON i.artifact_id = a.id JOIN span s ON s.item_id = i.id
     WHERE ${where.join(" AND ")}`,
    ...values,
  );
  const read = (json = "[]") => JSON.parse(json) as number[];
  return { seqs: read(row?.seqs), lengths: read(row?.lengths), artifacts: read(row?.artifacts) };
}

/** BM25 over the eligible spans only. Best first; the newer span wins a tie. */
function rank(sql: Sql, { seqs, lengths, artifacts }: Eligible, terms: readonly QueryTerm[]) {
  const positions = new Map(seqs.map((seq, at) => [seq, at]));
  const count = (term: string, column: "words" | "stems") => {
    const times = new Uint32Array(seqs.length);
    let spans = 0;
    const row = sql.get<{ docs: string }>(
      "SELECT json_group_array(doc) AS docs FROM span_vocab WHERE term = ? AND col = ?",
      term,
      column,
    );
    for (const seq of JSON.parse(row?.docs ?? "[]") as number[]) {
      const at = positions.get(seq);
      if (at === undefined) continue;
      if (times[at] === 0) spans += 1;
      times[at] = (times[at] ?? 0) + 1;
    }
    return { times, idf: Math.log(1 + (seqs.length - spans + 0.5) / (spans + 0.5)) };
  };

  const average = lengths.reduce((sum, length) => sum + length, 0) / seqs.length;
  const scores = new Float64Array(seqs.length);
  for (const { word, stem } of terms) {
    const exact = count(word, "words");
    const stems = count(stem, "stems");
    for (const [at, length] of lengths.entries()) {
      const times = exact.times[at] || stems.times[at];
      if (!times) continue;
      const weight = exact.times[at] ? exact.idf : STEM_WEIGHT * stems.idf;
      const norm = K1 * (1 - B + (B * length) / average);
      scores[at] = (scores[at] ?? 0) + (weight * times * (K1 + 1)) / (times + norm);
    }
  }
  return seqs
    .map((seq, at) => ({ seq, artifact: artifacts[at] ?? 0, score: scores[at] ?? 0 }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.seq - a.seq);
}

export function searchOperations(store: Store) {
  const { sql, clock, egress } = store;

  return {
    search(principal: StudioPrincipal, input: SearchQueryInput): SearchResult {
      const { query, limit = 10, maxPerArtifact = 2, minScore = 0 } = input;
      const scopes = readableScopes(principal, input.scopes);
      const mode = cleanRoomModeFor(sql, principal, scopes, input.cleanRoomMode);
      const about = { query, scopes, effectiveCleanRoomMode: mode };
      const terms = queryTerms(query);
      const [firstScope] = scopes;
      if (firstScope === undefined || terms.length === 0) {
        const abstainReason = "empty_query";
        return { ...about, abstained: true, abstainReason, hits: [], nearMisses: [] };
      }

      const eligible = eligibleSpans(sql, scopes, mode, input);
      const ranked = rank(sql, eligible, terms);
      const perArtifact = new Map<number, number>();
      const best = ranked
        .filter(({ score }) => score > minScore)
        .filter(({ artifact }) => {
          const before = perArtifact.get(artifact) ?? 0;
          perArtifact.set(artifact, before + 1);
          return before < maxPerArtifact;
        })
        .slice(0, limit);

      const shown = best.length > 0 ? best : ranked.slice(0, 3);
      const spans = readSpans(sql, `s.seq ${IN}`, list(shown.map(({ seq }) => seq)));
      const hits = shown.flatMap(({ seq, score }): SpanHit[] => {
        const span = spans.get(seq);
        return span ? [{ ...span, score }] : [];
      });

      // One transaction: every commit waits for the disk.
      sql.transaction(() => {
        if (best.length > 0) markUsed(sql, new Set(hits.map((h) => h.artifactId)), clock.now());
        store.recordAudit({
          actor: principal.id,
          action: "search",
          scope: firstScope,
          queryHash: sha256Hex(query),
          resultCount: best.length,
        });
      });

      if (best.length > 0) return { ...about, abstained: false, hits, nearMisses: [] };
      const abstainReason =
        eligible.seqs.length === 0
          ? "no_candidates"
          : ranked.length === 0
            ? "no_matches"
            : "below_min_score";
      return { ...about, abstained: true, abstainReason, hits: [], nearMisses: hits };
    },

    /** The passages as a brief for a model: as many of them, best first, as fit in the budget. */
    async renderEvidence(
      principal: StudioPrincipal,
      hits: readonly SpanHit[],
      budgetBytes = 9_500,
      filter: EgressFilter = egress,
    ): Promise<{ readonly text: string; readonly spanIds: readonly string[] }> {
      if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 1) {
        throw new RangeError("budgetBytes must be a positive integer");
      }
      const lines = hits.map((hit) => {
        const attributes = {
          span: hit.spanId,
          artifact: hit.artifactId,
          scope: hit.scope,
          trust: hit.trust,
          freshness: hit.freshnessStatus,
          tier: hit.cleanRoomTier,
          cite: hit.citation,
        };
        const tag = Object.entries(attributes)
          .map(([name, value]) => ` ${name}="${escapeXmlEvidence(value)}"`)
          .join("");
        return `<evidence${tag}>${escapeXmlEvidence(hit.text)}</evidence>`;
      });

      /** The brief with the first `count` passages, or `undefined` when that is too long. */
      const render = async (count: number) => {
        const brief = ["<knowledge_brief>", ...lines.slice(0, count), "</knowledge_brief>"];
        const decision = await filter(brief.join("\n"), principal);
        if (decision.allow !== true) throw new EgressDeniedError(String(decision.reason));
        return utf8Bytes(decision.text) <= budgetBytes ? decision.text : undefined;
      };

      let fits = 0;
      let text = await render(lines.length);
      if (text !== undefined) return { text, spanIds: hits.map((hit) => hit.spanId) };
      text = await render(0);
      if (text === undefined) throw new BudgetError(budgetBytes);
      for (let tooMany = lines.length; tooMany - fits > 1; ) {
        const middle = Math.floor((fits + tooMany) / 2);
        const longer = await render(middle);
        if (longer === undefined) tooMany = middle;
        else [fits, text] = [middle, longer];
      }
      return { text, spanIds: hits.slice(0, fits).map((hit) => hit.spanId) };
    },
  };
}
