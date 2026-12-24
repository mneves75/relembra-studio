import { expect, test } from "bun:test";
import { documentTerms } from "relembra";
import { queryTerms } from "../src/db/terms.js";
import { isCleanRoomVisible } from "../src/security/policy.js";
import type { CleanRoomTier, ItemKind } from "../src/types.js";
import { capture, principal, samples, withLibrary } from "./support.js";

const SCOPES = ["research/global", "project/alpha", "client/acme"];
const WORDS =
  "busca buscas índice índices relatório relatórios running runs wal_checkpoint sqlite C++ página de para não the".split(
    " ",
  );

/** BM25 from its definition: reads every text again and trusts no index. Best and newest first. */
function fullScan<T extends { readonly seq: number; readonly words: string }>(
  passages: readonly T[],
  query: string,
) {
  const documents = passages.map(({ words }) => documentTerms(words));
  const lengths = documents.map(({ lengthKept, lengthAll }) => lengthKept || lengthAll || 1);
  const average = lengths.reduce((sum, length) => sum + length, 0) / lengths.length;
  const rarity = (times: readonly number[]) => {
    const holders = times.filter((n) => n > 0).length;
    return Math.log(1 + (times.length - holders + 0.5) / (holders + 0.5));
  };
  const terms = queryTerms(query).map(({ word, stem }) => {
    const exact = documents.map((document) => document.exact.get(word)?.all ?? 0);
    const stems = documents.map((document) => document.stems.get(stem)?.kept ?? 0);
    return { exact, stems, exactRarity: rarity(exact), stemRarity: rarity(stems) };
  });
  return passages
    .map((passage, at) => {
      const relative = (lengths[at] ?? 1) / average;
      const parts = terms.map(({ exact, stems, exactRarity, stemRarity }) => {
        const times = exact[at] || stems[at] || 0;
        const weight = exact[at] ? exactRarity : stemRarity / 2;
        return (weight * times * 2.2) / (times + 1.2 * (0.25 + 0.75 * relative));
      });
      return { ...passage, score: parts.reduce((sum, part) => sum + part, 0) };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.seq - a.seq);
}

test("every score equals a full scan of what the reader may see, whatever else is saved", () => {
  let now = 1_000;
  return withLibrary(
    async ({ hub }) => {
      const next = samples(0x5ca9);
      const pick = <T>(values: readonly T[]) => values[next(values.length)] as T;
      const sentence = (most: number) =>
        Array.from({ length: 1 + next(most) }, () => pick(WORDS)).join(" ");
      const owner = principal("owner", SCOPES, { cleanRoomMode: "unrestricted" });

      interface Revision {
        readonly itemId: string;
        readonly kind: ItemKind;
        readonly tier: CleanRoomTier;
        readonly at: number;
      }
      interface Source {
        readonly id: string;
        readonly scope: string;
        readonly revisions: Revision[];
        fresh: boolean;
      }
      const sources = new Map<string, Source>();
      const allSpans = hub.db.prepare(
        `SELECT seq, id, item_id AS itemId, context_header || ' ' || text AS words FROM span`,
      );
      type Span = { seq: number; id: string; itemId: string; words: string };

      for (let step = 0; step < 90; step++) {
        now += 10;
        const scope = pick(SCOPES);
        const key = `${scope}/${next(9)}`;
        const kind = pick(["github_doc", "github_release"] as const);
        const { artifact } = capture(hub, owner, key, "", {
          scope,
          modality: "github_repo",
          repoCommitSha: "abcdef0",
          licenseSpdx: pick(["MIT", "AGPL-3.0-only", "NOASSERTION"]),
          items: [{ itemKind: kind, text: `${sentence(9)}\n# ${sentence(2)}\n${sentence(9)}` }],
        });
        const { id, cleanRoomTier: tier, currentItemId } = artifact;
        const source = sources.get(key) ?? { id, scope, revisions: [], fresh: true };
        source.revisions.push({ itemId: currentItemId ?? "", kind, tier, at: now });
        source.fresh = next(5) > 0;
        sources.set(key, source);
        if (!source.fresh) hub.recordCheck(owner, id, "stale");
        if (step % 30 === 29) {
          await hub.executePurge(owner, id, hub.planPurge(owner, id).confirmToken);
          sources.delete(key);
        }

        const scopes = SCOPES.filter(() => next(3) > 0);
        const reader = principal("reader", scopes, { cleanRoomMode: "unrestricted" });
        const cleanRoomMode = pick(["strict_mit", "standard", "unrestricted"] as const);
        const asOf = next(2) ? undefined : 1_000 + next(now - 990);
        const freshness = pick(["fresh_only", "all"] as const);
        const query = sentence(4);
        const [limit, maxPerArtifact] = [1 + next(8), 1 + next(2)];

        // Each kind has a history of its own.
        const visible = [...sources.values()]
          .filter((s) => scopes.includes(s.scope) && (s.fresh || freshness === "all"))
          .flatMap((s) =>
            (["github_doc", "github_release"] as const).map((ofKind) =>
              s.revisions.findLast((r) => r.kind === ofKind && r.at <= (asOf ?? now)),
            ),
          )
          .filter((r) => r !== undefined)
          // Reading a client's scope is always strict, and no scope is unrestricted by default.
          .filter((r) => {
            const strict = scopes.includes("client/acme") || cleanRoomMode === "strict_mit";
            const mode = strict ? "strict_mit" : "standard";
            return isCleanRoomVisible(mode, r.tier, r.kind, "github_repo");
          });
        const spans = allSpans.all() as unknown as Span[];
        const seen = spans.filter((s) => visible.some((r) => r.itemId === s.itemId));
        const perSource = new Map<string, number>();
        const expected = fullScan(seen, query)
          .filter(({ itemId }) => {
            const of = [...sources.values()].find((s) =>
              s.revisions.some((r) => r.itemId === itemId),
            );
            const before = perSource.get(of?.id ?? "") ?? 0;
            perSource.set(of?.id ?? "", before + 1);
            return before < maxPerArtifact;
          })
          .slice(0, limit);

        const found = hub.search(reader, {
          query,
          asOf,
          freshness,
          cleanRoomMode,
          limit,
          maxPerArtifact,
        });
        const shape = (hits: readonly { id: string; score: number }[]) =>
          hits.map(({ id: span, score }) => [span, score.toFixed(9)]);
        expect({
          step,
          hits: shape(found.hits.map((hit) => ({ ...hit, id: hit.spanId }))),
        }).toEqual({ step, hits: shape(expected) });
        expect(found.abstained).toBe(expected.length === 0);
      }
    },
    () => now,
  );
});

test("a search says why it found nothing, and never answers with stop words alone", () =>
  withLibrary(({ hub }) => {
    const owner = principal("owner", ["research/global"]);
    const reason = (query: string) => hub.search(owner, { query }).abstainReason;
    expect(reason(" ?! ")).toBe("empty_query");
    expect(reason("ranking")).toBe("no_candidates");
    capture(hub, owner, "ranking", "Como o ranking funciona a cada busca");
    expect(reason("ranking")).toBeUndefined();
    expect(reason("o que é a fotossíntese?")).toBe("no_matches");
    // With nothing else to look for, they are what was asked for.
    expect(reason("como a")).toBeUndefined();

    const near = hub.search(owner, { query: "ranking", minScore: 100 });
    expect(near).toMatchObject({ abstained: true, abstainReason: "below_min_score", hits: [] });
    expect(near.nearMisses).toMatchObject([{ title: "ranking" }]);
  }));

test("a brief holds the best passages that fit, whole, and is refused when nothing fits", () =>
  withLibrary(async ({ hub }) => {
    const owner = principal("owner", ["research/global"]);
    for (let n = 0; n < 6; n++) capture(hub, owner, `n${n}`, `Busca <${n}> ${"ação ".repeat(40)}`);
    const { hits } = hub.search(owner, { query: "busca" });
    const all = await hub.renderEvidence(owner, hits);
    expect(all.spanIds).toEqual(hits.map((hit) => hit.spanId));
    expect(all.text).not.toContain("<0>");
    const bytes = (text: string) => Buffer.byteLength(text);
    for (let budget = bytes(all.text); budget > 60; budget -= 251) {
      const { text, spanIds } = await hub.renderEvidence(owner, hits, budget);
      expect(bytes(text)).toBeLessThanOrEqual(budget);
      expect([...spanIds]).toEqual(all.spanIds.slice(0, spanIds.length));
      expect(text.match(/<\/evidence>/g) ?? []).toHaveLength(spanIds.length);
      const [another] = hits.slice(spanIds.length);
      if (another) {
        const more = await hub.renderEvidence(owner, hits.slice(0, spanIds.length + 1));
        expect(bytes(more.text)).toBeGreaterThan(budget);
      }
    }
    await expect(hub.renderEvidence(owner, hits, 10)).rejects.toThrow();
  }));
