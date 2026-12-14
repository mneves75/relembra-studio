import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryNotFoundError, OpConflictError } from "relembra";
import { IngestJobRunner } from "../src/connectors/runner.js";
import { chunkStructuredMarkdown } from "../src/db/chunker.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { OrgDirectory } from "../src/org/directory.js";
import {
  generateCsprngToken,
  resolveSpdxAndTier,
  TokenPolicyStore,
} from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

function samples(seed: number) {
  return (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * bound);
  };
}

const scopes = ["research/global", "project/alpha"];
const owner: StudioPrincipal = {
  id: "owner",
  readable: scopes,
  writable: scopes,
  owned: scopes,
  promotable: scopes,
  pinnable: scopes,
  actorKind: "human",
  trustCeiling: "owner",
  cleanRoomMode: "strict_mit",
  provenance: { agent: "test", harness: "test", model: "test", host: "local" },
};

async function withHub(run: (hub: StudioHub, other: StudioHub) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "studio-property-"));
  try {
    const studioDb = openStudioDatabase({
      dbPath: join(root, "db", "store.db"),
      vaultDir: join(root, "vault"),
    });
    try {
      await run(new StudioHub({ studioDb }), new StudioHub({ studioDb }));
    } finally {
      await studioDb.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function captureRevision(hub: StudioHub, index: number, copies = 1, scope = "research/global") {
  return hub.ingestExtractedArtifact(owner, {
    scope,
    opId: `${scope}-capture-${index}`,
    modality: "web_article",
    canonicalKey: "url:https://example.org/source",
    rawSubmittedRef: "https://example.org/source",
    whySaved: "Measure synthetic source transitions",
    title: "Source",
    extractorUsed: "synthetic",
    ssrfPolicyOk: true,
    items: Array.from({ length: copies }, (_, copy) => {
      const text = `A synthetic source for the decision test. Version ${index} copy ${copy}.`;
      return {
        itemKind: "web_article" as const,
        text,
        spans: chunkStructuredMarkdown({ title: "Source", text }),
      };
    }),
  });
}

function seedArticle(hub: StudioHub, scope: string) {
  const { artifact } = captureRevision(hub, 1, 1, scope);
  const span = hub.zoomArtifactOrSpan(owner, { artifactId: artifact.id }).spans[0];
  if (!span) throw new Error("expected indexed source");
  return { artifactId: artifact.id, itemId: span.itemId, spanId: span.spanId };
}

test("policy lists agree with independent reads, including implicit and owner-only scopes", () =>
  withHub(async (hub) => {
    const next = samples(0x5011);
    hub.setScopePolicy(owner, {
      scope: "project/alpha",
      cleanRoomMode: "unrestricted",
      retentionDays: 8,
    });
    for (let i = 0; i < 12; i++) {
      const choices = [...scopes, "client/default", "project/default"];
      const readable = choices.filter(() => next(2));
      const owned = choices.filter(() => next(2));
      const actor = { ...owner, readable, owned };
      const expected = [...new Set([...readable, ...owned])]
        .sort()
        .map((s) => hub.getScopePolicy(actor, s));
      expect(hub.listScopePolicies(actor)).toEqual(expected);
    }
  }));

test("a fact has one decision, even before note resolves", () =>
  withHub(async (hub, other) => {
    const next = samples(0xface);
    const scope = "research/global";
    const source = seedArticle(hub, scope);
    const note = hub.relembra.note.bind(hub.relembra);
    let gate: Promise<void> = Promise.resolve();
    (hub.relembra as { note: typeof note }).note = async (principal, input) => {
      await gate;
      return note(principal, input);
    };
    for (let i = 0; i < 12; i++) {
      const { id } = hub.proposeFactCandidate(owner, {
        scope,
        ...source,
        proposedText: `A synthetic observation number ${i}`,
      });
      const approve = () => hub.approveFactToRelembra(owner, { factId: id });
      const reject = () => other.rejectFactCandidate(owner, id);
      const accepted = next(2) === 1;
      if (accepted) {
        const deferred = Promise.withResolvers<void>();
        gate = deferred.promise;
        const pending = approve();
        try {
          await other.reconcilePendingPromotions(owner);
          expect(reject).toThrow(OpConflictError);
          await expect(other.approveFactToRelembra(owner, { factId: id })).rejects.toThrow(
            OpConflictError,
          );
        } finally {
          deferred.resolve();
          await pending;
        }
      } else {
        reject();
      }
      await expect(approve()).rejects.toThrow(OpConflictError);
      expect(reject).toThrow(OpConflictError);
      expect(hub.db.prepare("SELECT status FROM fact WHERE id = ?").get(id)?.["status"]).toBe(
        accepted ? "accepted" : "rejected",
      );
      expect(
        hub.db
          .prepare("SELECT count(*) AS n FROM memory_citation_bridge WHERE fact_id = ?")
          .get(id)?.["n"],
      ).toBe(Number(accepted));
    }
  }));

test("a lost note acknowledgement cannot leave two live memories after retry", () =>
  withHub(async (hub, other) => {
    const scope = "research/global";
    const source = seedArticle(hub, scope);
    const note = hub.relembra.note.bind(hub.relembra);
    for (const committed of [false, true]) {
      const { id: factId } = hub.proposeFactCandidate(owner, {
        scope,
        ...source,
        proposedText: `Lost acknowledgement after note commit: ${committed}`,
      });
      (hub.relembra as { note: typeof note }).note = async (principal, input) => {
        if (committed) await note(principal, input);
        throw new Error("lost acknowledgement");
      };
      await expect(hub.approveFactToRelembra(owner, { factId })).rejects.toThrow(
        "lost acknowledgement",
      );
      const retry = () => other.approveFactToRelembra(owner, { factId });
      if (committed) {
        await expect(retry()).rejects.toThrow(OpConflictError);
        expect(() => other.rejectFactCandidate(owner, factId)).toThrow(OpConflictError);
        expect((await other.reconcilePendingPromotions(owner)).redacted).toBe(1);
      }
      await retry();
    }
    expect(
      hub.db.prepare("SELECT count(*) AS n FROM memories WHERE status <> 'redacted'").get()?.["n"],
    ).toBe(2);
  }));

test("an owner can explicitly recover interrupted reviews before or after note commit", () =>
  withHub(async (hub) => {
    const scope = "research/global";
    const source = seedArticle(hub, scope);
    const token = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(token, owner);
    const server = await startStudioHttpServer({ hub, tokenStore, host: "127.0.0.1", port: 0 });
    const post = (path: string) =>
      fetch(`${server.url}/api/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
      });
    try {
      const operations: string[] = [];
      for (const committed of [true, false]) {
        const text = `Synthetic review interrupted after note commit: ${committed}`;
        const { id: factId } = hub.proposeFactCandidate(owner, {
          scope,
          ...source,
          proposedText: text,
        });
        const opId = `promote_${factId}`;
        hub.db
          .prepare(`INSERT INTO deletion_ledger(id,scope,requested_at,reason,status,proof_json)
          VALUES (?,?,?,'pending_fact_promotion','running',?)`)
          .run(
            `crash_${factId}`,
            scope,
            Date.now(),
            JSON.stringify({ factId, ...source, opId, principalId: owner.id }),
          );
        const orphan = committed
          ? await hub.relembra.note(owner, {
              scope,
              text,
              opId,
              provenance: {
                ...owner.provenance,
                trust: "owner",
                source: `studio:${source.itemId}:${source.spanId}`,
              },
            })
          : undefined;
        const blocked = await post(`facts/${factId}/approve`);
        const live = hub.db.prepare("SELECT 1 FROM memories WHERE id = ? AND status <> 'redacted'");
        if (orphan) expect(live.get(orphan.id)).toBeDefined();
        expect(blocked.status).toBe(409);
        expect(() => hub.rejectFactCandidate(owner, factId)).toThrow(OpConflictError);
        expect((await post("purge/resume")).status).toBe(200);
        if (orphan) expect(live.get(orphan.id)).toBeUndefined();
        const retry = await post(`facts/${factId}/approve`);
        expect(retry.status).toBe(200);
        const { promoted } = (await retry.json()) as { promoted: { memoryId: string } };
        expect(promoted.memoryId).not.toBe(orphan?.id);
        expect(live.get(promoted.memoryId)).toBeDefined();
        const op = hub.db
          .prepare("SELECT op_id FROM ops WHERE memory_id = ?")
          .get(promoted.memoryId);
        if (typeof op?.["op_id"] !== "string") throw new Error("Missing promotion operation");
        operations.push(op["op_id"]);
        const decided = await post(`facts/${factId}/reject`);
        expect(decided.status).toBe(409);
        expect(await blocked.json()).toMatchObject({
          message: expect.stringContaining("being promoted"),
        });
        expect(await decided.json()).toMatchObject({
          message: expect.stringContaining("already been decided"),
        });
      }
      const plan = hub.planPurge(owner, source.artifactId);
      const receipt = await hub.executePurge(owner, source.artifactId, plan.confirmToken);
      const tombstone = hub
        .exportErasureTombstones(owner)
        .find((t) => t.ledgerId === receipt.ledgerId);
      expect(tombstone?.opRefs.map((ref) => ref.opId).sort()).toEqual(operations.sort());
    } finally {
      await server.close();
    }
  }));

test("lists preserve scoped results, claim order, empty cells and unrounded confidence", () =>
  withHub(async (hub) => {
    const next = samples(0x13);
    for (const scope of scopes) {
      const source = seedArticle(hub, scope);
      for (let i = 0; i < 5; i++) {
        const common = { scope, slug: `shared-${i}`, title: `Record ${scope} ${i}` };
        const claims = Array.from({ length: next(5) + 1 }, (_, j) => ({
          claimText: `Claim ${j}`,
          status: "supported" as const,
          confidence: 1 / (j + 3),
          sources: [source],
        }));
        const dossier = hub.compileDossier(owner, {
          ...common,
          bodyMarkdown: "Body",
          topicKind: "topic",
          claims,
        });
        expect(dossier.claims.map((c) => c.confidence)).toEqual(claims.map((c) => c.confidence));
        const criteria = Array.from({ length: i }, (_, j) => `criterion-${j}`);
        hub.upsertComparisonMatrix(owner, {
          ...common,
          criteria,
          cells: criteria.map((criterionKey, j) =>
            j
              ? { ...source, criterionKey, valueText: "Value", verdictStatus: "verified" }
              : {
                  artifactId: source.artifactId,
                  criterionKey,
                  valueText: "",
                  verdictStatus: "missing",
                },
          ),
        });
      }
    }
    expect(hub.listDossiers(owner, scopes)).toHaveLength(10);
    expect(hub.listComparisonMatrices(owner, scopes)).toHaveLength(10);
    for (const scope of scopes) {
      const dossiers = hub.listDossiers(owner, [scope, scope]);
      const matrices = hub.listComparisonMatrices(owner, [scope, scope]);
      expect(dossiers).toHaveLength(5);
      expect(matrices).toHaveLength(5);
      for (const d of dossiers) {
        expect(d.scope).toBe(scope);
        expect(hub.getDossierById(owner, d.slug, scope)).toEqual(d);
        expect(d.claims.map((c) => c.ordinal)).toEqual(d.claims.map((_, j) => j));
      }
      for (const m of matrices) {
        expect(m.scope).toBe(scope);
        expect(hub.getComparisonMatrix(owner, m.id)).toEqual(m);
        expect(hub.getComparisonMatrix({ ...owner, readable: [scope] }, m.slug)).toEqual(m);
        expect(m.cells).toHaveLength(m.criteria.length);
        if (m.criteria.length) {
          expect(m.cells.find((c) => c.verdictStatus === "missing")).toMatchObject({
            itemId: null,
            spanId: null,
          });
        }
      }
    }
  }));

test("HN-01/02/03: foreign and missing references yield the same result", () =>
  withHub(async (hub) => {
    const next = samples(0x203);
    const source = seedArticle(hub, "research/global");
    const scope = "project/alpha";
    const local = seedArticle(hub, scope);
    const localOwner = { ...owner, owned: [scope] };
    for (let i = 0; i < 8; i++) {
      const { id } = hub.proposeFactCandidate(owner, {
        scope: "research/global",
        ...source,
        proposedText: `Source ${i}`,
      });
      for (const factId of [id, `missing-${next(1e6)}`]) {
        expect(() => hub.rejectFactCandidate(localOwner, factId)).toThrow(MemoryNotFoundError);
        await expect(hub.approveFactToRelembra(localOwner, { factId })).rejects.toThrow(
          MemoryNotFoundError,
        );
      }
      const foreign = next(2) === 0 ? source : { ...local, spanId: source.spanId };
      for (const invalid of [foreign, { ...foreign, spanId: `missing-${next(1e6)}` }]) {
        expect(() =>
          hub.proposeFactCandidate(owner, {
            scope,
            ...invalid,
            proposedText: "Synthetic candidate",
          }),
        ).toThrow(MemoryNotFoundError);
        expect(() =>
          hub.compileDossier(owner, {
            scope,
            title: "Title",
            slug: "slug",
            bodyMarkdown: "Body",
            topicKind: "topic",
            claims: [{ claimText: "Claim", status: "supported", sources: [invalid] }],
          }),
        ).toThrow(MemoryNotFoundError);
        expect(() =>
          hub.upsertComparisonMatrix(owner, {
            scope,
            title: "Title",
            slug: "slug",
            criteria: ["size"],
            cells: [
              { ...invalid, criterionKey: "size", valueText: "Small", verdictStatus: "verified" },
            ],
          }),
        ).toThrow(MemoryNotFoundError);
      }
    }
  }));

test("SEC-03: passive checks never extend either expiry deadline", () =>
  withHub(async (hub) => {
    let now = 0;
    const next = samples(0x03);
    const directory = new OrgDirectory(hub.db, { clock: { now: () => now } });
    const member = directory.addMember({ email: "example@example.org", displayName: "Member" });
    for (let i = 0; i < 12; i++) {
      const ttlMs = 10000 + next(5000);
      const idleTtlMs = ttlMs - next(4000);
      const start = now;
      const { token } = directory.issueToken(member.id, { ttlMs, idleTtlMs });
      const check = (touchLastUsed = false) =>
        Boolean(directory.authenticate(`Bearer ${token}`, { touchLastUsed }));
      now = start + idleTtlMs - 1;
      const active = i % 2 === 0;
      expect(check(active)).toBe(true);
      now = start + (active ? ttlMs : idleTtlMs);
      expect(check()).toBe(false);
    }
  }));

test("F-01: oversized SPDX expressions never imply a license", () => {
  const next = samples(0xf01);
  for (let i = 0; i < 64; i++) {
    const n = next(1024) + 257;
    expect(resolveSpdxAndTier(`${" ".repeat(n)}MIT`).cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier(`${"(".repeat(n)}MIT${")".repeat(n)}`).cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier(`${" ".repeat(next(20))}MIT`).cleanRoomTier).toBe("permissive");
  }
});

test("capture advances beyond every reserved revision but supersedes only a live head", () =>
  withHub(async (hub, other) => {
    const next = samples(0xf01d);
    let head = captureRevision(hub, 1).artifact.currentItemId;
    for (let revision = 2; revision <= 15; revision++) {
      const transition = next(3);
      if (transition === 1)
        hub.db.prepare("UPDATE item SET branch_status = 'draft' WHERE id = ?").run(head);
      if (transition === 2) hub.db.prepare("UPDATE item SET deleted_at = 1 WHERE id = ?").run(head);
      const result = captureRevision(other, revision);
      expect(result.revision).toBe(revision);
      const row = hub.db
        .prepare("SELECT supersedes_id FROM item WHERE id = ?")
        .get(result.artifact.currentItemId);
      expect(row?.["supersedes_id"]).toBe(transition === 0 ? head : null);
      head = result.artifact.currentItemId;
      expect(captureRevision(hub, revision).deduped).toBe(true);
    }
  }));

test("the primary item stays canonical across repeated kinds in one capture", () =>
  withHub(async (hub) => {
    const next = samples(0xd011);
    for (let i = 0; i < 6; i++) {
      const { artifact } = captureRevision(hub, i, 1 + next(4));
      const { spans } = hub.zoomArtifactOrSpan(owner, { artifactId: artifact.id });
      expect(spans).toHaveLength(1);
      expect(artifact.currentItemId).toBe(spans[0]?.itemId ?? null);
    }
  }));

test("as-of search skips drafts and retains the last published revision", () =>
  withHub(async (hub) => {
    const next = samples(0xa50f);
    let published: string | null = null;
    for (let i = 0; i < 8; i++) {
      const { artifact } = captureRevision(hub, i);
      if (i > 0 && next(2) === 1) {
        hub.db
          .prepare("UPDATE item SET branch_status = 'draft' WHERE id = ?")
          .run(artifact.currentItemId);
      } else {
        published = artifact.currentItemId;
      }
      const { hits } = await hub.search(owner, { query: "synthetic", asOf: Date.now() });
      expect(hits).toHaveLength(1);
      expect(published).toBe(hits[0]?.itemId ?? null);
    }
  }));

test("a retry identifies the original capture even after the runner restarts", () =>
  withHub(async (hub, other) => {
    const request = {
      scope: "research/global",
      opId: "retry",
      text: "First synthetic note",
      whySaved: "Keep this synthetic fixture for a repeated job",
    };
    const first = await new IngestJobRunner({ hub }).submitAndWait(owner, request);
    expect(first.job.state).toBe("completed");
    const runner = new IngestJobRunner({ hub: other });
    const replay = await runner.submitAndWait(owner, { ...request, modality: "agent_note" });
    expect(replay.job.taskId).toBe(first.job.taskId);
    expect(replay.artifact?.id).toBe(first.artifact?.id);
    for (const change of [
      { text: "Second synthetic note" },
      { scope: "project/alpha" },
      { tags: ["new"] },
    ]) {
      expect(() => runner.submitAsync(owner, { ...request, ...change })).toThrow(OpConflictError);
    }
    expect(hub.listJobs(owner)).toHaveLength(1);
    expect(hub.listArtifacts(owner)).toHaveLength(1);
    hub.db
      .prepare(`WITH RECURSIVE newer(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM newer WHERE n < 200
      ) INSERT INTO artifact(id, scope, modality, canonical_key, first_ingested_at)
        SELECT 'later-' || n, ?, 'agent_note', 'note:later-' || n, ? FROM newer`)
      .run(request.scope, Date.now() + 1);
    expect((await runner.submitAndWait(owner, request)).artifact?.id).toBe(first.artifact?.id);
    expect((await runner.submitAsync(owner, request).done).artifact?.id).toBe(first.artifact?.id);
  }));

test("historical Git citations identify the matching item revision", () =>
  withHub(async (hub) => {
    const commits = ["abcdef0123456789", "1234567abcdef012"];
    for (const [index, repoCommitSha] of commits.entries()) {
      const text = `Synthetic revision ${index}`;
      const { artifact } = hub.ingestExtractedArtifact(owner, {
        scope: "research/global",
        opId: `revision-${index}`,
        modality: "github_repo",
        canonicalKey: "gh:example/demo",
        repoFullName: "example/demo",
        repoCommitSha,
        rawSubmittedRef: "https://github.com/example/demo",
        licenseSpdx: "MIT",
        whySaved: "Track commits for repeatable historical search",
        title: "Demo",
        items: [
          { itemKind: "github_doc", text, spans: chunkStructuredMarkdown({ title: "Demo", text }) },
        ],
        extractorUsed: "git_sparse",
        ssrfPolicyOk: true,
      });
      hub.db
        .prepare("UPDATE item SET ingested_at=? WHERE id=?")
        .run(1000 + index, artifact.currentItemId);
    }
    for (const [index, commit] of commits.entries()) {
      const { hits } = await hub.search(owner, { query: "synthetic", asOf: 1000 + index });
      expect(hits[0]?.text).toContain(`revision ${index}`);
      expect(hits[0]?.repoCommitSha).toBe(commit);
      expect(hits[0]?.citation).toContain(`@${commit.slice(0, 7)}`);
    }
  }));
