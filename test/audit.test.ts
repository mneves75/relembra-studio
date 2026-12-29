import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatStudioAuditMarkdown,
  runStudioAudit,
  writeAuditMarkdownFile,
} from "../src/audit/audit.js";
import { IngestJobRunner } from "../src/connectors/runner.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import type { StudioPrincipal } from "../src/types.js";

function makeOwner(scopes: readonly string[]): StudioPrincipal {
  return {
    id: "owner",
    readable: [...scopes],
    writable: [...scopes],
    promotable: [...scopes],
    owned: [...scopes],
    pinnable: [...scopes],
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "test", harness: "bun", model: "local", host: "local" },
  };
}

describe("Studio audit, exact-ID search fast path, and anchor freshness", () => {
  test("exact art_... and doc:... lookups respect scopes, drafts, asOf, and clean-room mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-exact-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const runner = new IngestJobRunner({ hub });
        const owner = makeOwner(["scope/a", "scope/b"]);
        const readerA: StudioPrincipal = { ...owner, readable: ["scope/a"], writable: [] };

        const docA = await runner.submitAndWait(owner, {
          scope: "scope/a",
          opId: "exact-doc-a",
          modality: "local_doc",
          docPath: "guides/deploy.md",
          title: "Deploy Guide",
          text: "Deploy release builds using immutable digests.",
          whySaved: "Test exact doc and artifact ID lookup in scope/a",
        });
        const tBeforeB = Date.now() - 10_000;
        const docB = await runner.submitAndWait(owner, {
          scope: "scope/b",
          opId: "exact-doc-b",
          modality: "local_doc",
          docPath: "secrets/internal.md",
          title: "Internal Doc",
          text: "Scoped exclusively to scope/b.",
          whySaved: "Ensure scope isolation holds on exact ID lookups",
        });
        const draftOnly = hub.proposeDocumentDraft(owner, {
          scope: "scope/a",
          docPath: "guides/draft-only.md",
          title: "Draft Only",
          text: "Unpublished draft content must stay hidden.",
          whySaved: "Verify drafts remain invisible on exact doc lookup",
          opId: "exact-draft-only",
        });

        const byArt = await hub.search(readerA, { query: docA.artifact?.id as string });
        expect(byArt.abstained).toBe(false);
        expect(byArt.hits[0]?.artifactId).toBe(docA.artifact?.id as string);

        const byDoc = await hub.search(readerA, { query: "doc:guides/deploy.md" });
        expect(byDoc.abstained).toBe(false);
        expect(byDoc.hits[0]?.canonicalKey).toBe("doc:guides/deploy.md");

        // Foreign scope artifact & doc never leak.
        const foreignArt = await hub.search(readerA, { query: docB.artifact?.id as string });
        expect(foreignArt.abstained).toBe(true);
        expect(foreignArt.hits).toEqual([]);
        const foreignDoc = await hub.search(owner, {
          query: "doc:secrets/internal.md",
          scopes: ["scope/a"],
        });
        expect(foreignDoc.abstained).toBe(true);

        // Drafts remain hidden on exact lookup.
        const draftLookup = await hub.search(readerA, { query: "doc:guides/draft-only.md" });
        expect(draftLookup.abstained).toBe(true);
        expect(draftOnly.draft.itemId).toBeTruthy();

        // asOf before ingestion returns abstained.
        const pastLookup = await hub.search(readerA, {
          query: "doc:guides/deploy.md",
          asOf: tBeforeB,
        });
        expect(pastLookup.abstained).toBe(true);

        // Unknown/unlicensed tier filtered out by strict_mit clean-room mode.
        studioDb.db
          .prepare("UPDATE item SET clean_room_tier = 'unknown' WHERE artifact_id = ?")
          .run(docA.artifact?.id as string);
        const strictLookup = await hub.search(readerA, {
          query: "doc:guides/deploy.md",
          cleanRoomMode: "strict_mit",
        });
        expect(strictLookup.abstained).toBe(true);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("audit detects stale memory refs, sha256 vs git-blob anchors, symlink escapes, and enforces 0600 --md", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-audit-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "rst-outside-"));
    try {
      const repoDir = join(dir, "repo");
      mkdirSync(repoDir, { recursive: true });
      const targetContent = Buffer.from("hello anchor world\n", "utf8");
      writeFileSync(join(repoDir, "target.txt"), targetContent);
      writeFileSync(join(outsideDir, "secret.txt"), "do not read outside root\n");
      mkdirSync(join(repoDir, "sub"), { recursive: true });
      symlinkSync(outsideDir, join(repoDir, "sub", "escape"));

      const sha256 = createHash("sha256").update(targetContent).digest("hex");
      const gitBlob = createHash("sha1")
        .update(`blob ${targetContent.length}\0`)
        .update(targetContent)
        .digest("hex");
      const staleSha256 = "0".repeat(64);

      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const runner = new IngestJobRunner({ hub });
        const owner = makeOwner(["research/global"]);

        const oldMem = await hub.relembra.note(owner, {
          scope: "research/global",
          text: "Legacy database pool setting is 8 connections",
          provenance: { ...owner.provenance, trust: "owner" },
        });
        await hub.relembra.supersede(owner, {
          memoryId: oldMem.id,
          text: "Current database pool setting is 16 connections",
          provenance: { ...owner.provenance, trust: "owner" },
        });
        await hub.relembra.note(owner, {
          scope: "research/global",
          text: "Current database pool setting is 16 connections today",
          provenance: { ...owner.provenance, trust: "owner" },
        });
        await hub.relembra.note(owner, {
          scope: "research/global",
          text: "Legacy summary citing superseded pool setting.",
          provenance: { ...owner.provenance, trust: "owner" },
        });
        studioDb.db
          .prepare("UPDATE memories SET sources = ? WHERE text = ?")
          .run(
            JSON.stringify([{ memoryId: oldMem.id, revision: 1 }]),
            "Legacy summary citing superseded pool setting.",
          );

        await runner.submitAndWait(owner, {
          scope: "research/global",
          opId: "audit-doc-1",
          modality: "local_doc",
          docPath: "ops/runbook.md",
          title: "Runbook",
          text: `# Runbook\nActive note references ${oldMem.id}.\n\n## Changelog\nReplaced ${oldMem.id}.\n`,
          whySaved: "Verify active vs historical stale memory reference detection",
        });

        writeFileSync(
          join(repoDir, "GUIDE.md"),
          [
            "# Guide",
            `<!-- anchor: target.txt sha256:${sha256} -->`,
            `<!-- anchor: target.txt git-blob:${gitBlob} -->`,
            `<!-- anchor: target.txt sha256:${staleSha256} -->`,
            `<!-- anchor: target.txt sha256:${gitBlob} -->`,
            `<!-- anchor: sub/escape/secret.txt sha256:${staleSha256} -->`,
          ].join("\n"),
        );

        const report = runStudioAudit(studioDb, owner, {
          scopes: ["research/global"],
          scanDocsDir: repoDir,
        });
        expect(report.ok).toBe(false);
        expect(report.summary.activeStaleRefs).toBe(1);
        expect(report.summary.historicalStaleRefs).toBe(1);
        expect(report.summary.freshAnchors).toBe(2);
        expect(report.summary.confirmedStaleAnchors).toBe(1);
        expect(report.summary.unavailableAnchors).toBe(2);
        expect(
          report.anchors.some(
            (a) => a.anchorPath === "target.txt" && a.reason === "invalid_hash_format",
          ),
        ).toBe(true);
        expect(
          report.anchors.some(
            (a) => a.anchorPath === "sub/escape/secret.txt" && a.reason === "symlink_escape",
          ),
        ).toBe(true);
        expect(report.findings.some((f) => f.kind === "overlap_lead")).toBe(true);
        expect(report.findings.some((f) => f.kind === "one_time_note_lead")).toBe(true);
        expect(
          report.findings.some((f) => f.kind === "stale_summary" && f.targetId === oldMem.id),
        ).toBe(true);

        const mdPath = join(dir, "audit.md");
        writeAuditMarkdownFile(mdPath, formatStudioAuditMarkdown(report));
        expect(statSync(mdPath).mode & 0o777).toBe(0o600);

        const symlinkMd = join(dir, "audit-link.md");
        symlinkSync(mdPath, symlinkMd);
        expect(() => writeAuditMarkdownFile(symlinkMd, "nope")).toThrow();
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
