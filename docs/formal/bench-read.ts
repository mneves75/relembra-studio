import { tmpdir } from "node:os";
import { chunkStructuredMarkdown } from "../../src/db/chunker.ts";
import { openStudioDatabase } from "../../src/db/database.ts";
import { StudioHub } from "../../src/db/hub.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
const dir = mkdtempSync(join(tmpdir(), "studio-reads-"));
const scope = "research/global";
const principal = {
  id: "owner",
  readable: [scope],
  writable: [scope],
  owned: [scope],
  pinnable: [scope],
  promotable: [scope],
  actorKind: "human",
  trustCeiling: "owner",
  cleanRoomMode: "strict_mit",
  provenance: { agent: "agent", harness: "test", model: "test", host: "local" },
} as const;
const store = openStudioDatabase({
  dbPath: join(dir, "db", "studio.db"),
  vaultDir: join(dir, "vault"),
});
try {
  const hub = new StudioHub({ studioDb: store });
  for (const n of [1, 100, 1000]) {
    const readable = Array.from({ length: n }, (_, i) => `project/scope-${i}`);
    const reader = { ...principal, readable, owned: [] };
    const samples: number[] = [];
    let errors = 0;
    for (let i = 0; i < 26; i++) {
      const start = performance.now();
      const policies = hub.listScopePolicies(reader);
      if (i >= 5) samples.push(performance.now() - start);
      if (policies.length !== n || policies.some((p) => p.cleanRoomMode !== "standard")) errors++;
    }
    samples.sort((a, b) => a - b);
    console.log({ scopes: n, errors, median: samples[10], p95: samples[19] });
    assert.equal(errors, 0);
  }
  const a = hub.ingestExtractedArtifact(principal, {
    scope,
    modality: "web_article",
    opId: "seed",
    canonicalKey: "url:https://example.org/seed",
    rawSubmittedRef: "https://example.org/seed",
    whySaved: "Synthetic data for dashboard measurement",
    title: "Title",
    items: [
      {
        itemKind: "web_article",
        text: "Synthetic measurement record.",
        spans: chunkStructuredMarkdown({ title: "Title", text: "Synthetic measurement record." }),
      },
    ],
    extractorUsed: "synthetic",
    ssrfPolicyOk: true,
  });
  const source = store.db
    .prepare("SELECT item_id AS itemId, id AS spanId FROM span LIMIT 1")
    .get() as { itemId: string; spanId: string };
  const criteria = ["speed", "cost", "support"];
  let prev = 0;
  for (const n of [1, 100, 300]) {
    for (let i = prev; i < n; i++) {
      const slug = "slug-" + i,
        title = "Synthetic record " + i;
      hub.compileDossier(principal, {
        scope,
        slug,
        title,
        topicKind: "topic",
        bodyMarkdown: "x".repeat(1024),
        claims: Array.from({ length: 6 }, (_, j) => ({
          claimText: title + j,
          status: "supported",
          confidence: 1 / 3,
          sources: [source],
        })),
      });
      hub.upsertComparisonMatrix(principal, {
        scope,
        slug,
        title,
        criteria,
        cells: criteria.map((criterionKey) => ({
          artifactId: a.artifact.id,
          criterionKey,
          valueText: "synthetic",
          verdictStatus: "verified",
          ...source,
        })),
      });
    }
    prev = n;
    const samples: number[] = [];
    let expected: string | undefined;
    let errors = 0;
    for (let i = 0; i < 26; i++) {
      const begin = performance.now();
      const d = hub.listDossiers(principal);
      const m = hub.listComparisonMatrices(principal);
      const dt = performance.now() - begin;
      if (i >= 5) samples.push(dt);
      if (
        d.length !== n ||
        m.length !== n ||
        d.some(
          (x) =>
            x.claims.length !== 6 ||
            x.claims.some((c) => c.confidence !== 1 / 3 || c.sources.length !== 1),
        ) ||
        m.some((x) => x.cells.length !== 3)
      )
        errors++;
      const result = JSON.stringify([d, m]);
      expected ??= result;
      assert.equal(result, expected);
    }
    samples.sort((a, b) => a - b);
    console.log({ n, errors, median: samples[10], p95: samples[19], samples: samples.length });
    assert.equal(errors, 0);
  }
} finally {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
}
