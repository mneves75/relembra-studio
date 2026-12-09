import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPdfArtifact } from "../src/connectors/pdf.js";
import { ExternalFetchBlockedError, IngestJobRunner } from "../src/connectors/runner.js";
import { buildFfmpegKeyframeArgs, parseWebVtt } from "../src/connectors/video.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { LicenseFirewallError } from "../src/security/policy.js";
import type { StudioPrincipal } from "../src/types.js";

function makePrincipal(
  id: string,
  scopes: string[],
  cleanRoomMode: StudioPrincipal["cleanRoomMode"] = "standard",
): StudioPrincipal {
  return {
    id,
    readable: scopes,
    writable: scopes,
    promotable: [],
    owned: scopes,
    pinnable: [],
    trustCeiling: "owner",
    cleanRoomMode,
    actorKind: "human",
    provenance: { agent: "claude", harness: "cli", model: "opus", host: "m5" },
  };
}

describe("Relembra Studio Step 3: Multi-modal Connectors & Async Runner", () => {
  test("web connector extracts structured markdown, unresolved links, redacts secrets, handles 304 and CAPTCHA input_required", async () => {
    let articleVersion = 1;
    const server = createServer((req, res) => {
      if (req.url === "/article") {
        const inm = req.headers["if-none-match"];
        if (articleVersion === 1 && inm === '"v1"') {
          res.writeHead(304, { ETag: '"v1"' });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          ETag: `"v${articleVersion}"`,
          "Last-Modified": "Mon, 01 Jan 2026 00:00:00 GMT",
        });
        res.end(`
          <!doctype html>
          <html>
            <head>
              <title>SQLite Architecture Deep Dive</title>
              <meta name="author" content="Ada Lovelace" />
              <meta property="article:published_time" content="2026-05-01T10:00:00Z" />
            </head>
            <body>
              <main>
                <h1>Page Cache Internals (v${articleVersion})</h1>
                <p>Leaked secret ghp_0123456789abcdefghijklmnopqrstuvwxyz0123 should be redacted.</p>
                <p>See <a href="https://github.com/org/sqlite-clone?utm_source=x">related repo</a> and <a href="javascript:alert(1)">bad</a>.</p>
              </main>
            </body>
          </html>
        `);
        return;
      }
      if (req.url === "/captcha") {
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<html><title>Just a moment...</title><body><div class='cf-turnstile'></div></body></html>",
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp port");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const dir = mkdtempSync(join(tmpdir(), "rst-web-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m", ["research/global", "client/acme"]);
        const runner = new IngestJobRunner({
          hub,
          defaultRuntime: {
            allowLoopbackForTests: true,
            allowedPortsForTests: [addr.port],
          },
        });

        // 1. External URL blocked on client/* before job execution
        await expect(
          runner.submitAndWait(owner, {
            scope: "client/acme",
            opId: "op-client-ext",
            url: `${baseUrl}/article`,
            whySaved: "Must be blocked in client isolated scope",
          }),
        ).rejects.toThrow(ExternalFetchBlockedError);

        // 2. Local note accepted on client/*
        const noteRes = await runner.submitAndWait(owner, {
          scope: "client/acme",
          opId: "op-client-note",
          modality: "agent_note",
          title: "Client Note",
          text: "# Decision\nKeep all client/acme files purely local.",
          whySaved: "Local decision log inside private client scope",
        });
        expect(noteRes.job.state).toBe("completed");
        expect(noteRes.artifact?.scope).toBe("client/acme");

        // 3. Fetch web article over pinned loopback test URL
        const webRes = await runner.submitAndWait(owner, {
          scope: "research/global",
          opId: "op-web-1",
          url: `${baseUrl}/article`,
          whySaved: "Capture SQLite page cache architecture notes",
        });
        expect(webRes.job.state).toBe("completed");
        expect(webRes.job.ssrfPolicyOk).toBe(true);
        expect(webRes.artifact?.title).toBe("SQLite Architecture Deep Dive");
        expect(webRes.artifact?.authorOrChannel).toBe("Ada Lovelace");

        // Secret should have been redacted before DB insert
        const searchSecret = await hub.search(owner, { query: "ghp_012345" });
        expect(searchSecret.hits.length).toBe(0);

        const searchOk = await hub.search(owner, { query: "Page Cache Internals" });
        expect(searchOk.abstained).toBe(false);
        expect(searchOk.hits.length).toBe(1);

        // Unresolved link captured without javascript: link
        const links = studioDb.db
          .prepare(
            "SELECT canonical_target_key FROM unresolved_link WHERE scope = 'research/global'",
          )
          .all() as { canonical_target_key: string }[];
        expect(links.map((l) => l.canonical_target_key)).toEqual(["gh:org/sqlite-clone"]);

        // 4. Conditional 304 Not Modified returns completed job with 304 stage
        const notMod = await runner.submitAndWait(owner, {
          scope: "research/global",
          opId: "op-web-304",
          url: `${baseUrl}/article`,
          whySaved: "Recheck ETag conditional refresh path",
          expectedEtag: '"v1"',
        });
        expect(notMod.job.state).toBe("completed");
        expect(notMod.job.stage).toBe("not_modified_304");

        // 5. Refresh detects upstream change -> marks artifact stale
        const freshSame = await runner.refreshArtifact(owner, webRes.artifact?.id ?? "");
        expect(freshSame.changed).toBe(false);
        articleVersion = 2;
        const staleNow = await runner.refreshArtifact(owner, webRes.artifact?.id ?? "");
        expect(staleNow.changed).toBe(true);
        expect(staleNow.freshnessStatus).toBe("stale");

        // 6. CAPTCHA / Turnstile enters input_required (never bypassed)
        const capRes = await runner.submitAndWait(owner, {
          scope: "research/global",
          opId: "op-web-captcha",
          url: `${baseUrl}/captcha`,
          whySaved: "Verify anti-bot challenge stops cleanly",
        });
        expect(capRes.job.state).toBe("input_required");
        expect(capRes.job.errorCode).toBe("human_capture_required");
      } finally {
        await studioDb.close();
      }
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("PDF page extraction, VTT + ffmpeg -fps_mode vfr args + video keyframe zoom", async () => {
    const pdfSample = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<<>>\nstream\nBT (Zero-copy WAL checkpoint design on page one) Tj ET\nendstream\n2 0 obj\nstream\nBT (Citation precision benchmark table on page two) Tj ET\nendstream\n%%EOF",
      "latin1",
    );
    const pdfOut = await extractPdfArtifact({
      rawBytes: pdfSample,
      titleOverride: "WAL Paper",
      sourceUrl: "https://arxiv.org/abs/2501.01234",
    });
    expect(pdfOut.kind).toBe("ok");
    if (pdfOut.kind !== "ok") throw new Error("expected ok");
    expect(pdfOut.data.canonicalKey).toBe("arxiv:2501.01234");
    const pdfSpans = pdfOut.data.items[0]?.spans ?? [];
    expect(pdfSpans.map((s) => s.sectionPath)).toEqual(["#p.1", "#p.2"]);

    // Verify ffmpeg flags use -fps_mode vfr (NEVER -vsync)
    const ffArgs = buildFfmpegKeyframeArgs("/tmp/in.mp4", "/tmp/slide-%04d.png");
    expect(ffArgs).toContain("-fps_mode");
    expect(ffArgs).toContain("vfr");
    expect(ffArgs).not.toContain("-vsync");

    // Verify VTT parser handles hours/ms and removes inline VTT tags
    const cues = parseWebVtt(
      `WEBVTT\n\n00:01:05.200 --> 00:01:10.500\n<00:01:05.500><c>Adaptive</c> chunking prevents boundary loss.\n`,
    );
    expect(cues.length).toBe(1);
    expect(cues[0]?.startMs).toBe(65_200);
    expect(cues[0]?.text).toBe("Adaptive chunking prevents boundary loss.");

    const dir = mkdtempSync(join(tmpdir(), "rst-vidtest-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m", ["research/global"]);
        const runner = new IngestJobRunner({ hub });

        const vidRes = await runner.submitAndWait(
          owner,
          {
            scope: "research/global",
            opId: "op-vid-fx",
            modality: "video",
            url: "https://youtu.be/dQw4w9WgXcQ?t=42",
            whySaved: "Archive architecture talk with slide OCR frames",
          },
          {
            videoFixture: {
              title: "Architecture Talk",
              durationMs: 120_000,
              vttText:
                "WEBVTT\n\n00:00:12.000 --> 00:00:18.000\nSpoken insight on bitemporal facts.\n",
              keyframes: [
                {
                  slideIndex: 1,
                  timestampMs: 65_000,
                  ocrText: "Diagram box: Vault AES-256-GCM envelope lifecycle",
                  imageBytes: Buffer.from("FAKE_PNG_SLIDE_1"),
                },
              ],
            },
          },
        );
        expect(vidRes.job.state).toBe("completed");
        expect(vidRes.artifact?.canonicalKey).toBe("yt:dQw4w9WgXcQ");

        const kfSearch = await hub.search(owner, { query: "AES-256-GCM envelope" });
        expect(kfSearch.abstained).toBe(false);
        expect(kfSearch.hits[0]?.citation).toBe("[vídeo · @01:05 · slide=1]");

        const zoom = hub.zoomArtifactOrSpan(owner, {
          spanId: kfSearch.hits[0]?.spanId,
          requestTicket: true,
        });
        expect(zoom.tickets.length).toBe(1);
        const ticket = zoom.tickets[0];
        if (!ticket) throw new Error("expected ticket");
        expect(hub.consumeAttachmentTicket(owner.id, ticket.ticketId)?.bytes.toString("utf8")).toBe(
          "FAKE_PNG_SLIDE_1",
        );
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GitHub quarantined sparse clone prioritizes src/ over bench/, skips hooks, enforces pre-clone SPDX, and invalidates dossier on upstream commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-git-"));
    try {
      const bareRepo = join(dir, "upstream", "acme", "engine.git");
      const workRepo = join(dir, "work-seed");
      mkdirSync(bareRepo, { recursive: true });
      mkdirSync(workRepo, { recursive: true });

      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const runGit = (cwd: string, args: string[]) =>
        execFileSync("git", args, { cwd, env: gitEnv }).toString("utf8");

      runGit(bareRepo, ["init", "--bare", "-b", "main"]);
      runGit(workRepo, ["init", "-b", "main"]);
      mkdirSync(join(workRepo, "src"), { recursive: true });
      mkdirSync(join(workRepo, "bench"), { recursive: true });
      writeFileSync(
        join(workRepo, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      writeFileSync(join(workRepo, "README.md"), "# Acme Engine\nFast local retrieval engine.\n");
      writeFileSync(
        join(workRepo, "src", "planner.ts"),
        "export async function buildQueryPlan(scope: string): Promise<string> { return scope; }\n",
      );
      writeFileSync(
        join(workRepo, "bench", "noise.ts"),
        "export function benchNoiseLoop() { return 42; }\n",
      );
      writeFileSync(join(workRepo, "package-lock.json"), '{"lockfileVersion":3}');

      runGit(workRepo, ["add", "."]);
      runGit(workRepo, ["commit", "-m", "init mit engine"]);
      runGit(workRepo, ["tag", "-a", "v1.0.0", "-m", "Initial MIT release v1.0.0"]);
      runGit(workRepo, ["remote", "add", "origin", bareRepo]);
      runGit(workRepo, ["push", "origin", "main", "--tags"]);

      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m", ["research/global"], "strict_mit");
        hub.setScopePolicy(owner, { scope: "research/global", cleanRoomMode: "strict_mit" });

        const runner = new IngestJobRunner({
          hub,
          defaultRuntime: { allowLocalRepoForTests: true },
        });

        // Pre-clone SPDX firewall blocks known AGPL repo BEFORE cloning!
        await expect(
          runner.submitAndWait(
            owner,
            {
              scope: "research/global",
              opId: "op-agpl-block",
              modality: "github_repo",
              url: bareRepo,
              whySaved: "Check SPDX pre-clone gate blocks AGPL",
            },
            { expectedLicenseSpdx: "AGPL-3.0-only" },
          ),
        ).rejects.toThrow(LicenseFirewallError);

        // Quarantined MIT sparse clone succeeds
        const ghRes = await runner.submitAndWait(owner, {
          scope: "research/global",
          opId: "op-mit-engine",
          modality: "github_repo",
          url: bareRepo,
          whySaved: "Index MIT Acme Engine repository architecture",
        });
        expect(ghRes.job.state).toBe("completed");
        expect(ghRes.artifact?.licenseSpdx).toBe("MIT");
        expect(ghRes.artifact?.cleanRoomTier).toBe("permissive");

        // Check src/ appeared before bench/ in AST map item
        const astItem = studioDb.db
          .prepare("SELECT text FROM item WHERE artifact_id = ? AND kind = 'github_ast_map'")
          .get(ghRes.artifact?.id ?? "") as { text: string } | undefined;
        expect(astItem?.text.indexOf("src/planner.ts")).toBeGreaterThanOrEqual(0);
        expect(astItem?.text.indexOf("src/planner.ts")).toBeLessThan(
          astItem?.text.indexOf("bench/noise.ts") ?? Number.MAX_SAFE_INTEGER,
        );

        // Real release item was indexed from annotated tag
        const relItem = studioDb.db
          .prepare("SELECT text FROM item WHERE artifact_id = ? AND kind = 'github_release'")
          .get(ghRes.artifact?.id ?? "") as { text: string } | undefined;
        expect(relItem?.text).toContain("v1.0.0");

        // Search and compile a dossier linked to a span from the repo
        const symHit = await hub.search(owner, { query: "buildQueryPlan" });
        expect(symHit.abstained).toBe(false);
        const span = symHit.hits[0];
        if (!span) throw new Error("expected symbol hit");
        const dossier = hub.compileDossier(owner, {
          scope: "research/global",
          slug: "acme-engine",
          title: "Acme Engine Dossier",
          topicKind: "technology",
          bodyMarkdown: `Uses \`buildQueryPlan\` (${span.citation}).`,
          claims: [
            {
              claimText: "Acme Engine exposes buildQueryPlan in src/planner.ts",
              status: "supported",
              sources: [{ itemId: span.itemId, spanId: span.spanId }],
            },
          ],
        });
        expect(dossier.status).toBe("fresh");

        // Push a new upstream commit -> runner.refreshArtifact marks artifact stale AND SQLite marks dossier stale!
        writeFileSync(
          join(workRepo, "src", "planner.ts"),
          'export async function buildQueryPlan(scope: string): Promise<string> { return "v2:" + scope; }\n',
        );
        runGit(workRepo, ["add", "."]);
        runGit(workRepo, ["commit", "-m", "v2 planner"]);
        runGit(workRepo, ["push", "origin", "main"]);

        const refreshOut = await runner.refreshArtifact(owner, ghRes.artifact?.id ?? "");
        expect(refreshOut.changed).toBe(true);
        expect(refreshOut.freshnessStatus).toBe("stale");
        expect(hub.getDossierById(owner, dossier.id)?.status).toBe("stale");
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
