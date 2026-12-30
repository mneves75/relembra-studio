import { expect, jest, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryNotFoundError, OpConflictError } from "relembra";
import { IngestJobRunner } from "../src/connectors/runner.js";
import { chunkStructuredMarkdown } from "../src/db/chunker.js";
import { openStudioDatabase, type StudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { OrgDirectory } from "../src/org/directory.js";
import {
  generateCsprngToken,
  resolveSpdxAndTier,
  TokenPolicyStore,
} from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import {
  applyOwnerAction,
  evaluateCapture,
  type Principal,
  type SimRecord,
  visibleSimRecords,
} from "../src/site/logic.js";
import type { StudioPrincipal } from "../src/types.js";
import { startLiveStream } from "../src/ui/live-stream.js";
import { handoffTokenFromHash, isTokenAllowedOnHost } from "../src/ui/session-handoff.js";
import { loadSnapshot } from "../src/ui/snapshot.js";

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

async function withHub(
  run: (hub: StudioHub, other: StudioHub, studioDb: StudioDatabase) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "studio-property-"));
  try {
    const studioDb = openStudioDatabase({
      dbPath: join(root, "db", "store.db"),
      vaultDir: join(root, "vault"),
    });
    try {
      await run(new StudioHub({ studioDb }), new StudioHub({ studioDb }), studioDb);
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

test("approve and supersede validates predecessor, blocks concurrent targets, and reconciles orphans", () =>
  withHub(async (hub, other) => {
    const scope = "research/global";
    const foreignScope = "project/foreign";
    const foreignOwner = {
      ...owner,
      readable: [foreignScope],
      writable: [foreignScope],
      owned: [foreignScope],
      pinnable: [foreignScope],
    };
    const source = seedArticle(hub, scope);

    const foreignMem = await hub.relembra.note(foreignOwner, {
      scope: foreignScope,
      text: "Foreign predecessor must not be superseded across scopes",
      provenance: { ...foreignOwner.provenance, trust: "owner" },
    });
    const pred1 = await hub.relembra.note(owner, {
      scope,
      text: "Always keep pool size at 8 connections",
      provenance: { ...owner.provenance, trust: "owner" },
    });
    const retractedPred = await hub.relembra.note(owner, {
      scope,
      text: "Retracted predecessor cannot be superseded",
      provenance: { ...owner.provenance, trust: "owner" },
    });
    await hub.relembra.retract(owner, { memoryId: retractedPred.id });

    // Review leads surface similar live memory and literal polarity cue.
    const { id: factHappy } = hub.proposeFactCandidate(owner, {
      scope,
      ...source,
      proposedText: "Never keep pool size at 8 connections; use 16",
    });
    const leads = await hub.getFactReviewLeads(owner, factHappy);
    expect(leads.some((l) => l.memoryId === pred1.id && l.polarityCue)).toBe(true);

    // Foreign scope and retracted predecessor rejected without mutating Layer 3 or fact status.
    await expect(
      hub.approveFactToRelembra(owner, { factId: factHappy, supersedesMemoryId: foreignMem.id }),
    ).rejects.toThrow(MemoryNotFoundError);
    await expect(
      hub.approveFactToRelembra(owner, {
        factId: factHappy,
        supersedesMemoryId: retractedPred.id,
      }),
    ).rejects.toThrow(MemoryNotFoundError);
    expect(hub.db.prepare("SELECT status FROM fact WHERE id = ?").get(factHappy)?.["status"]).toBe(
      "proposed",
    );

    // Concurrent supersede targeting the same predecessor conflicts.
    const { id: factRace } = hub.proposeFactCandidate(owner, {
      scope,
      ...source,
      proposedText: "Concurrent supersede attempt on pred1",
    });
    const origSupersede = hub.relembra.supersede.bind(hub.relembra);
    const deferred = Promise.withResolvers<void>();
    (hub.relembra as { supersede: typeof origSupersede }).supersede = async (p, inp) => {
      await deferred.promise;
      return origSupersede(p, inp);
    };
    const pendingApprove = hub.approveFactToRelembra(owner, {
      factId: factHappy,
      supersedesMemoryId: pred1.id,
    });
    try {
      await expect(
        other.approveFactToRelembra(owner, {
          factId: factRace,
          supersedesMemoryId: pred1.id,
        }),
      ).rejects.toThrow(OpConflictError);
    } finally {
      deferred.resolve();
    }
    const promoted = await pendingApprove;
    expect(promoted.supersededMemoryId).toBe(pred1.id);
    expect(
      hub.db.prepare("SELECT status FROM memories WHERE id = ?").get(pred1.id)?.["status"],
    ).toBe("superseded");
    expect(
      hub.db
        .prepare("SELECT count(*) AS n FROM memory_citation_bridge WHERE fact_id = ?")
        .get(factHappy)?.["n"],
    ).toBe(1);
    (hub.relembra as { supersede: typeof origSupersede }).supersede = origSupersede;

    // Crash after supersede commits before bridge creation with source alive:
    // reconcilePendingPromotions completes the bridge forward so neither memory is lost.
    const pred2 = await hub.relembra.note(owner, {
      scope,
      text: "Second predecessor for crash recovery test",
      provenance: { ...owner.provenance, trust: "owner" },
    });
    const { id: factCrash } = hub.proposeFactCandidate(owner, {
      scope,
      ...source,
      proposedText: "Replacement completed forward during recovery after supersede",
    });
    let replacementId = "";
    (hub.relembra as { supersede: typeof origSupersede }).supersede = async (p, inp) => {
      const res = await origSupersede(p, inp);
      replacementId = res.id;
      throw new Error("simulated crash after supersede");
    };
    await expect(
      hub.approveFactToRelembra(owner, {
        factId: factCrash,
        supersedesMemoryId: pred2.id,
      }),
    ).rejects.toThrow("simulated crash after supersede");
    const recovery = await other.reconcilePendingPromotions(owner);
    expect(recovery.redacted).toBe(0);
    expect(recovery.failed).toBe(0);
    expect(
      hub.db
        .prepare(
          "SELECT count(*) AS n FROM memories WHERE superseded_by = ? AND status = 'superseded' AND id = ?",
        )
        .get(replacementId, pred2.id)?.["n"],
    ).toBe(1);
    expect(
      hub.db.prepare("SELECT status FROM memories WHERE id = ?").get(replacementId)?.["status"],
    ).toBe("live");
    expect(
      hub.db
        .prepare("SELECT count(*) AS n FROM memory_citation_bridge WHERE fact_id = ?")
        .get(factCrash)?.["n"],
    ).toBe(1);
    expect(hub.db.prepare("SELECT status FROM fact WHERE id = ?").get(factCrash)?.["status"]).toBe(
      "accepted",
    );
    const ledgerProof = hub.db
      .prepare(
        "SELECT proof_json FROM deletion_ledger WHERE reason = 'pending_fact_promotion' AND json_extract(proof_json, '$.factId') = ?",
      )
      .get(factCrash) as { proof_json: string } | undefined;
    const parsedProof = JSON.parse(ledgerProof?.proof_json ?? "{}") as {
      supersedesMemoryId?: string;
      completedInRecovery?: boolean;
    };
    expect(parsedProof.supersedesMemoryId).toBe(pred2.id);
    expect(parsedProof.completedInRecovery).toBe(true);

    // Crash after supersede when source is purged before recovery: replacement MUST be redacted.
    const purgedSource = seedArticle(hub, scope);
    const pred3 = await hub.relembra.note(owner, {
      scope,
      text: "Third predecessor for purged-source recovery test",
      provenance: { ...owner.provenance, trust: "owner" },
    });
    const { id: factPurged } = hub.proposeFactCandidate(owner, {
      scope,
      ...purgedSource,
      proposedText: "Replacement whose source vanished before recovery",
    });
    let purgedReplacementId = "";
    (hub.relembra as { supersede: typeof origSupersede }).supersede = async (p, inp) => {
      const res = await origSupersede(p, inp);
      purgedReplacementId = res.id;
      throw new Error("simulated crash before source purge");
    };
    await expect(
      hub.approveFactToRelembra(owner, {
        factId: factPurged,
        supersedesMemoryId: pred3.id,
      }),
    ).rejects.toThrow("simulated crash before source purge");
    hub.db
      .prepare("UPDATE item SET deleted_at = ? WHERE id = ?")
      .run(Date.now(), purgedSource.itemId);
    expect((await other.reconcilePendingPromotions(owner)).redacted).toBe(1);
    expect(
      hub.db.prepare("SELECT status FROM memories WHERE id = ?").get(purgedReplacementId),
    ).toBeUndefined();

    // Concurrent recovery race: fact already accepted + bridged while ledger still 'running'.
    // Second recovery must settle ledger 'done' without redacting the bridged replacement.
    const raceCap = captureRevision(hub, 2, 1, scope);
    const raceSpan = hub.zoomArtifactOrSpan(owner, { artifactId: raceCap.artifact.id }).spans[0];
    if (!raceSpan) throw new Error("expected indexed source for race test");
    const raceSource = {
      artifactId: raceCap.artifact.id,
      itemId: raceSpan.itemId,
      spanId: raceSpan.spanId,
    };
    const pred4 = await hub.relembra.note(owner, {
      scope,
      text: "Fourth predecessor for concurrent recovery race test",
      provenance: { ...owner.provenance, trust: "owner" },
    });
    const { id: factRaceDone } = hub.proposeFactCandidate(owner, {
      scope,
      ...raceSource,
      proposedText: "Replacement already bridged by concurrent recovery",
    });
    (hub.relembra as { supersede: typeof origSupersede }).supersede = origSupersede;
    const racePromoted = await hub.approveFactToRelembra(owner, {
      factId: factRaceDone,
      supersedesMemoryId: pred4.id,
    });
    hub.db
      .prepare(
        "UPDATE deletion_ledger SET status = 'running', completed_at = NULL WHERE reason = 'pending_fact_promotion' AND json_extract(proof_json, '$.factId') = ?",
      )
      .run(factRaceDone);
    const raceRec = await other.reconcilePendingPromotions(owner);
    expect(raceRec.redacted).toBe(0);
    expect(
      hub.db.prepare("SELECT status FROM memories WHERE id = ?").get(racePromoted.memoryId)?.[
        "status"
      ],
    ).toBe("live");
    expect(
      hub.db
        .prepare("SELECT count(*) AS n FROM memory_citation_bridge WHERE fact_id = ?")
        .get(factRaceDone)?.["n"],
    ).toBe(1);
    expect(
      hub.db
        .prepare(
          "SELECT status FROM deletion_ledger WHERE reason = 'pending_fact_promotion' AND json_extract(proof_json, '$.factId') = ?",
        )
        .get(factRaceDone)?.["status"],
    ).toBe("done");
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

test("IngestJobRunner preserves monotonic cancellation and slot release under mid-flight cancel races", async () => {
  let arrived!: () => void;
  let release!: () => void;
  let gate = Promise.resolve();
  const server = createServer((_req, res) => {
    arrived();
    void gate.then(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Race</title></head><body><p>Race payload.</p></body></html>");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("expected tcp port");
  try {
    await withHub(async (hub) => {
      const next = samples(0xc4ce1);
      const runner = new IngestJobRunner({
        hub,
        maxConcurrentJobs: 2,
        maxConcurrentJobsPerPrincipal: 2,
        defaultRuntime: {
          allowLoopbackForTests: true,
          allowedPortsForTests: [addr.port],
        },
      });
      for (let i = 0; i < 6; i++) {
        const waitArrived = new Promise<void>((r) => {
          arrived = r;
        });
        gate = new Promise<void>((r) => {
          release = r;
        });

        const submitted = runner.submitAsync(owner, {
          scope: "research/global",
          opId: `cancel-prop-${i}`,
          url: `http://127.0.0.1:${addr.port}/doc-${i}`,
          whySaved: `Property check iteration ${i} for cancel guard`,
        });
        await waitArrived;
        const cancels = 1 + next(2);
        for (let c = 0; c < cancels; c++) {
          expect(runner.cancelJob(owner, submitted.job.taskId).state).toBe("cancelled");
        }
        release();
        const done = await submitted.done;
        expect(done.job.state).toBe("cancelled");
        expect(done.artifact).toBeUndefined();
        expect(runner.getJob(owner, submitted.job.taskId)?.state).toBe("cancelled");
        expect(hub.listArtifacts(owner, { scopes: ["research/global"] })).toHaveLength(0);
      }
      // Also simulate a cancel arriving synchronously in the window after extraction before commit.
      let cancelOnRefresh = false;
      let activeTaskId = "";
      const racingRunner = new IngestJobRunner({
        hub,
        refreshPrincipal: (p) => {
          if (cancelOnRefresh && activeTaskId) racingRunner.cancelJob(p, activeTaskId);
          return p;
        },
        defaultRuntime: {
          allowLoopbackForTests: true,
          allowedPortsForTests: [addr.port],
        },
      });
      gate = Promise.resolve();
      cancelOnRefresh = true;
      const raceSub = racingRunner.submitAsync(owner, {
        scope: "research/global",
        opId: "cancel-before-commit-window",
        url: `http://127.0.0.1:${addr.port}/race-window`,
        whySaved: "Confirm post-extract pre-commit cancel guard blocks ingest",
      });
      activeTaskId = raceSub.job.taskId;
      const raceDone = await raceSub.done;
      expect(raceDone.job.state).toBe("cancelled");
      expect(raceDone.artifact).toBeUndefined();
      expect(hub.listArtifacts(owner, { scopes: ["research/global"] })).toHaveLength(0);

      // All concurrency slots must be released so subsequent synchronous captures succeed cleanly.
      const final = await runner.submitAndWait(owner, {
        scope: "research/global",
        opId: "post-cancel-slot-check",
        text: "Final post-cancel capture fits available slot",
        whySaved: "Confirm concurrency slot accounting after cancelled jobs",
      });
      expect(final.job.state).toBe("completed");
    });
  } finally {
    server.close();
  }
});

test("PurgeLifecycle runs VACUUM and walCheckpointTruncate strictly before advancing wal_scrub.scrubbed", () =>
  withHub(async (hub, _other, studioDb) => {
    const next = samples(0x7a1);
    const observations: { redacted: number; scrubbed: number }[] = [];
    const origTruncate = studioDb.walCheckpointTruncate.bind(studioDb);
    studioDb.walCheckpointTruncate = () => {
      const row = hub.db.prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1").get() as {
        redacted: number;
        scrubbed: number;
      };
      observations.push(row);
      return origTruncate();
    };
    for (let i = 0; i < 4; i++) {
      observations.length = 0;
      const { artifact } = captureRevision(hub, 100 + i, 1, "research/global");
      if (next(2) === 0 && artifact.currentItemId) {
        const spans = hub.zoomArtifactOrSpan(owner, { artifactId: artifact.id }).spans;
        const fact = hub.proposeFactCandidate(owner, {
          scope: "research/global",
          itemId: artifact.currentItemId,
          spanId: spans[0]?.spanId ?? "",
          proposedText: `Purge fact ${i}`,
        });
        await hub.approveFactToRelembra(owner, { factId: fact.id });
      }
      const plan = hub.planPurge(owner, artifact.id);
      const receipt = await hub.executePurge(owner, artifact.id, plan.confirmToken);
      expect(receipt.stateReached).toBe("wal_purged");
      const finalRow = hub.db
        .prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1")
        .get() as { redacted: number; scrubbed: number };
      expect(finalRow.scrubbed).toBe(finalRow.redacted);
      expect(origTruncate()).toEqual([0, 0, 0]);
      expect(observations.some((o) => o.scrubbed < o.redacted)).toBe(true);
      expect(observations.at(-1)?.scrubbed).toBe(finalRow.redacted);
    }
  }));

test("MemberAccess enforces loopback vs public token rules and exact OrgDirectory grant isolation", () =>
  withHub(async (hub) => {
    const next = samples(0xa5ce5);
    const loopbackHosts = ["127.0.0.1", "localhost", "[::1]", "::1"];
    const publicHosts = [
      "brain.example.com",
      "127.0.0.1.evil.test",
      "localhost.evil.test",
      "10.0.0.8",
    ];
    for (let i = 0; i < 40; i++) {
      const validMember = generateCsprngToken("rsm");
      const badTokens = [
        "rst_owner",
        validMember.slice(0, -1),
        `${validMember}x`,
        validMember.toUpperCase(),
        "rsm_short",
      ];
      const host =
        i % 2 === 0
          ? loopbackHosts[next(loopbackHosts.length)]
          : publicHosts[next(publicHosts.length)];
      const isLocal = loopbackHosts.includes(host as string);
      expect(isTokenAllowedOnHost(validMember, host as string)).toBe(true);
      for (const bad of badTokens) {
        expect(isTokenAllowedOnHost(bad, host as string)).toBe(isLocal);
      }
      const handoff = handoffTokenFromHash(
        `#token=${encodeURIComponent(validMember)}`,
        host as string,
      );
      expect(handoff).toEqual({ present: true, token: isLocal ? validMember : null });
    }

    const dir = new OrgDirectory(hub.db);
    const teamA = dir.createTeam({ slug: "alpha-team", name: "Alpha Team" });
    const teamB = dir.createTeam({ slug: "beta-team", name: "Beta Team" });
    const m = dir.addMember({ email: "member@example.com", displayName: "Member" });
    const { token } = dir.issueToken(m.id, { ttlMs: 60_000, idleTtlMs: 30_000 });
    const scopesPool = ["project/alpha", "research/global", "project/alpha/sub"];
    const teamGrants = {
      [teamA.slug]: new Map<string, "read" | "write">(),
      [teamB.slug]: new Map<string, "read" | "write">(),
    };
    const directGrants = new Map<string, "read" | "write">();
    const memberships = new Set<string>();
    for (let step = 0; step < 32; step++) {
      const op = next(5);
      const scope = scopesPool[next(scopesPool.length)] as string;
      const team = next(2) === 0 ? teamA.slug : teamB.slug;
      const access = next(2) === 0 ? "read" : "write";
      if (op === 0) {
        dir.grant({ member: m.id, scope, access });
        directGrants.set(scope, access);
      } else if (op === 1) {
        dir.revokeGrant({ member: m.id, scope });
        directGrants.delete(scope);
      } else if (op === 2) {
        dir.grant({ team, scope, access });
        teamGrants[team]?.set(scope, access);
      } else if (op === 3) {
        dir.addTeamMember(team, m.id);
        memberships.add(team);
      } else {
        dir.removeTeamMember(team, m.id);
        memberships.delete(team);
      }
      const auth = dir.authenticate(`Bearer ${token}`);
      expect(auth).toBeDefined();
      const effective = new Map<string, "read" | "write">(directGrants);
      for (const joined of memberships) {
        for (const [s, acc] of teamGrants[joined] ?? []) {
          if (effective.get(s) !== "write") effective.set(s, acc);
        }
      }
      const wantRead = [...effective.keys()].sort();
      const wantWrite = [...effective.entries()]
        .filter(([, a]) => a === "write")
        .map(([s]) => s)
        .sort();
      expect([...(auth?.readable ?? [])].sort()).toEqual(wantRead);
      expect([...(auth?.writable ?? [])].sort()).toEqual(wantWrite);
    }
    dir.disableMember(m.id);
    expect(dir.authenticate(`Bearer ${token}`)).toBeUndefined();
    dir.enableMember(m.id);
    expect(dir.authenticate(`Bearer ${token}`)).toBeUndefined();
  }));

test("opId request-hash detects any altered capture field while replaying equivalent retries idempotently", () =>
  withHub(async (hub) => {
    const next = samples(0x0b1d);
    const runner = new IngestJobRunner({ hub });
    for (let i = 0; i < 16; i++) {
      const req = {
        scope: i % 2 === 0 ? "research/global" : "project/alpha",
        opId: `op-hash-${i}`,
        title: `Title ${i}`,
        text: `Synthetic payload ${i} ${next(1000)}`,
        whySaved: `Preserve invariant check ${i} across retries`,
        tags: [`tag-${i}`, `extra-${next(50)}`],
      };
      const first = await runner.submitAndWait(owner, req);
      expect(first.job.state).toBe("completed");
      const replay = await runner.submitAndWait(owner, { ...req, modality: "agent_note" });
      expect(replay.job.taskId).toBe(first.job.taskId);
      expect(replay.artifact?.id).toBe(first.artifact?.id);

      const mutations = [
        { scope: req.scope === "research/global" ? "project/alpha" : "research/global" },
        { text: `${req.text} edited` },
        { whySaved: `${req.whySaved}!` },
        { title: `${req.title}!` },
        { tags: [...req.tags, "mutated"] },
      ];
      const delta = mutations[next(mutations.length)] as Record<string, unknown>;
      expect(() => runner.submitAsync(owner, { ...req, ...delta })).toThrow(OpConflictError);
    }
  }));

test("a panel covers exactly the events included by every successful read", async () => {
  const pick = samples(0x5130);
  for (let i = 0; i < 128; i++) {
    const revisions = Array.from({ length: 1 + pick(4) }, () => pick(10));
    const event = 1 + pick(9);
    // A server can restart between two reads of one panel.
    const runs = revisions.map(() => (pick(8) ? "a" : "b"));
    const covered = await loadSnapshot(
      async (read) => {
        const bodies = await Promise.all(revisions.map((_, k) => read(String(k))));
        expect(bodies).toEqual(revisions);
      },
      async (path) => {
        const seq = revisions[Number(path)] ?? 0;
        if (pick(2)) await Promise.resolve();
        return { mark: { run: runs[Number(path)] ?? "", seq }, body: seq };
      },
    );
    const coversEvent = covered?.run === "a" && covered.seq >= event;
    expect(coversEvent).toBe(revisions.every((seq, k) => seq >= event && runs[k] === "a"));
  }
  await expect(
    loadSnapshot(
      async (read) => {
        await Promise.all([read("ok"), read("missing")]);
      },
      async (path) => {
        if (path === "missing") throw new Error("incomplete panel");
        return { mark: { run: "a", seq: 7 }, body: null };
      },
    ),
  ).rejects.toThrow("incomplete panel");
});

test("LiveStream: the page learns the last event number across drops, errors and split frames", async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  for (let seed = 0; seed < 60; seed++) {
    const next = samples(seed);
    let run = 1;
    let seq = 1;
    let learned = "";
    let opened = 0;
    let refuse = false;
    let wire: ReadableStreamDefaultController<Uint8Array> | undefined;
    const states: string[] = [];
    const send = (frame: string) => {
      const bytes = new TextEncoder().encode(frame);
      const cut = next(bytes.length);
      wire?.enqueue(bytes.slice(0, cut));
      wire?.enqueue(bytes.slice(cut));
    };
    const stream = startLiveStream({
      open: async () => {
        opened += 1;
        if (refuse) return new Response(null, { status: 401 });
        if (next(4) === 0) return new Response(null, { status: 503 });
        if (next(4) === 0) throw new TypeError("network");
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            wire = controller;
          },
        });
        send(`id: run${run}.${seq}\nevent: snapshot\ndata: null\n\n`);
        return new Response(body);
      },
      onState: (state) => void states.push(state),
      onProgress(mark) {
        learned = `${mark.run}.${mark.seq}`;
      },
    });
    const drop = () => {
      wire?.close();
      wire = undefined;
    };
    const reconnect = async () => {
      for (let i = 0; i < 200 && states.at(-1) !== "live"; i++) {
        if (states.at(-1) === "waiting") stream.retryNow();
        await tick();
      }
      expect({ seed, state: states.at(-1) }).toEqual({ seed, state: "live" });
    };
    await reconnect();
    for (let step = 0; step < 12; step++) {
      const action = next(4);
      if (action === 0) {
        drop();
        if (next(2)) {
          run += 1;
          seq = 1;
        }
      } else if (action === 1) send(": ping\n\n");
      else {
        seq += 1;
        send(`id: run${run}.${seq}\nevent: upsert\ndata: null\n\n`);
      }
      if (next(2)) await tick();
    }
    await tick();
    await reconnect();
    await tick();
    expect({ seed, learned }).toEqual({ seed, learned: `run${run}.${seq}` });

    // A refused credential ends the stream: no state after it and no further request.
    refuse = true;
    drop();
    for (let i = 0; i < 50 && states.at(-1) !== "refused"; i++) {
      stream.retryNow();
      await tick();
    }
    expect(states.at(-1)).toBe("refused");
    const requests = opened;
    stream.retryNow();
    await tick();
    expect(opened).toBe(requests);
  }
});

test("LiveStream: a server that never answers is asked again, and close leaves no timer", async () => {
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  jest.useFakeTimers();
  try {
    const attempts: AbortSignal[] = [];
    const stream = startLiveStream({
      open(signal) {
        attempts.push(signal);
        return new Promise(() => {});
      },
      onState() {},
      onProgress() {},
    });
    jest.advanceTimersByTime(45_000);
    await settle();
    expect(attempts[0]?.aborted).toBe(true);
    jest.advanceTimersByTime(1_000);
    await settle();
    expect(attempts.length).toBe(2);
    jest.advanceTimersByTime(45_000);
    await settle();
    // Waiting for the next attempt now.
    expect(jest.getTimerCount()).toBe(1);
    stream.close();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});

test("DocumentWorkflow: living doc revisions stay monotonic, drafts never surface in search, and stale publishes refuse unless forced", () =>
  withHub(async (hub) => {
    const next = samples(0xd0c8);
    const runner = new IngestJobRunner({ hub });
    let expectedRev = 0;
    let openDraftId: string | null = null;
    let draftBase = 0;
    const publishedRevs: number[] = [];

    for (let step = 0; step < 24; step++) {
      const action = next(4);
      if (action === 0) {
        const marker = `pubmark${step}`;
        const out = await runner.submitAndWait(owner, {
          scope: "research/global",
          opId: `dw-put-${step}`,
          docPath: "guides/workflow.md",
          text: `Published content ${marker}`,
          whySaved: `Direct update step ${step} in property test`,
          expectedRevision: expectedRev,
        });
        expect(out.artifact).toBeDefined();
        const hist = hub.listArtifactRevisions(owner, { docPath: "guides/workflow.md" });
        const head = hist.revisions.find((r) => r.branchStatus === "canonical");
        expect(head?.revision).toBeGreaterThan(expectedRev);
        expectedRev = head?.revision ?? expectedRev;
        publishedRevs.push(expectedRev);
        await expect(
          runner.submitAndWait(owner, {
            scope: "research/global",
            opId: `dw-bad-${step}`,
            docPath: "guides/workflow.md",
            text: "Must conflict",
            whySaved: "Verify optimistic concurrency rejects stale expectedRevision",
            expectedRevision: Math.max(0, expectedRev - 1),
          }),
        ).rejects.toThrow(OpConflictError);
      } else if (action === 1 && !openDraftId) {
        const draftMarker = `draftonly${step}`;
        const proposed = hub.proposeDocumentDraft(owner, {
          scope: "research/global",
          docPath: "guides/workflow.md",
          text: `Draft content ${draftMarker}`,
          whySaved: `Propose isolated draft step ${step}`,
          expectedRevision: expectedRev,
          opId: `dw-draft-${step}`,
        });
        openDraftId = proposed.draft.itemId;
        draftBase = expectedRev;
        const found = await hub.search(owner, { query: draftMarker, scopes: ["research/global"] });
        expect(found.hits.length).toBe(0);
      } else if (action === 2 && openDraftId) {
        if (draftBase !== expectedRev) {
          expect(() =>
            hub.publishDocumentDraft(owner, { draftItemId: openDraftId as string }),
          ).toThrow(OpConflictError);
        }
        const pub = hub.publishDocumentDraft(owner, {
          draftItemId: openDraftId,
          expectedRevision: expectedRev,
          force: draftBase !== expectedRev,
        });
        expect(pub.publishedRevision).toBeGreaterThan(expectedRev);
        expectedRev = pub.publishedRevision;
        publishedRevs.push(expectedRev);
        expect(() =>
          hub.publishDocumentDraft(owner, { draftItemId: openDraftId as string }),
        ).toThrow(OpConflictError);
        openDraftId = null;
      } else if (action === 3 && publishedRevs.length >= 2) {
        const target = publishedRevs[next(publishedRevs.length - 1)] as number;
        if (target !== expectedRev) {
          const rolled = hub.rollbackArtifactRevision(owner, {
            scope: "research/global",
            docPath: "guides/workflow.md",
            toRevision: target,
            expectedRevision: expectedRev,
            whySaved: `Forward rollback to v${target} in property test`,
          });
          expect(rolled.newRevision).toBeGreaterThan(expectedRev);
          expectedRev = rolled.newRevision;
          publishedRevs.push(expectedRev);
        }
      }
    }
  }));

/** Runs a page's own boot script against a stub page and returns the language it chose. */
function bootLang(
  script: string,
  input: { query: string | null; stored: string | null; browser: readonly string[] },
): string {
  const documentElement = { lang: "", dataset: {}, classList: { add() {} } };
  const storage = { getItem: (key: string) => (key.endsWith("lang") ? input.stored : null) };
  const search = input.query === null ? "" : `?lang=${encodeURIComponent(input.query)}`;
  new Function("document", "location", "localStorage", "sessionStorage", "navigator", script)(
    { documentElement, querySelector: () => null, querySelectorAll: () => [] },
    { search, hash: "", pathname: "/" },
    storage,
    storage,
    { languages: input.browser, language: input.browser[0] ?? "" },
  );
  return documentElement.lang;
}

test("SitePreferences keeps query > storage > browser precedence", () => {
  const next = samples(0x517e);
  const queries = [null, "", "pt", "pt-BR", "en", "en-US", "fr-FR"];
  const storedLangs = [null, "", "pt-BR", "en", "de"];
  const browsers = [
    [],
    ["pt-BR", "en-US"],
    ["en-US", "pt-BR"],
    ["en-US"],
    ["es-ES"],
    ["fr-FR", "pt"],
  ];
  const asLang = (tag: string | null | undefined) =>
    tag?.startsWith("pt") ? "pt-BR" : tag?.startsWith("en") ? "en" : null;
  // The guide takes the first language it has. The console takes Portuguese wherever it is listed.
  const firstOf = (tags: readonly string[]) => tags.map(asLang).find(Boolean);
  const portugueseIn = (tags: readonly string[]) =>
    tags.some((tag) => asLang(tag) === "pt-BR") ? "pt-BR" : undefined;
  for (const [file, fromBrowser] of [
    ["site/assets/boot.js", firstOf],
    ["src/ui/theme-init.js", portugueseIn],
  ] as const) {
    const script = readFileSync(file, "utf8");
    for (let i = 0; i < 200; i++) {
      const query = queries[next(queries.length)] ?? null;
      const stored = storedLangs[next(storedLangs.length)] ?? null;
      const browser = browsers[next(browsers.length)] ?? [];
      const expected = asLang(query) ?? asLang(stored) ?? fromBrowser(browser) ?? "en";
      const input = { query, stored, browser };
      expect({ file, ...input, lang: bootLang(script, input) }).toEqual({
        file,
        ...input,
        lang: expected,
      });
    }
  }
});

test("SiteSimulator enforces SSRF, SPDX, draft isolation, scope boundaries, and owner-only actions", () => {
  const next = samples(0x51a0);
  const badSources: Array<{
    kind: SimRecord["kind"];
    source: string;
    scope: string;
    license: string;
    asDraft: boolean;
    why: string;
  }> = [
    {
      kind: "web",
      source: "http://100.64.0.42:8080/x",
      scope: "research/ia",
      license: "MIT",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "web",
      source: "http://127.0.0.1/secret",
      scope: "research/ia",
      license: "MIT",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "web",
      source: "http://192.168.1.5/admin",
      scope: "research/ia",
      license: "MIT",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "web",
      source: "http://host.ts.net/api",
      scope: "research/ia",
      license: "MIT",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "web",
      source: "ftp://example.org/file",
      scope: "research/ia",
      license: "MIT",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "web",
      source: "https://user:pass@example.org/",
      scope: "research/ia",
      license: "MIT",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "repo",
      source: "https://github.com/org/copyleft",
      scope: "research/ia",
      license: "AGPL-3.0-only",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "repo",
      source: "https://github.com/org/unknown",
      scope: "research/ia",
      license: "unknown",
      asDraft: false,
      why: "Valid reason length",
    },
    {
      kind: "web",
      source: "https://example.org/post",
      scope: "research/ia",
      license: "MIT",
      asDraft: true,
      why: "Draft outside doc:*",
    },
    {
      kind: "doc",
      source: "doc:../escape.md",
      scope: "research/ia",
      license: "MIT",
      asDraft: true,
      why: "Traversal path attempt",
    },
    {
      kind: "doc",
      source: "doc:ok.md",
      scope: "research/ia",
      license: "MIT",
      asDraft: true,
      why: "short",
    },
  ];
  for (const input of badSources) {
    expect(evaluateCapture(input, 1).ok).toBe(false);
  }

  const scopesPool = ["research/ia", "projeto/api", "cliente/acme"];
  const records: SimRecord[] = [];
  let seq = 1;
  for (let step = 0; step < 250; step++) {
    const action = next(5);
    if (action === 0) {
      const asDraft = next(2) === 0;
      const scope = scopesPool[next(scopesPool.length)] ?? "research/ia";
      const token = `tok${step}uniq`;
      const res = evaluateCapture(
        asDraft
          ? {
              kind: "doc",
              source: `doc:notes/${token}.md`,
              license: "MIT",
              scope,
              why: `Draft note ${token}`,
              asDraft: true,
            }
          : {
              kind: "web",
              source: `https://example.org/${token}`,
              license: "MIT",
              scope,
              why: `Article reason ${token}`,
              asDraft: false,
            },
        seq++,
      );
      expect(res.ok).toBe(true);
      if (res.ok) records.push(res.record);
    } else if (records.length > 0) {
      const target = records[next(records.length)] as SimRecord;
      const principal: Principal = next(2) === 0 ? "owner" : "agent";
      const op = (["publish", "promote", "purge"] as const)[next(3)] ?? "publish";
      const prevStatus = target.status;
      const result = applyOwnerAction(target, op, principal);
      if (principal === "agent") {
        expect(result).toBe("denied");
        expect(target.status).toBe(prevStatus);
      } else if (prevStatus === "purged") {
        expect(result).toBe("invalid_state");
        expect(target.status).toBe("purged");
      } else if (op === "purge") {
        expect(result).toBe("ok");
        expect(target.status).toBe("purged");
        expect(target.spans).toBe(0);
      }
    }

    for (const principal of ["owner", "agent"] as const) {
      const all = visibleSimRecords(records, principal, "", "pt-BR");
      const searched = visibleSimRecords(records, principal, "tok", "en");
      for (const r of all) {
        expect(r.status).not.toBe("purged");
        if (principal === "agent") expect(r.scope).toBe("research/ia");
      }
      for (const r of searched) {
        expect(r.status).toBe("live");
        if (principal === "agent") expect(r.scope).toBe("research/ia");
      }
    }
  }
});
