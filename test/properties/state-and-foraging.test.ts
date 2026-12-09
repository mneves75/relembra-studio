import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { documentTerms } from "relembra";
import { openStudioDatabase, tokenizeSearchQuery } from "../../src/db/database.js";
import { StudioHub } from "../../src/db/hub.js";
import { extractSpanPostingTerms } from "../../src/db/term-index.js";
import {
  consumeAttachmentTicketState,
  expireAttachmentTicketState,
  initialAttachmentTicketState,
} from "../../src/state/attachment-ticket.js";
import { initialCryptoPurgeState, transitionCryptoPurge } from "../../src/state/crypto-purge.js";
import {
  initialDossierFreshnessState,
  transitionDossierFreshness,
} from "../../src/state/dossier-freshness.js";
import {
  initialIngestJobState,
  isTerminalIngestState,
  transitionIngestJob,
} from "../../src/state/ingest-job.js";
import { InvalidStateTransitionError } from "../../src/state/machine.js";
import {
  initialSseParityState,
  transitionSseClose,
  transitionSsePublish,
  transitionSseSendSnapshot,
  transitionSseSubscribe,
} from "../../src/state/sse-parity.js";
import type { SessionRole, StudioPrincipal } from "../../src/types.js";
import { ALNUM, forAll } from "./support.js";

function makePrincipal(
  id: string,
  scopes: readonly string[],
  opts?: { readonly cleanRoomMode?: StudioPrincipal["cleanRoomMode"] },
): StudioPrincipal {
  return {
    id,
    readable: [...scopes],
    writable: [...scopes],
    promotable: [...scopes],
    owned: [...scopes],
    pinnable: [...scopes],
    trustCeiling: "owner",
    cleanRoomMode: opts?.cleanRoomMode ?? "standard",
    actorKind: "human",
    provenance: { agent: id, harness: "prop", model: "local", host: "m5" },
  };
}

describe("Property suite: Explicit State Machines, Per-Scope BM25 Isolation & L2 Sessions", () => {
  test("all 5 explicit state machines enforce formal invariants across randomized transitions & illegal actions", async () => {
    await forAll("state-machines-fuzz", 150, (rng) => {
      // M1 IngestJob
      let job = initialIngestJobState();
      const jobEvents = ["Start", "RequireInput", "Complete", "Fail", "Cancel"] as const;
      for (let i = 0; i < 6; i++) {
        const ev = rng.pick(jobEvents);
        try {
          job = transitionIngestJob(job, ev);
        } catch (err) {
          expect(err).toBeInstanceOf(InvalidStateTransitionError);
        }
        expect(job.aborted && job.state === "completed").toBe(false);
        if (isTerminalIngestState(job.state)) {
          expect(() => transitionIngestJob(job, "Complete")).toThrow(InvalidStateTransitionError);
        }
      }

      // Explicit cancel->complete race invariant
      const cancelledJob = transitionIngestJob(
        transitionIngestJob(initialIngestJobState(), "Start"),
        "Cancel",
      );
      expect(() => transitionIngestJob(cancelledJob, "Complete")).toThrow(
        InvalidStateTransitionError,
      );

      // M2 CryptoPurge
      let purge = initialCryptoPurgeState();
      purge = transitionCryptoPurge(purge, { type: "Plan" });
      expect(() => transitionCryptoPurge(purge, { type: "Hide", validToken: false })).toThrow(
        InvalidStateTransitionError,
      );
      purge = transitionCryptoPurge(purge, { type: "Hide", validToken: true });
      purge = transitionCryptoPurge(purge, { type: "Unindex" });
      const failedCount = rng.bool() ? 0 : 1;
      const walZero = rng.bool();
      const integrityOk = rng.bool();
      purge = transitionCryptoPurge(purge, { type: "ShredEnvelopes", failedCount });
      purge = transitionCryptoPurge(purge, { type: "CheckWal", walZero, integrityOk });
      if (failedCount === 0 && walZero && integrityOk) {
        expect(() => transitionCryptoPurge(purge, { type: "MarkPartial" })).toThrow(
          InvalidStateTransitionError,
        );
        purge = transitionCryptoPurge(purge, { type: "WalPurge" });
        expect(purge.phase).toBe("wal_purged");
      } else {
        expect(() => transitionCryptoPurge(purge, { type: "WalPurge" })).toThrow(
          InvalidStateTransitionError,
        );
        purge = transitionCryptoPurge(purge, { type: "MarkPartial" });
        expect(purge.phase).toBe("partial");
      }

      // M3 AttachmentTicket
      let ticket = initialAttachmentTicketState();
      expect(() =>
        consumeAttachmentTicketState(ticket, { ownerMatches: false, expired: false }),
      ).toThrow(InvalidStateTransitionError);
      if (rng.bool()) {
        ticket = consumeAttachmentTicketState(ticket, { ownerMatches: true, expired: false });
        expect(ticket.uses).toBe(1);
        expect(() =>
          consumeAttachmentTicketState(ticket, { ownerMatches: true, expired: false }),
        ).toThrow(InvalidStateTransitionError);
      } else {
        ticket = expireAttachmentTicketState(ticket);
        expect(() =>
          consumeAttachmentTicketState(ticket, { ownerMatches: true, expired: false }),
        ).toThrow(InvalidStateTransitionError);
      }

      // M4 DossierFreshness
      let dos = initialDossierFreshnessState();
      const dosEvents = ["SourceMutate", "StartRebuild", "FinishRebuild"] as const;
      for (let i = 0; i < 10; i++) {
        const ev = rng.pick(dosEvents);
        try {
          dos = transitionDossierFreshness(dos, ev);
        } catch (err) {
          expect(err).toBeInstanceOf(InvalidStateTransitionError);
        }
        if (dos.status === "fresh") {
          expect(dos.builtVersion).toBe(dos.sourceVersion);
          expect(dos.pendingStale).toBe(false);
        }
      }

      // M5 SseParity
      let sse = initialSseParityState();
      sse = transitionSseSubscribe(sse);
      expect(() => transitionSsePublish(sse, "alpha", true)).toThrow(InvalidStateTransitionError);
      sse = transitionSseSendSnapshot(sse);
      expect(() => transitionSsePublish(sse, "beta", false)).toThrow(InvalidStateTransitionError);
      sse = transitionSsePublish(sse, "alpha", true);
      expect(sse.snapshotSent && sse.actorAllowed).toBe(true);
      sse = transitionSseClose(sse);
      expect(() => transitionSsePublish(sse, "alpha", true)).toThrow(InvalidStateTransitionError);
    });
  });

  test("BM25 search score & order stay invariant under foreign-scope noise & AGPL repos under strict_mit", async () => {
    await forAll("bm25-scope-isolation", 8, async (rng) => {
      const dir = mkdtempSync(join(tmpdir(), "rst-prop-bm25-"));
      try {
        const studioDb = openStudioDatabase({
          dbPath: join(dir, "studio.db"),
          vaultDir: join(dir, "vault"),
        });
        try {
          const hub = new StudioHub({ studioDb });
          const targetAnchor = `anchor_${rng.word()}`;
          const reader = makePrincipal("reader", ["research/a"], { cleanRoomMode: "strict_mit" });
          const admin = makePrincipal("admin", ["research/a", "research/b"], {
            cleanRoomMode: "unrestricted",
          });

          for (let i = 0; i < 3; i++) {
            hub.ingestExtractedArtifact(admin, {
              opId: `op-a-${i}`,
              scope: "research/a",
              modality: "agent_note",
              canonicalKey: `note:a-${i}`,
              rawSubmittedRef: `note:a-${i}`,
              whySaved: "Seed target scope artifact for BM25 invariance check",
              title: `Target ${i}`,
              items: [
                {
                  itemKind: "agent_note",
                  text: `Document ${i} discusses ${targetAnchor} and ${rng.word()} behavior.`,
                  spans: [],
                },
              ],
              extractorUsed: "inline_note",
              ssrfPolicyOk: true,
            });
          }

          const before = await hub.search(reader, {
            query: targetAnchor,
            cleanRoomMode: "strict_mit",
          });
          expect(before.hits.length).toBeGreaterThanOrEqual(1);

          // Add foreign scope noise + same-scope AGPL artifact
          for (let j = 0; j < rng.between(2, 6); j++) {
            hub.ingestExtractedArtifact(admin, {
              opId: `op-b-${j}`,
              scope: "research/b",
              modality: "agent_note",
              canonicalKey: `note:b-${j}`,
              rawSubmittedRef: `note:b-${j}`,
              whySaved: "Foreign scope noise must never alter research/a IDF or scores",
              title: `Foreign ${j}`,
              items: [
                {
                  itemKind: "agent_note",
                  text: `${targetAnchor} replicated in scope b.`,
                  spans: [],
                },
              ],
              extractorUsed: "inline_note",
              ssrfPolicyOk: true,
            });
          }
          hub.ingestExtractedArtifact(admin, {
            opId: "op-agpl",
            scope: "research/a",
            modality: "github_repo",
            canonicalKey: "gh:acme/copyleft",
            rawSubmittedRef: "https://github.com/acme/copyleft",
            repoFullName: "acme/copyleft",
            repoCommitSha: "deadbeef123456",
            licenseSpdx: "AGPL-3.0-only",
            whySaved: "AGPL doc in research/a must stay invisible under strict_mit",
            title: "Copyleft Repo",
            items: [{ itemKind: "github_doc", text: `${targetAnchor} copyleft code`, spans: [] }],
            extractorUsed: "git_sparse",
            ssrfPolicyOk: true,
          });

          const after = await hub.search(reader, {
            query: targetAnchor,
            cleanRoomMode: "strict_mit",
          });
          expect(after.hits.map((h) => [h.spanId, h.score])).toEqual(
            before.hits.map((h) => [h.spanId, h.score]),
          );
        } finally {
          await studioDb.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("L2 session append is idempotent over shuffled duplicates, scrubs secrets & isolates scopes", async () => {
    await forAll("l2-session-idempotence", 10, async (rng) => {
      const dir = mkdtempSync(join(tmpdir(), "rst-prop-l2-"));
      try {
        const studioDb = openStudioDatabase({
          dbPath: join(dir, "studio.db"),
          vaultDir: join(dir, "vault"),
        });
        try {
          const hub = new StudioHub({ studioDb });
          const pAlpha = makePrincipal("p-alpha", ["project/alpha"]);
          const pBeta = makePrincipal("p-beta", ["project/beta"]);
          const marker = `tok_${rng.word()}`;
          const secret = `ghp_${rng.chars(ALNUM, 24)}`;
          const count = rng.between(3, 7);
          const roles: readonly SessionRole[] = ["user", "assistant", "tool", "system"];
          const turns = Array.from({ length: count }, (_, idx) => ({
            turnIndex: idx,
            role: rng.pick(roles),
            content:
              idx === count - 1
                ? `Final turn ${marker} with secret ${secret}`
                : `Turn ${idx} checking ${marker} ${rng.word()}`,
          }));

          const firstHalf = rng.shuffle(turns);
          const r1 = hub.appendSessionTurns(pAlpha, {
            scope: "project/alpha",
            externalSessionId: `ext-${marker}`,
            turns: firstHalf,
          });
          const r2 = hub.appendSessionTurns(pAlpha, {
            scope: "project/alpha",
            externalSessionId: `ext-${marker}`,
            turns: rng.shuffle(turns),
          });
          expect(r1.turnCount).toBe(count);
          expect(r2.appended).toBe(0);
          expect(r2.turnCount).toBe(count);

          const searchA = hub.searchSessions(pAlpha, { query: marker });
          expect(searchA.hits.length).toBeGreaterThanOrEqual(1);
          expect(hub.searchSessions(pBeta, { query: marker }).hits).toEqual([]);

          const readA = hub.readSessionTurns(pAlpha, { sessionId: r1.sessionId });
          expect(readA.turns.map((t) => t.turnIndex)).toEqual(
            Array.from({ length: count }, (_, i) => i),
          );
          expect(readA.turns.some((t) => t.content.includes(secret))).toBe(false);
        } finally {
          await studioDb.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  test("H1 inverted term index matches independent full-scan reference BM25 scores within 1e-12 across scopes, deletes, updates & filters", async () => {
    const vocab = [
      "sqlite",
      "wal",
      "checkpoint",
      "truncate",
      "migration",
      "memory",
      "kernel",
      "btree",
      "vault",
      "cipher",
    ];
    await forAll("bm25-index-reference-parity", 10, async (rng) => {
      const dir = mkdtempSync(join(tmpdir(), "rst-prop-idx-"));
      try {
        const studioDb = openStudioDatabase({
          dbPath: join(dir, "studio.db"),
          vaultDir: join(dir, "vault"),
        });
        try {
          const hub = new StudioHub({ studioDb });
          const admin = makePrincipal("admin", ["research/a", "research/b"], {
            cleanRoomMode: "unrestricted",
          });
          const mode = rng.bool() ? "strict_mit" : "standard";
          const reader = makePrincipal("reader", ["research/a", "research/b"], {
            cleanRoomMode: mode,
          });

          let targetPurgeId: string | undefined;
          for (let i = 0; i < 14; i++) {
            const scope = rng.bool() ? "research/a" : "research/b";
            const words = Array.from({ length: rng.between(4, 14) }, () => rng.pick(vocab));
            const key = i < 2 ? "note:updated-key" : `note:par-${i}`;
            const isRepo = rng.bool();
            const ing = hub.ingestExtractedArtifact(admin, {
              opId: `op-par-${i}`,
              scope,
              modality: isRepo ? "github_repo" : "agent_note",
              canonicalKey: key,
              rawSubmittedRef: isRepo ? `https://github.com/acme/repo-${i}` : key,
              ...(isRepo
                ? {
                    repoFullName: `acme/repo-${i}`,
                    repoCommitSha: `sha${i}abc`,
                    licenseSpdx: rng.bool() ? "MIT" : "AGPL-3.0-only",
                  }
                : {}),
              whySaved: "Parity corpus entry comparing inverted index vs reference scan",
              title: `Parity ${i}`,
              items: [
                {
                  itemKind: isRepo ? "github_doc" : "agent_note",
                  text: words.join(" "),
                  spans: [],
                },
              ],
              extractorUsed: isRepo ? "git_sparse" : "inline_note",
              ssrfPolicyOk: true,
            });
            if (i === 5) targetPurgeId = ing.artifact.id;
          }

          if (targetPurgeId) {
            const plan = hub.planPurge(admin, targetPurgeId);
            await hub.executePurge(admin, targetPurgeId, plan.confirmToken);
          }

          const qWords = [rng.pick(vocab), rng.pick(vocab), rng.pick(vocab)];
          const query = qWords.join(" ");
          const scopes = rng.bool() ? ["research/a"] : ["research/a", "research/b"];
          const freshness = rng.bool() ? "fresh_only" : "all";
          const res = await hub.search(reader, {
            query,
            scopes,
            cleanRoomMode: mode,
            freshness,
            limit: 10,
            maxPerArtifact: 2,
          });

          const phScopes = scopes.map(() => "?").join(", ");
          const freshSql = freshness === "fresh_only" ? " AND a.freshness_status = 'fresh'" : "";
          const tierExpr =
            "CASE WHEN i.clean_room_tier <> 'unknown' THEN i.clean_room_tier ELSE COALESCE(a.clean_room_tier, 'unknown') END";
          const cleanRoomSql =
            mode === "standard"
              ? `(a.modality NOT IN ('github_repo','local_doc') OR ${tierExpr} IN ('permissive','weak_copyleft','strong_copyleft','owner_authored'))`
              : `(a.modality NOT IN ('github_repo','local_doc') OR ${tierExpr} IN ('permissive','owner_authored') OR (${tierExpr} IN ('weak_copyleft','strong_copyleft') AND i.kind = 'github_release'))`;
          const rawRows = studioDb.db
            .prepare(
              `SELECT s.id AS span_id, a.id AS artifact_id, s.context_header, s.text
               FROM span s
               JOIN item i ON i.id = s.item_id AND i.scope = s.scope
               JOIN artifact a ON a.id = i.artifact_id AND a.scope = s.scope
               WHERE s.scope IN (${phScopes}) AND a.deleted_at IS NULL AND i.deleted_at IS NULL AND i.branch_status = 'canonical'${freshSql} AND ${cleanRoomSql}`,
            )
            .all(...scopes) as {
            span_id: string;
            artifact_id: string;
            context_header: string | null;
            text: string;
          }[];

          const qToks = tokenizeSearchQuery(query).map((t) => {
            const dt = documentTerms(t);
            const exact = [...dt.exact.keys()][0] ?? t.toLowerCase();
            const stem = [...dt.stems.keys()][0] ?? exact;
            return { exact, stem };
          });
          const parsedDocs = rawRows.map((r) => ({
            spanId: r.span_id,
            artifactId: r.artifact_id,
            ...extractSpanPostingTerms(r.context_header, r.text),
          }));
          const n = parsedDocs.length;
          const avgdl = n === 0 ? 1 : parsedDocs.reduce((a, d) => a + d.dl, 0) / n;
          const idfE = qToks.map((q) => {
            const df = parsedDocs.filter((d) => (d.exact.get(q.exact) ?? 0) > 0).length;
            return Math.log(1 + (n - df + 0.5) / (df + 0.5));
          });
          const idfS = qToks.map((q) => {
            const df = parsedDocs.filter((d) => (d.stems.get(q.stem) ?? 0) > 0).length;
            return Math.log(1 + (n - df + 0.5) / (df + 0.5));
          });
          const refRanked = parsedDocs
            .map((d) => {
              const norm = 1.2 * (1 - 0.75 + (0.75 * d.dl) / avgdl);
              let s = 0;
              for (let k = 0; k < qToks.length; k++) {
                const qt = qToks[k] as { exact: string; stem: string };
                const ef = d.exact.get(qt.exact) ?? 0;
                if (ef > 0) {
                  s += ((idfE[k] as number) * ef * 2.2) / (ef + norm);
                } else {
                  const sf = d.stems.get(qt.stem) ?? 0;
                  if (sf > 0) s += 0.5 * (((idfS[k] as number) * sf * 2.2) / (sf + norm));
                }
              }
              return { spanId: d.spanId, artifactId: d.artifactId, score: s };
            })
            .filter((x) => x.score > 0)
            .sort((a, b) => b.score - a.score || (a.spanId < b.spanId ? -1 : 1));
          const expectedHits: typeof refRanked = [];
          const seenArt = new Map<string, number>();
          for (const h of refRanked) {
            const c = seenArt.get(h.artifactId) ?? 0;
            if (c >= 2) continue;
            seenArt.set(h.artifactId, c + 1);
            expectedHits.push(h);
            if (expectedHits.length >= 10) break;
          }

          expect(res.hits.map((h) => h.spanId)).toEqual(expectedHits.map((h) => h.spanId));
          for (let k = 0; k < res.hits.length; k++) {
            expect(
              Math.abs((res.hits[k]?.score ?? 0) - (expectedHits[k]?.score ?? 0)),
            ).toBeLessThanOrEqual(1e-12);
          }
        } finally {
          await studioDb.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
