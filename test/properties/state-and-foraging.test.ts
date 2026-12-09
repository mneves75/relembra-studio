import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStudioDatabase } from "../../src/db/database.js";
import { StudioHub } from "../../src/db/hub.js";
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
});
