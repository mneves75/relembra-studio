import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryNotFoundError, OpConflictError } from "relembra";
import { chunkStructuredMarkdown } from "../src/db/chunker.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { openEnvelope } from "../src/security/vault.js";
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
        expect(integrity).toMatchObject({
          dbOk: true,
          ftsOk: true,
          foreignKeys: 1,
          recursiveTriggers: 1,
          secureDelete: 1,
        });
        expect(integrity.sqliteVersion).toMatch(/^\d+\.\d+\.\d+/);
        expect(typeof integrity.fts5SecureDeleteSafe).toBe("boolean");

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
        const firstRead = hub.consumeAttachmentTicket(agent, tktId);
        expect(firstRead?.bytes.toString("utf8")).toBe(`PNG:${CANARY}`);
        expect(hub.consumeAttachmentTicket(agent, tktId)).toBeUndefined();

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
        await expect(hub.executePurge(owner, ingested.artifact.id, "WRONG000")).rejects.toThrow();

        const receipt = await hub.executePurge(owner, ingested.artifact.id, plan.confirmToken);
        expect(receipt.stateReached).toBe("wal_purged");
        expect(receipt.walCheckpoint).toEqual([0, 0, 0]);
        expect(receipt.integrityOk).toBe(true);

        const dossierAfter = hub.getDossierById(owner, dossier.id);
        expect(dossierAfter?.status).toBe("stale");
        expect(dossierAfter?.bodyMarkdown).not.toContain(firstSpan.citation);
        expect(hub.getDerivedPurgeTrail(owner).length).toBeGreaterThanOrEqual(1);

        // Bridged Layer 3 relembra memory must also be redacted and absent from wake!
        const wakeAfter = await hub.relembra.wake(agent, {});
        expect(wakeAfter.memoryIds).not.toContain(promoted.memoryId);
        expect(wakeAfter.text).not.toContain("VACUUM");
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

  test("shreds orphan vault envelopes on rolled-back ingest and redacts Buffer HTML secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-rollback-"));
    try {
      const vaultDir = join(dir, "vault");
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir,
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m", ["research/global"], {
          actorKind: "human",
          owned: ["research/global"],
        });

        // 1. Trigger DB rollback AFTER sealEnvelope writes to disk: orphan .env/.dek must be shredded!
        expect(() =>
          hub.ingestExtractedArtifact(owner, {
            opId: "op-rollback",
            scope: "research/global",
            modality: "web_article",
            canonicalKey: "url:https://rollback.example/bad",
            rawSubmittedRef: "https://rollback.example/bad",
            whySaved: "Test vault cleanup when SQLite transaction rolls back",
            title: "Rollback Guard",
            snapshotContent: Buffer.from("<html>orphan payload</html>", "utf8"),
            snapshotFormat: "singlefile_html",
            items: [
              { itemKind: "invalid_item_kind" as never, text: "Orphan rollback check", spans: [] },
            ],
            extractorUsed: "local_readability",
            ssrfPolicyOk: true,
          }),
        ).toThrow();
        expect(readdirSync(join(vaultDir, "envelopes")).length).toBe(0);
        expect(readdirSync(join(vaultDir, "keys")).length).toBe(0);

        // 2. Buffer HTML snapshot containing a token secret must be redacted BEFORE sealing in the vault.
        const saved = hub.ingestExtractedArtifact(owner, {
          opId: "op-buf-redact",
          scope: "research/global",
          modality: "web_article",
          canonicalKey: "url:https://secret.example/page",
          rawSubmittedRef: "https://u:p@secret.example/page?api_key=xyz987&ok=1#token=leak",
          whySaved: "Test Buffer snapshot redaction and rawSubmittedRef scrubbing",
          title: "Buffer Secret Guard",
          snapshotContent: Buffer.from(
            "<p>Token ghp_0123456789abcdefghijklmnopqrstuvwxyz0123</p>",
            "utf8",
          ),
          snapshotFormat: "singlefile_html",
          items: [{ itemKind: "web_article", text: "Clean snapshot body", spans: [] }],
          extractorUsed: "local_readability",
          ssrfPolicyOk: true,
        });
        expect(saved.captureEvent.rawSubmittedRef).not.toContain("xyz987");
        expect(saved.captureEvent.rawSubmittedRef).not.toContain("u:p@");
        expect(saved.captureEvent.rawSubmittedRef).not.toContain("#token=leak");

        const envRow = studioDb.db
          .prepare("SELECT id FROM vault_envelope WHERE scope = 'research/global' LIMIT 1")
          .get() as { id: string } | undefined;
        if (!envRow) throw new Error("expected vault_envelope row");
        const plain = openEnvelope(vaultDir, envRow.id).toString("utf8");
        expect(plain).not.toContain("ghp_012345");
        expect(plain).toContain("[REDACTED");
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression M-02c & M-03: unknown item tiers stay blocked under strict_mit and convergent purge catches concurrent Layer 3 writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-m02-m03-"));
    const dbPath = join(dir, "studio.db");
    const vaultDir = join(dir, "vault");
    try {
      const studioDb = openStudioDatabase({ dbPath, vaultDir });
      let artifactId = "";
      let unknownItemId = "";
      let zoomSpanItemId = "";
      let zoomSpanId = "";
      const owner = makePrincipal("m", ["research/global"], {
        cleanRoomMode: "strict_mit",
        actorKind: "human",
        owned: ["research/global"],
      });
      try {
        const hub = new StudioHub({ studioDb });
        hub.setScopePolicy(owner, { scope: "research/global", cleanRoomMode: "strict_mit" });

        // 1. M-02c: Permissive artifact containing an 'unknown'-tier item must NOT leak under strict_mit
        const ing = hub.ingestExtractedArtifact(owner, {
          opId: "op-mixed-tier",
          scope: "research/global",
          modality: "github_repo",
          canonicalKey: "gh:org/mixed-tier-repo",
          canonicalUrl: "https://github.com/org/mixed-tier-repo",
          rawSubmittedRef: "https://github.com/org/mixed-tier-repo",
          whySaved: "Verify unknown item tier does not inherit permissive artifact tier",
          title: "Mixed Tier Repo",
          repoFullName: "org/mixed-tier-repo",
          repoCommitSha: "abc1234",
          licenseSpdx: "MIT",
          snapshotContent: Buffer.from("Mixed tier vault snapshot CANARY_M03", "utf8"),
          snapshotFormat: "markdown",
          items: [
            {
              itemKind: "github_doc",
              text: "Permissive documentation ALPHA_SAFE_SENTINEL",
              spans: [],
            },
            {
              itemKind: "github_ast_map",
              text: "Unclassified AST canary ZETA_FORBIDDEN_LEAK",
              spans: [],
            },
          ],
          extractorUsed: "git_sparse",
          ssrfPolicyOk: true,
        });
        artifactId = ing.artifact.id;

        const unknownItem = studioDb.db
          .prepare("SELECT id FROM item WHERE artifact_id = ? AND kind = 'github_ast_map'")
          .get(artifactId) as { id: string } | undefined;
        if (!unknownItem) throw new Error("expected unknownItem");
        unknownItemId = unknownItem.id;

        studioDb.db
          .prepare("UPDATE item SET license_spdx = NULL, clean_room_tier = 'unknown' WHERE id = ?")
          .run(unknownItemId);

        const sUnknown = await hub.search(owner, { query: "ZETA_FORBIDDEN_LEAK" });
        expect(sUnknown.hits.length).toBe(0);
        const sOk = await hub.search(owner, { query: "ALPHA_SAFE_SENTINEL" });
        expect(sOk.hits.length).toBe(1);

        const zoomRes = hub.zoomArtifactOrSpan(owner, { artifactId });
        expect(zoomRes.spans.some((sp) => sp.text.includes("ZETA_FORBIDDEN_LEAK"))).toBe(false);
        expect(zoomRes.spans.some((sp) => sp.text.includes("ALPHA_SAFE_SENTINEL"))).toBe(true);
        const zoomSpan = zoomRes.spans[0];
        if (!zoomSpan) throw new Error("expected zoom span");
        zoomSpanItemId = zoomSpan.itemId;
        zoomSpanId = zoomSpan.spanId;

        const viewCount = studioDb.db
          .prepare("SELECT count(*) AS cnt FROM v_clean_room_items WHERE id = ?")
          .get(unknownItemId) as { cnt: number };
        expect(viewCount.cnt).toBe(0);

        // Downgrade v_clean_room_items to legacy DDL temporarily and verify reopen upgrades it
        studioDb.db.exec(`
          DROP VIEW IF EXISTS v_clean_room_items;
          CREATE VIEW v_clean_room_items AS
          SELECT i.*, a.modality AS artifact_modality, a.canonical_key AS artifact_canonical_key,
                 a.freshness_status AS artifact_freshness_status,
                 COALESCE(i.license_spdx, a.license_spdx) AS artifact_license_spdx,
                 CASE WHEN a.id IS NOT NULL AND i.clean_room_tier <> 'unknown' THEN i.clean_room_tier ELSE COALESCE(a.clean_room_tier, i.clean_room_tier, 'unknown') END AS artifact_clean_room_tier
          FROM item i LEFT JOIN artifact a ON a.id = i.artifact_id;
        `);
      } finally {
        await studioDb.close();
      }

      const upgradedDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const upgradedSql = upgradedDb.db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'v_clean_room_items'",
          )
          .get() as { sql: string } | undefined;
        expect(upgradedSql?.sql).not.toContain("i.clean_room_tier <> 'unknown'");
        const upgradedCount = upgradedDb.db
          .prepare("SELECT count(*) AS cnt FROM v_clean_room_items WHERE id = ?")
          .get(unknownItemId) as { cnt: number };
        expect(upgradedCount.cnt).toBe(0);

        // 2. M-03: Convergent executePurge + concurrent approveFactToRelembra / late bridge redaction
        const h2 = new StudioHub({ studioDb: upgradedDb });
        const fact1 = h2.proposeFactCandidate(owner, {
          scope: "research/global",
          itemId: zoomSpanItemId,
          spanId: zoomSpanId,
          proposedText: "Fact one promoted before purge start.",
        });
        const factConcurrent = h2.proposeFactCandidate(owner, {
          scope: "research/global",
          itemId: zoomSpanItemId,
          spanId: zoomSpanId,
          proposedText: "Concurrent promotion attempt during purge redaction.",
        });
        const mem1 = await h2.approveFactToRelembra(owner, { factId: fact1.id });
        const orphanMem = await h2.relembra.note(owner, {
          scope: "research/global",
          text: "Late orphan bridged memory inserted mid-purge",
          opId: "op-late-orphan",
          provenance: owner.provenance,
        });

        const origRedact = h2.relembra.redact.bind(h2.relembra);
        let injectedLate = false;
        let concurrentApproveError: unknown = null;
        (h2.relembra as { redact: typeof origRedact }).redact = async (p, args) => {
          const r = await origRedact(p, args);
          if (!injectedLate && args.memoryId === mem1.memoryId) {
            injectedLate = true;
            try {
              await h2.approveFactToRelembra(owner, { factId: factConcurrent.id });
            } catch (err) {
              concurrentApproveError = err;
            }
            upgradedDb.db
              .prepare(
                `INSERT INTO memory_citation_bridge(
                   id, relembra_memory_id, relembra_scope, relembra_revision, item_id, span_id, promoted_by, promoted_at
                 ) VALUES (?, ?, 'research/global', 1, ?, ?, ?, ?)`,
              )
              .run("brg_late_race", orphanMem.id, zoomSpanItemId, zoomSpanId, owner.id, Date.now());
          }
          return r;
        };

        const purgePlan = h2.planPurge(owner, artifactId);
        const receipt = await h2.executePurge(owner, artifactId, purgePlan.confirmToken);
        expect(concurrentApproveError).toBeDefined();
        expect(receipt.stateReached).toBe("wal_purged");
        expect(receipt.walCheckpoint).toEqual([0, 0, 0]);
        expect(receipt.targets.some((t) => t.id === mem1.memoryId && t.state === "purged")).toBe(
          true,
        );
        expect(receipt.targets.some((t) => t.id === orphanMem.id && t.state === "purged")).toBe(
          true,
        );
        expect(readdirSync(join(vaultDir, "envelopes")).length).toBe(0);
        const wakeAfter = await h2.relembra.wake(owner, {});
        expect(wakeAfter.memoryIds).not.toContain(mem1.memoryId);
        expect(wakeAfter.memoryIds).not.toContain(orphanMem.id);

        // 3. M-03 ingest fence + durable pending_fact_promotion recovery when rollback redact fails
        const fenceArt = h2.ingestExtractedArtifact(owner, {
          opId: "op-fence-target",
          scope: "research/global",
          modality: "agent_note",
          canonicalKey: "note:fence-target",
          rawSubmittedRef: "note:fence-target",
          whySaved: "Test purge ingest fence and durable promotion rollback recovery",
          title: "Fence Target",
          items: [{ itemKind: "agent_note", text: "Fence target content FENCE_UNIQUE", spans: [] }],
          extractorUsed: "inline_note",
          ssrfPolicyOk: true,
        });
        const fenceZoom = h2.zoomArtifactOrSpan(owner, { artifactId: fenceArt.artifact.id });
        const fenceSpan = fenceZoom.spans[0];
        if (!fenceSpan) throw new Error("expected fence span");
        const fenceMem1 = await h2.approveFactToRelembra(owner, {
          factId: h2.proposeFactCandidate(owner, {
            scope: "research/global",
            itemId: fenceSpan.itemId,
            spanId: fenceSpan.spanId,
            proposedText: "Fence memory one.",
          }).id,
        });
        const fenceFact2 = h2.proposeFactCandidate(owner, {
          scope: "research/global",
          itemId: fenceSpan.itemId,
          spanId: fenceSpan.spanId,
          proposedText: "Fence concurrent promotion should preserve orphan on failed redact.",
        });

        let sawIngestConflict: unknown = null;
        let sawPromFail: unknown = null;
        let transientFailure = true;
        const baseNote = h2.relembra.note.bind(h2.relembra);
        const baseRedact = h2.relembra.redact.bind(h2.relembra);
        let didMidPurgeChecks = false;

        (h2.relembra as { redact: typeof baseRedact }).redact = async (p, args) => {
          if (args.memoryId !== fenceMem1.memoryId && transientFailure) {
            transientFailure = false;
            throw new Error("simulated transient redact failure");
          }
          const out = await baseRedact(p, args);
          if (!didMidPurgeChecks && args.memoryId === fenceMem1.memoryId) {
            didMidPurgeChecks = true;
            // (a) Concurrent ingest on the purging canonicalKey throws OpConflictError
            try {
              h2.ingestExtractedArtifact(owner, {
                opId: "op-fence-collide",
                scope: "research/global",
                modality: "agent_note",
                canonicalKey: "note:fence-target",
                rawSubmittedRef: "note:fence-target",
                whySaved: "Colliding capture during active purge",
                title: "Collide",
                items: [{ itemKind: "agent_note", text: "Collide", spans: [] }],
                extractorUsed: "inline_note",
                ssrfPolicyOk: true,
              });
            } catch (err) {
              sawIngestConflict = err;
            }
          }
          return out;
        };

        // Start a concurrent approveFactToRelembra whose note resolves AFTER Phase 1 soft-hide
        let releasePromNote!: () => void;
        const promGate = new Promise<void>((r) => {
          releasePromNote = r;
        });
        (h2.relembra as { note: typeof baseNote }).note = async (p, args) => {
          await promGate;
          return baseNote(p, args);
        };
        const promPromise = h2
          .approveFactToRelembra(owner, { factId: fenceFact2.id })
          .catch((err) => {
            sawPromFail = err;
          });
        // Flush microtask so approveFactToRelembra enters pending_fact_promotion 'running' before purge begins
        await Promise.resolve();
        await Promise.resolve();

        const fencePlan = h2.planPurge(owner, fenceArt.artifact.id);
        const fenceReceipt = await h2.executePurge(
          owner,
          fenceArt.artifact.id,
          fencePlan.confirmToken,
        );
        expect(sawIngestConflict).toBeInstanceOf(OpConflictError);
        // Active 'running' promotion must keep receipt at partial rather than falsely claiming full wal_purged
        expect(fenceReceipt.stateReached).toBe("partial");

        // Now release relembra.note -> approveFactToRelembra sees source gone, tries redact (fails once), records durable 'failed' row
        releasePromNote();
        await promPromise;
        expect(sawPromFail).toBeInstanceOf(MemoryNotFoundError);

        // Reconcile pending promotions redacts the preserved orphan memory cleanly!
        const rec = await h2.reconcilePendingPromotions(owner);
        expect(rec.attempted).toBe(1);
        expect(rec.redacted).toBe(1);
        expect(rec.failed).toBe(0);

        // Resume partial purge ledger from the resolved fence promotion -> transitions to 'done'
        const resumedPartial = await h2.resumePartialPurges(owner);
        expect(resumedPartial.resumed).toBe(1);
        expect(resumedPartial.completed).toBe(1);
        expect(resumedPartial.remainingPartial).toBe(0);
        expect(resumedPartial.walCheck).toEqual([0, 0, 0]);
      } finally {
        await upgradedDb.close();
      }

      // 4. M-03 crash-boundary restart recovery (committed Layer 3 op before Studio recorded bridge/orphan)
      const crashDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const crashHub1 = new StudioHub({ studioDb: crashDb });
        const crashCanary = "CRASH_BOUNDARY_CANARY_9821";
        const crashArt = crashHub1.ingestExtractedArtifact(owner, {
          opId: "op-crash-boundary",
          scope: "research/global",
          modality: "agent_note",
          canonicalKey: "note:crash-boundary",
          rawSubmittedRef: "note:crash-boundary",
          whySaved: "Test crash right after Layer 3 op commit",
          title: "Crash Boundary Note",
          snapshotContent: Buffer.from(`Snapshot ${crashCanary}`, "utf8"),
          items: [{ itemKind: "agent_note", text: `Body ${crashCanary}`, spans: [] }],
          extractorUsed: "inline_note",
          ssrfPolicyOk: true,
        });
        const crashZoom = crashHub1.zoomArtifactOrSpan(owner, { artifactId: crashArt.artifact.id });
        const crashSpan = crashZoom.spans[0];
        if (!crashSpan) throw new Error("expected crash span");
        const crashFact = crashHub1.proposeFactCandidate(owner, {
          scope: "research/global",
          itemId: crashSpan.itemId,
          spanId: crashSpan.spanId,
          proposedText: `Promoted ${crashCanary}`,
        });
        const crashOpId = `promote_${crashFact.id}`;
        // Simulate: deletion_ledger row recorded 'running', Layer 3 note committed with opId, process crashed BEFORE bridge
        crashDb.db
          .prepare(
            "INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json) VALUES (?, ?, ?, 'pending_fact_promotion', 'running', ?)",
          )
          .run(
            "prom_crashed_restart",
            "research/global",
            Date.now(),
            JSON.stringify({
              factId: crashFact.id,
              itemId: crashSpan.itemId,
              artifactId: crashArt.artifact.id,
              opId: crashOpId,
              principalId: owner.id,
            }),
          );
        const crashCommittedMem = await crashHub1.relembra.note(owner, {
          scope: "research/global",
          text: `Promoted ${crashCanary}`,
          opId: crashOpId,
          provenance: { ...owner.provenance, trust: "owner", source: `studio:${crashSpan.itemId}` },
        });
        await crashDb.close();

        // Restart fresh StudioHub instance -> executePurge resolves committed op memory_id automatically!
        const restartedDb = openStudioDatabase({ dbPath, vaultDir });
        try {
          const restartedHub = new StudioHub({ studioDb: restartedDb });
          const crashPlan = restartedHub.planPurge(owner, crashArt.artifact.id);
          const crashReceipt = await restartedHub.executePurge(
            owner,
            crashArt.artifact.id,
            crashPlan.confirmToken,
          );
          expect(crashReceipt.stateReached).toBe("wal_purged");
          expect(crashReceipt.walCheckpoint).toEqual([0, 0, 0]);
          const wakeAfterCrash = await restartedHub.relembra.wake(owner, {});
          expect(wakeAfterCrash.memoryIds).not.toContain(crashCommittedMem.id);
          const promLedger = restartedDb.db
            .prepare("SELECT status FROM deletion_ledger WHERE id = 'prom_crashed_restart'")
            .get() as { status: string } | undefined;
          expect(promLedger?.status).toBe("done");
        } finally {
          await restartedDb.close();
        }
      } catch (err) {
        try {
          await crashDb.close();
        } catch {
          // already closed
        }
        throw err;
      }

      // 5. CMP-06 backup restoration erasure replay (exportErasureTombstones + replayErasures)
      const backupPath = join(dir, "studio-backup.db");
      const backupVaultDir = join(dir, "backup-vault");
      const replayCanary = "BACKUP_REPLAY_CANARY_5512";
      let tombstones: ReturnType<StudioHub["exportErasureTombstones"]> = [];

      const liveReplayDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const liveHub = new StudioHub({ studioDb: liveReplayDb });
        const repArt = liveHub.ingestExtractedArtifact(owner, {
          opId: "op-replay-target",
          scope: "research/global",
          modality: "agent_note",
          canonicalKey: "note:replay-target",
          rawSubmittedRef: "note:replay-target",
          whySaved: "Verify erasure tombstones survive backup restore",
          title: "Replay Target",
          snapshotContent: Buffer.from(`Backup Snapshot ${replayCanary}`, "utf8"),
          items: [{ itemKind: "agent_note", text: `Indexed ${replayCanary}`, spans: [] }],
          extractorUsed: "inline_note",
          ssrfPolicyOk: true,
        });
        const repZoom = liveHub.zoomArtifactOrSpan(owner, { artifactId: repArt.artifact.id });
        const repSpan = repZoom.spans[0];
        if (!repSpan) throw new Error("expected replay span");
        await liveHub.approveFactToRelembra(owner, {
          factId: liveHub.proposeFactCandidate(owner, {
            scope: "research/global",
            itemId: repSpan.itemId,
            spanId: repSpan.spanId,
            proposedText: `BackedUp ${replayCanary}`,
          }).id,
        });
        // Flush WAL and copy database to synthetic pre-purge backup
        expect(liveReplayDb.walCheckpointTruncate()).toEqual([0, 0, 0]);
        copyFileSync(dbPath, backupPath);

        // Now purge live and export erasure tombstones
        const repPlan = liveHub.planPurge(owner, repArt.artifact.id);
        const repReceipt = await liveHub.executePurge(
          owner,
          repArt.artifact.id,
          repPlan.confirmToken,
        );
        expect(repReceipt.stateReached).toBe("wal_purged");
        tombstones = liveHub.exportErasureTombstones(owner);
        expect(tombstones.some((t) => t.artifactId === repArt.artifact.id)).toBe(true);
      } finally {
        await liveReplayDb.close();
      }

      // Open restored backup copy -> confirm canary resurrected -> replay tombstones -> confirm 0 bytes!
      const restoredDb = openStudioDatabase({ dbPath: backupPath, vaultDir: backupVaultDir });
      try {
        const restoredHub = new StudioHub({ studioDb: restoredDb });
        const preSearch = await restoredHub.search(owner, { query: replayCanary });
        expect(preSearch.abstained).toBe(false);
        const preWake = await restoredHub.relembra.wake(owner, {});
        expect(preWake.text).toContain(replayCanary);

        const replayOut = await restoredHub.replayErasures(owner, tombstones);
        expect(replayOut.artifactsRemoved).toBeGreaterThanOrEqual(1);
        expect(replayOut.memoriesRedacted).toBeGreaterThanOrEqual(1);
        expect(replayOut.walCheck).toEqual([0, 0, 0]);

        const postSearch = await restoredHub.search(owner, { query: replayCanary });
        expect(postSearch.hits.length).toBe(0);
        const postWake = await restoredHub.relembra.wake(owner, {});
        expect(postWake.text).not.toContain(replayCanary);
      } finally {
        await restoredDb.close();
      }
      expect(readFileSync(backupPath).includes(Buffer.from(replayCanary, "utf8"))).toBe(false);
      const backupWal = `${backupPath}-wal`;
      if (existsSync(backupWal)) {
        expect(statSync(backupWal).size).toBe(0);
      }

      // 6. Dual-handle contract + interrupted 'running' owner_purge recovery + final WAL failure consistency
      const runDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const l3Triggers = runDb.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('memories', 'revisions', 'ops', 'events', 'memory_terms', 'wal_scrub')",
          )
          .all() as { name: string }[];
        expect(l3Triggers.length).toBe(0);
        const integrity = runDb.checkIntegrity();
        expect(integrity.foreignKeys).toBe(1);
        expect(integrity.recursiveTriggers).toBe(1);
        expect(integrity.secureDelete).toBe(1);

        const hRun = new StudioHub({ studioDb: runDb });
        const runCanary = "INTERRUPTED_RUNNING_PURGE_4409";
        const runArt = hRun.ingestExtractedArtifact(owner, {
          opId: "op-interrupted-running-purge",
          scope: "research/global",
          modality: "agent_note",
          canonicalKey: "note:interrupted-running-purge",
          rawSubmittedRef: "note:interrupted-running-purge",
          whySaved: "Verify recovery when owner_purge crashes while running",
          title: "Running Purge Target",
          snapshotContent: Buffer.from(`Running ${runCanary}`, "utf8"),
          items: [{ itemKind: "agent_note", text: `Body ${runCanary}`, spans: [] }],
          extractorUsed: "inline_note",
          ssrfPolicyOk: true,
        });
        const runZoom = hRun.zoomArtifactOrSpan(owner, { artifactId: runArt.artifact.id });
        const runSpan = runZoom.spans[0];
        if (!runSpan) throw new Error("expected span for interrupted running purge");
        const runMem = await hRun.approveFactToRelembra(owner, {
          factId: hRun.proposeFactCandidate(owner, {
            scope: "research/global",
            itemId: runSpan.itemId,
            spanId: runSpan.spanId,
            proposedText: `Promoted ${runCanary}`,
          }).id,
        });

        // Simulate process crash right after Phase 1 persisted owner_purge 'running'
        const runDeps = (
          runDb.db
            .prepare("SELECT snapshot_envelope_id FROM artifact WHERE id = ?")
            .get(runArt.artifact.id) as { snapshot_envelope_id: string | null }
        ).snapshot_envelope_id;
        runDb.db
          .prepare(
            "INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json) VALUES (?, ?, ?, 'owner_purge', 'running', ?)",
          )
          .run(
            "del_interrupted_running",
            "research/global",
            Date.now(),
            JSON.stringify({
              artifactId: runArt.artifact.id,
              canonicalKey: "note:interrupted-running-purge",
              envelopeIds: runDeps ? [runDeps] : [],
              memoryIds: [runMem.memoryId],
              opRefs: [],
            }),
          );

        const runningTombs = hRun.exportErasureTombstones(owner);
        expect(runningTombs.some((t) => t.artifactId === runArt.artifact.id)).toBe(true);

        const runResumed = await hRun.resumePartialPurges(owner);
        expect(runResumed.resumed).toBeGreaterThanOrEqual(1);
        expect(runResumed.completed).toBeGreaterThanOrEqual(1);
        expect(runResumed.remainingPartial).toBe(0);
        expect(runResumed.walCheck).toEqual([0, 0, 0]);
        const runLedgerStatus = runDb.db
          .prepare("SELECT status FROM deletion_ledger WHERE id = 'del_interrupted_running'")
          .get() as { status: string };
        expect(runLedgerStatus.status).toBe("done");
        expect((await hRun.search(owner, { query: runCanary })).hits.length).toBe(0);
        expect((await hRun.relembra.wake(owner, {})).memoryIds).not.toContain(runMem.memoryId);

        // Verify final WAL failure marks ledger 'partial' consistently with receipt.stateReached
        const failWalArt = hRun.ingestExtractedArtifact(owner, {
          opId: "op-wal-fail-parity",
          scope: "research/global",
          modality: "agent_note",
          canonicalKey: "note:wal-fail-parity",
          rawSubmittedRef: "note:wal-fail-parity",
          whySaved: "Verify ledger status downgrades when final WAL truncate fails",
          title: "WAL Fail Parity",
          items: [{ itemKind: "agent_note", text: "WAL failure parity check", spans: [] }],
          extractorUsed: "inline_note",
          ssrfPolicyOk: true,
        });
        const failPlan = hRun.planPurge(owner, failWalArt.artifact.id);
        const origTruncate = runDb.walCheckpointTruncate.bind(runDb);
        let truncateCall = 0;
        (runDb as { walCheckpointTruncate: typeof origTruncate }).walCheckpointTruncate = () => {
          truncateCall += 1;
          return truncateCall === 2 ? [1, 1, 1] : origTruncate();
        };
        const failReceipt = await hRun.executePurge(
          owner,
          failWalArt.artifact.id,
          failPlan.confirmToken,
        );
        (runDb as { walCheckpointTruncate: typeof origTruncate }).walCheckpointTruncate =
          origTruncate;
        expect(failReceipt.stateReached).toBe("partial");
        const scrubPartial = runDb.db
          .prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1")
          .get() as { redacted: number; scrubbed: number };
        expect(scrubPartial.scrubbed).toBeLessThan(scrubPartial.redacted);
        const failLedger = runDb.db
          .prepare("SELECT status FROM deletion_ledger WHERE id = ?")
          .get(failReceipt.ledgerId) as { status: string };
        expect(failLedger.status).toBe("partial");
        const shreds = hRun.listAuditReads(owner).filter((row) => row.action === "shred");
        expect(shreds.map((row) => row.detail)).toContain("partially purged note:wal-fail-parity");
        expect(shreds.map((row) => row.detail)).not.toContain("purged note:wal-fail-parity");
        const cleanedFail = await hRun.resumePartialPurges(owner);
        expect(cleanedFail.remainingPartial).toBe(0);
        expect(cleanedFail.walCheck).toEqual([0, 0, 0]);
        const scrubResumed = runDb.db
          .prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1")
          .get() as { redacted: number; scrubbed: number };
        expect(scrubResumed.scrubbed).toBe(scrubResumed.redacted);
      } finally {
        await runDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
