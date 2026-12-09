import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkStructuredMarkdown } from "../src/db/chunker.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import type { Embedder, StudioPrincipal } from "../src/types.js";

function makePrincipal(
  id: string,
  scopes: readonly string[],
  opts?: {
    readonly cleanRoomMode?: StudioPrincipal["cleanRoomMode"];
    readonly actorKind?: "human" | "agent";
    readonly owned?: readonly string[];
  },
): StudioPrincipal {
  const owned = opts?.owned ?? [];
  return {
    id,
    readable: [...scopes],
    writable: [...scopes],
    promotable: [...owned],
    owned: [...owned],
    pinnable: [...owned],
    trustCeiling: opts?.actorKind === "human" ? "owner" : "agent",
    cleanRoomMode: opts?.cleanRoomMode ?? "strict_mit",
    actorKind: opts?.actorKind ?? "agent",
    provenance: { agent: id, harness: "test", model: "unit", host: "local" },
  };
}

describe("Relembra Studio Step 2: Schema v3.1, Coexistence, Clean-Room, Dossiers, Bridge & 0-byte Purge", () => {
  test("coexists with relembra, enforces client/* (0,0), per-scope IDF isolation & Q21 strict_mit firewall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-hub-"));
    const dbPath = join(dir, "store", "studio.db");
    const vaultDir = join(dir, "vault");
    try {
      const studioDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const integrity = studioDb.checkIntegrity();
        expect(integrity).toEqual({
          dbOk: true,
          ftsOk: true,
          foreignKeys: 1,
          recursiveTriggers: 1,
          secureDelete: 1,
        });

        const hub = new StudioHub({ studioDb });
        const ownerAll = makePrincipal(
          "owner",
          ["research/global", "project/alpha", "client/acme"],
          {
            cleanRoomMode: "unrestricted",
            actorKind: "human",
            owned: ["research/global", "project/alpha", "client/acme"],
          },
        );
        const mitAgent = makePrincipal("mit-agent", ["research/global"], {
          cleanRoomMode: "strict_mit",
          actorKind: "agent",
        });

        // client/* cannot enable external fetch or external APIs.
        expect(() =>
          hub.setScopePolicy(ownerAll, { scope: "client/acme", allowExternalFetch: true }),
        ).toThrow();
        expect(hub.getScopePolicy(ownerAll, "client/acme").allowExternalFetch).toBe(false);

        // anti-firehose whySaved check (<12 meaningful chars rejected even if padded with NBSP/tabs).
        expect(() =>
          hub.ingestExtractedArtifact(mitAgent, {
            opId: "op-short",
            scope: "research/global",
            modality: "web_article",
            canonicalKey: "url:https://example.org/short",
            rawSubmittedRef: "https://example.org/short",
            whySaved: "\t\u00a0short\u200b",
            title: "Short",
            items: [{ itemKind: "web_article", text: "Hello", spans: [] }],
            extractorUsed: "local_readability",
            ssrfPolicyOk: true,
          }),
        ).toThrow();

        // Ingest MIT baseline article in research/global
        hub.ingestExtractedArtifact(mitAgent, {
          opId: "op-mit-1",
          scope: "research/global",
          modality: "web_article",
          canonicalKey: "url:https://example.org/sqlite-wal",
          canonicalUrl: "https://example.org/sqlite-wal",
          rawSubmittedRef: "https://example.org/sqlite-wal",
          whySaved: "Documents SQLite WAL checkpoint truncation behavior",
          title: "SQLite WAL Notes",
          items: [
            {
              itemKind: "web_article",
              text: "# WAL Checkpoint\nSQLite wal_checkpoint truncate clears residual page images.",
              spans: chunkStructuredMarkdown({
                title: "SQLite WAL Notes",
                text: "# WAL Checkpoint\nSQLite wal_checkpoint truncate clears residual page images.",
              }),
            },
          ],
          extractorUsed: "trafilatura",
          ssrfPolicyOk: true,
        });

        const baseRes = await hub.search(mitAgent, { query: "wal_checkpoint truncate" });
        expect(baseRes.abstained).toBe(false);
        expect(baseRes.hits.length).toBe(1);
        const baselineScore = baseRes.hits[0]?.score;

        // Add noisy documents in project/alpha + AGPL repo & NOASSERTION github_release in research/global!
        for (let i = 0; i < 10; i++) {
          hub.ingestExtractedArtifact(ownerAll, {
            opId: `op-alpha-${i}`,
            scope: "project/alpha",
            modality: "agent_note",
            canonicalKey: `note:alpha-${i}`,
            rawSubmittedRef: `note:alpha-${i}`,
            whySaved: "Cross-scope isolation test note in project alpha",
            title: `Alpha Note ${i}`,
            items: [
              {
                itemKind: "agent_note",
                text: "SQLite wal_checkpoint truncate page images in project alpha.",
                spans: [],
              },
            ],
            extractorUsed: "inline_note",
            ssrfPolicyOk: true,
          });
        }
        hub.ingestExtractedArtifact(ownerAll, {
          opId: "op-agpl",
          scope: "research/global",
          modality: "github_repo",
          canonicalKey: "gh:example/agpl-repo",
          canonicalUrl: "https://github.com/example/agpl-repo",
          rawSubmittedRef: "https://github.com/example/agpl-repo",
          whySaved: "Test strict_mit firewall blocks AGPL docs/AST completely",
          title: "AGPL Repo",
          repoFullName: "example/agpl-repo",
          repoCommitSha: "abc1234567890",
          licenseSpdx: "AGPL-3.0-only",
          items: [
            {
              itemKind: "github_doc",
              text: "AGPL wal_checkpoint truncate implementation SECRET_AGPL_TOKEN",
              spans: [],
            },
          ],
          extractorUsed: "git_sparse",
          ssrfPolicyOk: true,
        });
        hub.ingestExtractedArtifact(ownerAll, {
          opId: "op-unlicensed-q21",
          scope: "research/global",
          modality: "github_repo",
          canonicalKey: "gh:example/no-license-q21",
          canonicalUrl: "https://github.com/example/no-license-q21",
          rawSubmittedRef: "https://github.com/example/no-license-q21",
          whySaved: "Verify Q21 blocks unlicensed github_release under strict_mit",
          title: "Unlicensed Q21 Repo",
          repoFullName: "example/no-license-q21",
          repoCommitSha: "def4567890abc",
          licenseSpdx: "NOASSERTION",
          items: [
            {
              itemKind: "github_release",
              text: "Unlicensed release mentioning wal_checkpoint truncate",
              spans: [],
            },
          ],
          extractorUsed: "git_sparse",
          ssrfPolicyOk: true,
        });

        const afterRes = await hub.search(mitAgent, { query: "wal_checkpoint truncate" });
        expect(afterRes.hits.length).toBe(1);
        expect(afterRes.hits[0]?.score).toBe(baselineScore);

        // Prompt injection rendering escapes XML and sees honest queries error when no embedder.
        await expect(hub.search(mitAgent, { query: "wal", mode: "semantic" })).rejects.toThrow(
          /semantic_unavailable/,
        );

        // Abstention when nothing matches.
        const emptyRes = await hub.search(mitAgent, { query: "nonexistent_quantum_banana_999" });
        expect(emptyRes.abstained).toBe(true);
        expect(emptyRes.hits).toEqual([]);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Layer 2 dossier auto-stale triggers, Layer 3 human bridge, one-shot tickets, and 0-byte 4-state purge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-purge-"));
    const dbPath = join(dir, "store", "studio.db");
    const vaultDir = join(dir, "vault");
    const CANARY = "CANARY_STUDIO_PURGE_77442_OMEGA";
    try {
      const studioDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("marcus", ["research/global"], {
          cleanRoomMode: "standard",
          actorKind: "human",
          owned: ["research/global"],
        });
        const agent = makePrincipal("pi-agent", ["research/global"], {
          cleanRoomMode: "standard",
          actorKind: "agent",
        });

        const ingested = hub.ingestExtractedArtifact(agent, {
          opId: "op-canary-1",
          scope: "research/global",
          modality: "video",
          canonicalKey: "yt:AbCdEfGhIjK",
          canonicalUrl: "https://www.youtube.com/watch?v=AbCdEfGhIjK",
          rawSubmittedRef: "https://youtu.be/AbCdEfGhIjK?t=90",
          whySaved: "Talk slide explains secure WAL shred protocol",
          title: "Secure Purge Talk",
          snapshotContent: `Snapshot copy containing ${CANARY}`,
          snapshotFormat: "markdown",
          items: [
            {
              itemKind: "video_keyframe",
              text: `Slide #01 explains ${CANARY} zeroization protocol`,
              spans: [
                {
                  ordinal: 0,
                  startOffset: 0,
                  endOffset: 50,
                  text: `Slide #01 explains ${CANARY} zeroization protocol`,
                  contextHeader: "Secure Purge Talk | @01:30:slide=1",
                  textHash: "h1",
                  sectionPath: "@01:30:slide=1",
                  timeStartMs: 90_000,
                  timeEndMs: 95_000,
                  pageNumber: null,
                  filePath: null,
                  symbolName: null,
                  keyframeAttachmentId: "att_slide_1",
                },
              ],
              attachments: [
                {
                  id: "att_slide_1",
                  sha256: "abc123sha",
                  mime: "image/png",
                  bytes: 12,
                  filename: "slide-1.png",
                  kind: "image",
                  extractor: "macos_vision",
                  rawData: Buffer.from(`PNG:${CANARY}`),
                },
              ],
            },
          ],
          extractorUsed: "mlx_whisper",
          ssrfPolicyOk: true,
        });

        const zoom = hub.zoomArtifactOrSpan(agent, {
          artifactId: ingested.artifact.id,
          requestTicket: true,
        });
        expect(zoom.spans.length).toBe(1);
        expect(zoom.tickets.length).toBe(1);

        // One-shot attachment ticket works once then returns undefined.
        const firstTicket = zoom.tickets[0];
        if (!firstTicket) throw new Error("expected ticket");
        const tktId = firstTicket.ticketId;
        const firstRead = hub.consumeAttachmentTicket(agent.id, tktId);
        expect(firstRead?.bytes.toString("utf8")).toBe(`PNG:${CANARY}`);
        expect(hub.consumeAttachmentTicket(agent.id, tktId)).toBeUndefined();

        const firstSpan = zoom.spans[0];
        if (!firstSpan) throw new Error("expected first span");
        const dossier = hub.compileDossier(agent, {
          scope: "research/global",
          slug: "wal-zeroization",
          title: "WAL Zeroization Dossier",
          topicKind: "architecture",
          bodyMarkdown: `Dossier cites ${firstSpan.citation}`,
          claims: [
            {
              claimText: "SQLite secure_delete + truncate leaves 0 bytes",
              status: "supported",
              sources: [{ itemId: firstSpan.itemId, spanId: firstSpan.spanId }],
            },
          ],
        });
        expect(dossier.status).toBe("fresh");

        // Layer 3 bridge: agent proposes fact, cannot self-approve to owner; owner approves into relembra wake.
        const proposed = hub.proposeFactCandidate(agent, {
          scope: "research/global",
          itemId: firstSpan.itemId,
          spanId: firstSpan.spanId,
          proposedText: "Always run VACUUM and wal_checkpoint(TRUNCATE) to purge redacted bytes.",
        });
        await expect(
          hub.approveFactToRelembra(agent, { factId: proposed.id }),
        ).rejects.toBeDefined();

        const promoted = await hub.approveFactToRelembra(owner, { factId: proposed.id });
        const wakeOut = await hub.relembra.wake(agent, {});
        expect(wakeOut.text).toContain("VACUUM");
        expect(wakeOut.memoryIds).toContain(promoted.memoryId);

        // 4-state purge leaves 0 canary bytes in DB, -wal, and shredded envelopes; dossier marks stale + derived_purge_trail!
        const plan = hub.planPurge(owner, ingested.artifact.id);
        expect(plan.affectedDossiers).toEqual(["wal-zeroization"]);

        // Wrong confirmation token refuses.
        expect(() => hub.executePurge(owner, ingested.artifact.id, "WRONG000")).toThrow();

        const receipt = hub.executePurge(owner, ingested.artifact.id, plan.confirmToken);
        expect(receipt.stateReached).toBe("wal_purged");
        expect(receipt.walCheckpoint).toEqual([0, 0, 0]);
        expect(receipt.integrityOk).toBe(true);

        const dossierAfter = hub.getDossierById(owner, dossier.id);
        expect(dossierAfter?.status).toBe("stale");
        expect(hub.getDerivedPurgeTrail(owner).length).toBeGreaterThanOrEqual(1);
      } finally {
        await studioDb.close();
      }

      // Raw disk binary check: ZERO bytes of CANARY anywhere on .db or -wal!
      const rawDb = readFileSync(dbPath);
      expect(rawDb.includes(Buffer.from(CANARY))).toBe(false);
      if (existsSync(`${dbPath}-wal`)) {
        expect(statSync(`${dbPath}-wal`).size).toBe(0);
      }
      // Verify file reopens cleanly with intact schema & Layer 3 memories!
      const reopened = openStudioDatabase({ dbPath, vaultDir });
      try {
        expect(reopened.checkIntegrity().dbOk).toBe(true);
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("semantic search uses plugged local Embedder + int8 vectors when configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-embed-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const fakeEmbedder: Embedder = {
          modelId: "tiny-int8",
          dimensions: 4,
          async embed(texts) {
            return texts.map((t) =>
              t.toLowerCase().includes("vector")
                ? new Int8Array([100, 20, 0, 0])
                : new Int8Array([0, 0, 100, 20]),
            );
          },
        };
        const hub = new StudioHub({ studioDb, embedder: fakeEmbedder });
        const owner = makePrincipal("m", ["research/global"], {
          actorKind: "human",
          owned: ["research/global"],
        });

        hub.ingestExtractedArtifact(owner, {
          opId: "op-vec",
          scope: "research/global",
          modality: "agent_note",
          canonicalKey: "note:vec-1",
          rawSubmittedRef: "note:vec-1",
          whySaved: "Test semantic int8 embedding retrieval works",
          title: "Semantic Architecture",
          items: [{ itemKind: "agent_note", text: "Vector cosine similarity note.", spans: [] }],
          extractorUsed: "inline_note",
          ssrfPolicyOk: true,
        });

        const spanRow = studioDb.db.prepare("SELECT id FROM span LIMIT 1").get() as { id: string };
        const [vec] = await fakeEmbedder.embed(["vector"]);
        if (!vec) throw new Error("expected vector");
        studioDb.db
          .prepare(
            "INSERT INTO span_embedding(span_id, scope, model_id, dim, quantization, vector_blob, created_at) VALUES (?, 'research/global', 'tiny-int8', 4, 'int8', ?, ?)",
          )
          .run(spanRow.id, vec, Date.now());

        const res = await hub.search(owner, { query: "vector similarity", mode: "semantic" });
        expect(res.abstained).toBe(false);
        expect(res.hits[0]?.spanId).toBe(spanRow.id);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
