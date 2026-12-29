import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IngestJobRunner } from "../src/connectors/runner.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import {
  listStagedProposals,
  purgeExpiredStagedProposals,
  rejectStagedProposal,
  stageVerifiedProposal,
  verifyTranscriptProposal,
} from "../src/import/quote-verifier.js";
import { type ExternalDbFormat, importExternalMemoryDb } from "../src/import/sqlite-importers.js";
import type { StudioPrincipal } from "../src/types.js";

function makeOwner(scope = "research/global"): StudioPrincipal {
  return {
    id: "owner",
    readable: [scope],
    writable: [scope],
    promotable: [scope],
    owned: [scope],
    pinnable: [scope],
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "test", harness: "bun", model: "local", host: "local" },
  };
}

describe("doc decision ADR, quote-verifier staging, and read-only SQLite importers", () => {
  test("doc decision writes decisions/<slug>.md retrievable via exact doc: lookup and history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-adr-"));
    try {
      const dbPath = join(dir, "studio.db");
      const vaultDir = join(dir, "vault");
      const proc = spawnSync(
        process.execPath,
        [
          "run",
          "src/cli/main.ts",
          "doc",
          "decision",
          "--db",
          dbPath,
          "--vault",
          vaultDir,
          "--slug",
          "use-wal-mode",
          "--title",
          "Use WAL Mode",
          "--context",
          "Concurrent readers must not block writers.",
          "--decision",
          "Keep SQLite in WAL mode with FULL synchronous durability.",
          "--alternatives",
          "Rollback journal mode rejected for reader contention.",
          "--consequences",
          "Checkpoint and scrub WAL on redaction.",
          "--why",
          "Persist architecture decision record in living docs",
        ],
        { encoding: "utf8" },
      );
      expect(proc.status).toBe(0);
      const out = JSON.parse(proc.stdout) as { docPath: string; artifactId: string };
      expect(out.docPath).toBe("decisions/use-wal-mode.md");

      const studioDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makeOwner();
        const search = await hub.search(owner, {
          query: "doc:decisions/use-wal-mode.md",
          maxPerArtifact: 10,
        });
        expect(search.abstained).toBe(false);
        expect(search.hits.map((h) => h.text).join("\n")).toContain("Keep SQLite in WAL mode");
        const history = hub.listArtifactRevisions(owner, {
          scope: "research/global",
          docPath: "decisions/use-wal-mode.md",
        });
        expect(history.revisions.length).toBe(1);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("quote-verifier enforces verbatim/speaker/session/order and isolates 0600 staging from Layer 1/3", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-quote-"));
    try {
      const stagingDir = join(dir, "staging");
      const transcript = {
        sessionId: "sess-1",
        turns: [
          { index: 0, speaker: "alice", text: "Always pin lockfiles in CI builds." },
          { index: 1, speaker: "bob", text: "Agreed, avoid unpinned ranges." },
          { index: 2, speaker: "alice", text: "Document that in the release checklist." },
        ],
      };

      expect(
        verifyTranscriptProposal(transcript, {
          sessionId: "wrong",
          speaker: "alice",
          startTurn: 0,
          endTurn: 0,
          quote: "Always pin lockfiles",
          claim: "Pin lockfiles",
          scope: "research/global",
        }),
      ).toEqual({ valid: false, reason: "session_mismatch" });

      expect(
        verifyTranscriptProposal(transcript, {
          sessionId: "sess-1",
          speaker: "bob",
          startTurn: 0,
          endTurn: 0,
          quote: "Always pin lockfiles",
          claim: "Pin lockfiles",
          scope: "research/global",
        }),
      ).toEqual({ valid: false, reason: "speaker_mismatch" });

      expect(
        verifyTranscriptProposal(transcript, {
          sessionId: "sess-1",
          speaker: "alice",
          startTurn: 2,
          endTurn: 0,
          quote: "Always pin lockfiles",
          claim: "Pin lockfiles",
          scope: "research/global",
        }),
      ).toEqual({ valid: false, reason: "invalid_turn_bounds" });

      expect(
        verifyTranscriptProposal(transcript, {
          sessionId: "sess-1",
          speaker: "alice",
          startTurn: 0,
          endTurn: 0,
          quote: "Never pin lockfiles",
          claim: "Pin lockfiles",
          scope: "research/global",
        }),
      ).toEqual({ valid: false, reason: "quote_not_verbatim" });

      const staged = stageVerifiedProposal(
        stagingDir,
        transcript,
        {
          id: "prop-1",
          sessionId: "sess-1",
          speaker: "alice",
          startTurn: 0,
          endTurn: 0,
          quote: "Always pin lockfiles in CI builds.",
          claim: "UniqueStagedSentinel991 lockfiles pinned",
          scope: "research/global",
        },
        { nowMs: 1_000, ttlMs: 500 },
      );
      expect(statSync(stagingDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(stagingDir, "prop-1.json")).mode & 0o777).toBe(0o600);
      expect(listStagedProposals(stagingDir).map((p) => p.id)).toEqual([staged.id]);

      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makeOwner();
        expect((await hub.search(owner, { query: "UniqueStagedSentinel991" })).abstained).toBe(
          true,
        );
        expect(await hub.relembra.find(owner, { query: "UniqueStagedSentinel991" })).toEqual([]);
      } finally {
        await studioDb.close();
      }

      // Expiry shreds and unlinks.
      expect(purgeExpiredStagedProposals(stagingDir, 1_500)).toBe(1);
      expect(existsSync(join(stagingDir, "prop-1.json"))).toBe(false);

      // Explicit reject shreds and unlinks.
      stageVerifiedProposal(stagingDir, transcript, {
        id: "prop-2",
        sessionId: "sess-1",
        speaker: "alice",
        startTurn: 2,
        endTurn: 2,
        quote: "release checklist",
        claim: "Checklist reminder",
        scope: "research/global",
      });
      expect(rejectStagedProposal(stagingDir, "prop-2")).toBe(true);
      expect(existsSync(join(stagingDir, "prop-2.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sqlite-importers read all 4 formats read-only, scrub secrets, replay-suppress via hash ledger, and never write Layer 3", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-imp-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const runner = new IngestJobRunner({ hub });
        const owner = makeOwner();
        const fixtures: { format: ExternalDbFormat; sql: string; insert: string }[] = [
          {
            format: "etch",
            sql: "CREATE TABLE memories (id TEXT PRIMARY KEY, title TEXT, content TEXT);",
            insert:
              "INSERT INTO memories VALUES ('e1', 'Etch Note', 'Use strict checks with password=supersecretvalue')",
          },
          {
            format: "engram",
            sql: "CREATE TABLE observations (id INTEGER PRIMARY KEY, title TEXT, observation TEXT);",
            insert:
              "INSERT INTO observations VALUES (1, 'Engram Obs', 'Observed latency drop after indexing')",
          },
          {
            format: "claude-mem",
            sql: "CREATE TABLE observations (id TEXT PRIMARY KEY, title TEXT, narrative TEXT);",
            insert:
              "INSERT INTO observations VALUES ('c1', 'Claude Mem', 'Token ghp_012345678901234567890123456789 should be scrubbed')",
          },
          {
            format: "specmem",
            sql: "CREATE TABLE facts (id TEXT PRIMARY KEY, subject TEXT, body TEXT);",
            insert:
              "INSERT INTO facts VALUES ('s1', 'SpecMem Fact', 'Deterministic tie breaking prevents drift')",
          },
        ];

        for (const fx of fixtures) {
          const srcDb = join(dir, `${fx.format}.db`);
          const sdb = new DatabaseSync(srcDb);
          sdb.exec(fx.sql);
          sdb.exec(fx.insert);
          sdb.close();
          const beforeBytes = readFileSync(srcDb);
          const ledgerPath = join(dir, `${fx.format}-ledger.json`);

          const first = await importExternalMemoryDb(runner, owner, {
            format: fx.format,
            sourceDbPath: srcDb,
            scope: "research/global",
            whySaved: `Import ${fx.format} fixture into Layer 1 only`,
            replayLedgerPath: ledgerPath,
          });
          expect(first.scanned).toBe(1);
          expect(first.imported).toBe(1);
          expect(first.skippedReplay).toBe(0);
          expect(readFileSync(srcDb).equals(beforeBytes)).toBe(true);
          expect(statSync(ledgerPath).mode & 0o777).toBe(0o600);
          const ledgerRaw = readFileSync(ledgerPath, "utf8");
          expect(ledgerRaw).not.toContain("supersecretvalue");
          expect(ledgerRaw).not.toContain("indexing");

          const second = await importExternalMemoryDb(runner, owner, {
            format: fx.format,
            sourceDbPath: srcDb,
            scope: "research/global",
            whySaved: `Re-run ${fx.format} import to test replay suppression`,
            replayLedgerPath: ledgerPath,
          });
          expect(second.imported).toBe(0);
          expect(second.skippedReplay).toBe(1);
        }

        // Confirm secrets were scrubbed and Layer 3 memories count remains strictly 0.
        const leakCheck = await hub.search(owner, { query: "supersecretvalue" });
        expect(leakCheck.abstained).toBe(true);
        const ghCheck = await hub.search(owner, { query: "ghp_012345678901234567890123456789" });
        expect(ghCheck.abstained).toBe(true);
        expect(studioDb.db.prepare("SELECT count(*) AS n FROM memories").get()?.["n"]).toBe(0);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sqlite-importers include scope in replay identity and do not poison ledger on failed/cancelled jobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-imp-edge-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const runner = new IngestJobRunner({ hub });
        const ownerA = makeOwner("scope/a");
        const ownerB = makeOwner("scope/b");
        const srcDb = join(dir, "shared.db");
        const sdb = new DatabaseSync(srcDb);
        sdb.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, title TEXT, content TEXT);");
        sdb.exec(
          "INSERT INTO memories VALUES ('e1', 'Shared Note', 'Cross-scope deterministic import entry');",
        );
        sdb.close();
        const ledgerPath = join(dir, "shared-ledger.json");

        // Import same DB into two distinct scopes sharing one ledger.
        const resA = await importExternalMemoryDb(runner, ownerA, {
          format: "etch",
          sourceDbPath: srcDb,
          scope: "scope/a",
          whySaved: "Import into scope A",
          replayLedgerPath: ledgerPath,
        });
        const resB = await importExternalMemoryDb(runner, ownerB, {
          format: "etch",
          sourceDbPath: srcDb,
          scope: "scope/b",
          whySaved: "Import into scope B",
          replayLedgerPath: ledgerPath,
        });
        expect(resA.imported).toBe(1);
        expect(resB.imported).toBe(1);
        expect(resB.skippedReplay).toBe(0);

        // Failed or cancelled runner outcome must increment failed, not imported, and keep ledger clean.
        const fakeLedger = join(dir, "failed-ledger.json");
        const fakeRunner = {
          submitAndWait: async () => ({
            job: { state: "failed" as const },
            artifact: undefined,
          }),
        } as unknown as IngestJobRunner;
        const failedRes = await importExternalMemoryDb(fakeRunner, ownerA, {
          format: "etch",
          sourceDbPath: srcDb,
          scope: "scope/a",
          whySaved: "Test failed job handling",
          replayLedgerPath: fakeLedger,
        });
        expect(failedRes.imported).toBe(0);
        expect(failedRes.failed).toBe(1);
        expect(failedRes.hashes).toEqual([]);
        expect(JSON.parse(readFileSync(fakeLedger, "utf8")).hashes).toEqual([]);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
