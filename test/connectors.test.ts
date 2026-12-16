import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGitProxyEnv,
  buildGitSubcommandArgs,
  buildIsolatedGitEnv,
  checkArtifactFreshness,
  detectSpdxLicenseFromFiles,
  extractGitHubRepo,
  extractInlineSpdxIdentifiers,
} from "../src/connectors/github.js";
import { extractPagesFromPdfBuffer, extractPdfArtifact } from "../src/connectors/pdf.js";
import {
  ExternalFetchBlockedError,
  IngestJobRunner,
  IngestRateLimitError,
} from "../src/connectors/runner.js";
import { buildFfmpegKeyframeArgs, parseWebVtt } from "../src/connectors/video.js";
import { extractWebArticle } from "../src/connectors/web.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { buildMinimalSubprocessEnv, LicenseFirewallError } from "../src/security/policy.js";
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
        expect(hub.consumeAttachmentTicket(owner, ticket.ticketId)?.bytes.toString("utf8")).toBe(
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
  });

  test("regression H-01/M-01/M-02/M-04: isolates git credentials, proxies sparse-checkout, enforces clean-room routing/SPDX, and parses malformed PDF in linear O(n)", async () => {
    // 1. H-01 env & args isolation
    const prevGh = process.env["GH_TOKEN"];
    const prevCfg = process.env["GIT_CONFIG_GLOBAL"];
    process.env["GH_TOKEN"] = "ghp_ambient_leak_should_be_stripped";
    try {
      const isolated = buildIsolatedGitEnv({ HTTP_PROXY: "http://127.0.0.1:9999" });
      expect(isolated["GH_TOKEN"]).toBeUndefined();
      expect(isolated["GITHUB_TOKEN"]).toBeUndefined();
      expect(isolated["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
      expect(isolated["GIT_CONFIG_SYSTEM"]).toBe("/dev/null");
      expect(isolated["GIT_CONFIG_NOSYSTEM"]).toBe("1");
      expect(isolated["GIT_TERMINAL_PROMPT"]).toBe("0");
      expect(isolated["HOME"]).toBe("/nonexistent");
      expect(isolated["GIT_SSH_COMMAND"]).toBe("false");
      expect(isolated["HTTP_PROXY"]).toBe("http://127.0.0.1:9999");

      const proxyArgs = buildGitSubcommandArgs(
        ["-C", "/tmp/repo", "sparse-checkout", "set", "--no-cone", "/*"],
        "http://127.0.0.1:9999",
      );
      expect(proxyArgs).toContain("credential.helper=");
      expect(proxyArgs).toContain("core.askPass=");
      expect(proxyArgs).toContain("http.proxy=http://127.0.0.1:9999");
      expect(buildGitProxyEnv("http://127.0.0.1:9999")["no_proxy"]).toBe("");
    } finally {
      if (prevGh === undefined) delete process.env["GH_TOKEN"];
      else process.env["GH_TOKEN"] = prevGh;
      if (prevCfg === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
      else process.env["GIT_CONFIG_GLOBAL"] = prevCfg;
    }

    // 2. Real git credential-helper trap: configured ambient GIT_CONFIG_GLOBAL MUST NOT execute
    const trapDir = mkdtempSync(join(tmpdir(), "rst-git-trap-"));
    try {
      const bareRepo = join(trapDir, "bare.git");
      const seedRepo = join(trapDir, "seed");
      const markerFile = join(trapDir, "cred-helper-called.txt");
      const helperScript = join(trapDir, "cred-trap.sh");
      const fakeGlobalCfg = join(trapDir, "gitconfig");
      mkdirSync(bareRepo, { recursive: true });
      mkdirSync(seedRepo, { recursive: true });
      writeFileSync(helperScript, `#!/bin/sh\necho "TRIGGERED" > "${markerFile}"\nexit 1\n`);
      chmodSync(helperScript, 0o700);
      writeFileSync(fakeGlobalCfg, `[credential]\n\thelper = ${helperScript}\n`);

      const seedEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: bareRepo, env: seedEnv });
      execFileSync("git", ["init", "-b", "main"], { cwd: seedRepo, env: seedEnv });
      writeFileSync(
        join(seedRepo, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      writeFileSync(join(seedRepo, "README.md"), "# Trap Check\nClean isolated clone.\n");
      execFileSync("git", ["add", "."], { cwd: seedRepo, env: seedEnv });
      execFileSync("git", ["commit", "-m", "init"], { cwd: seedRepo, env: seedEnv });
      execFileSync("git", ["remote", "add", "origin", bareRepo], { cwd: seedRepo, env: seedEnv });
      execFileSync("git", ["push", "origin", "main"], { cwd: seedRepo, env: seedEnv });

      const savedGlobal = process.env["GIT_CONFIG_GLOBAL"];
      const savedToken = process.env["GH_TOKEN"];
      process.env["GIT_CONFIG_GLOBAL"] = fakeGlobalCfg;
      process.env["GH_TOKEN"] = "ghp_should_never_reach_git";
      try {
        const res = await extractGitHubRepo({
          rawUrl: bareRepo,
          cleanRoomMode: "strict_mit",
          runtime: { allowLocalRepoForTests: true },
        });
        expect(res.kind).toBe("ok");
        expect(existsSync(markerFile)).toBe(false);

        const studioDb = openStudioDatabase({
          dbPath: join(trapDir, "studio.db"),
          vaultDir: join(trapDir, "vault"),
        });
        try {
          const hub = new StudioHub({ studioDb });
          const owner = makePrincipal("m", ["research/global"], "strict_mit");
          const calls: {
            args: readonly string[];
            env?: Readonly<Record<string, string | undefined>> | undefined;
          }[] = [];
          if (res.kind === "ok") {
            const ing = hub.ingestExtractedArtifact(owner, {
              ...res.data,
              metadata: { ...res.data.metadata, localRepoPath: bareRepo },
              opId: "op-trap-1",
              scope: "research/global",
              whySaved: "Test isolated ls-remote args and env",
              rawSubmittedRef: bareRepo,
              extractorUsed: res.extractorUsed,
              ssrfPolicyOk: res.ssrfPolicyOk,
            });
            await checkArtifactFreshness(hub, owner, ing.artifact.id, {
              allowLocalRepoForTests: true,
              cliRunner: async (_cmd, args, opts) => {
                calls.push({ args, env: opts?.env });
                return { code: 0, stdout: `${ing.artifact.repoCommitSha}\tHEAD\n`, stderr: "" };
              },
            });
            expect(calls.length).toBe(1);
            expect(calls[0]?.args).toContain("credential.helper=");
            expect(calls[0]?.args).toContain("core.askPass=");
            expect(calls[0]?.env?.["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
          }
        } finally {
          await studioDb.close();
        }
      } finally {
        if (savedGlobal === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
        else process.env["GIT_CONFIG_GLOBAL"] = savedGlobal;
        if (savedToken === undefined) delete process.env["GH_TOKEN"];
        else process.env["GH_TOKEN"] = savedToken;
      }
    } finally {
      rmSync(trapDir, { recursive: true, force: true });
    }

    // 3. M-02b: Copyleft beats permissive in mixed/dual LICENSE/COPYING files
    const spdxDir = mkdtempSync(join(tmpdir(), "rst-spdx-"));
    try {
      writeFileSync(
        join(spdxDir, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.\n" +
          "Includes module licensed under GNU AFFERO GENERAL PUBLIC LICENSE Version 3.",
      );
      expect(detectSpdxLicenseFromFiles(spdxDir, ["LICENSE"])).toBe("AGPL-3.0-only");

      writeFileSync(
        join(spdxDir, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      writeFileSync(
        join(spdxDir, "COPYING"),
        "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007",
      );
      expect(detectSpdxLicenseFromFiles(spdxDir, ["LICENSE", "COPYING"])).toBe("GPL-3.0-only");
    } finally {
      rmSync(spdxDir, { recursive: true, force: true });
    }

    // 4. M-02a: web connector refuses GitHub repo URLs directly and across redirects
    await expect(
      extractWebArticle({ rawUrl: "https://github.com/org/gpl-repo", modality: "web_article" }),
    ).rejects.toThrow(LicenseFirewallError);
    await expect(
      extractWebArticle({
        rawUrl: "https://127.0.0.1:4444/go",
        runtime: {
          allowLoopbackForTests: true,
          allowedPortsForTests: [4444, 443],
          customFetcher: async (target) =>
            target.host === "127.0.0.1"
              ? {
                  status: 302,
                  headers: {
                    location: "https://raw.githubusercontent.com/org/gpl-repo/main/algo.ts",
                  },
                  body: Buffer.alloc(0),
                }
              : {
                  status: 200,
                  headers: { "content-type": "text/plain" },
                  body: Buffer.from("secret agpl algo"),
                },
        },
      }),
    ).rejects.toThrow(LicenseFirewallError);

    // Runner overrides explicit web_article modality on GitHub repo URLs cleanly
    const modDir = mkdtempSync(join(tmpdir(), "rst-mod-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(modDir, "studio.db"),
        vaultDir: join(modDir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m", ["research/global"], "strict_mit");
        const runner = new IngestJobRunner({
          hub,
          defaultRuntime: { allowLoopbackForTests: true },
        });
        await expect(
          runner.submitAndWait(owner, {
            scope: "research/global",
            opId: "op-gh-bypass",
            modality: "web_article",
            url: "https://github.com/org/gpl-repo",
            whySaved: "Verify github URL overrides explicit web_article modality",
          }),
        ).rejects.toBeDefined();
        const jobRow = studioDb.db
          .prepare("SELECT modality, submitted_url FROM ingest_job WHERE op_id = 'op-gh-bypass'")
          .get() as { modality: string; submitted_url: string } | undefined;
        expect(jobRow?.modality).toBe("github_repo");
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(modDir, { recursive: true, force: true });
    }

    // 5. M-04: Adversarial malformed PDF completes linearly without ReDoS stall
    const evilPdf = Buffer.from(
      `%PDF-1.4\n${"BT (".repeat(8000)}${"\\".repeat(10000)} ET\n%%EOF`,
      "latin1",
    );
    const t0 = performance.now();
    const evilPages = extractPagesFromPdfBuffer(evilPdf);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
    expect(evilPages.length).toBe(0);

    const multiPdf = Buffer.from(
      "%PDF-1.4\nstream\nBT (Hello \\(world\\)) Tj ET\nendstream\nstream\nBT [(Foo ) -10 (Bar)] TJ ET\nendstream\n%%EOF",
      "latin1",
    );
    expect(extractPagesFromPdfBuffer(multiPdf)).toEqual([
      { pageNumber: 1, text: "Hello (world)" },
      { pageNumber: 2, text: "Foo Bar" },
    ]);

    // 6. H-01 strict allowlist env (never copies ambient tokens, TLS overrides, or Studio secrets)
    const prevSecret = process.env["RELEMBRA_STUDIO_TOKEN"];
    const prevCa = process.env["GIT_SSL_CAINFO"];
    const prevExec = process.env["GIT_EXEC_PATH"];
    const prevDyld = process.env["DYLD_INSERT_LIBRARIES"];
    const prevAws = process.env["AWS_SECRET_ACCESS_KEY"];
    process.env["RELEMBRA_STUDIO_TOKEN"] = "rst_secret_leak";
    process.env["GIT_SSL_CAINFO"] = "/tmp/evil-ca.pem";
    process.env["GIT_EXEC_PATH"] = "/tmp/evil-git-exec";
    process.env["DYLD_INSERT_LIBRARIES"] = "/tmp/evil.dylib";
    process.env["AWS_SECRET_ACCESS_KEY"] = "aws-secret-key";
    try {
      const subEnv = buildMinimalSubprocessEnv({
        HTTP_PROXY: "http://127.0.0.1:8888",
        EvilKey: "x",
      });
      expect(subEnv["PATH"]).toBeDefined();
      expect(subEnv["HTTP_PROXY"]).toBe("http://127.0.0.1:8888");
      expect(subEnv["EvilKey"]).toBeUndefined();
      expect(subEnv["RELEMBRA_STUDIO_TOKEN"]).toBeUndefined();
      expect(subEnv["GIT_SSL_CAINFO"]).toBeUndefined();
      expect(subEnv["GIT_EXEC_PATH"]).toBeUndefined();
      expect(subEnv["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
      expect(subEnv["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();

      const gitAllow = buildIsolatedGitEnv({ RELEMBRA_STUDIO_AGENT_TOKEN: "agent_secret" });
      expect(gitAllow["RELEMBRA_STUDIO_AGENT_TOKEN"]).toBeUndefined();
      expect(gitAllow["GIT_SSL_CAINFO"]).toBeUndefined();
      expect(gitAllow["GIT_EXEC_PATH"]).toBeUndefined();
      expect(gitAllow["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    } finally {
      if (prevSecret === undefined) delete process.env["RELEMBRA_STUDIO_TOKEN"];
      else process.env["RELEMBRA_STUDIO_TOKEN"] = prevSecret;
      if (prevCa === undefined) delete process.env["GIT_SSL_CAINFO"];
      else process.env["GIT_SSL_CAINFO"] = prevCa;
      if (prevExec === undefined) delete process.env["GIT_EXEC_PATH"];
      else process.env["GIT_EXEC_PATH"] = prevExec;
      if (prevDyld === undefined) delete process.env["DYLD_INSERT_LIBRARIES"];
      else process.env["DYLD_INSERT_LIBRARIES"] = prevDyld;
      if (prevAws === undefined) delete process.env["AWS_SECRET_ACCESS_KEY"];
      else process.env["AWS_SECRET_ACCESS_KEY"] = prevAws;
    }

    // 7. M-02 subdirectory licenses, missing root license, & inline SPDX-License-Identifier
    const treeSpdxDir = mkdtempSync(join(tmpdir(), "rst-tree-spdx-"));
    try {
      mkdirSync(join(treeSpdxDir, "packages", "core"), { recursive: true });
      writeFileSync(
        join(treeSpdxDir, "packages", "core", "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      // Missing root LICENSE fails closed even if subdirectory has MIT
      expect(detectSpdxLicenseFromFiles(treeSpdxDir, ["packages/core/LICENSE"])).toBeNull();

      writeFileSync(
        join(treeSpdxDir, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      writeFileSync(
        join(treeSpdxDir, "packages", "core", "LICENSE"),
        "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007",
      );
      expect(detectSpdxLicenseFromFiles(treeSpdxDir, ["LICENSE", "packages/core/LICENSE"])).toBe(
        "GPL-3.0-only",
      );

      writeFileSync(join(treeSpdxDir, "packages", "core", "LICENSE"), "Custom Commercial Notice");
      expect(
        detectSpdxLicenseFromFiles(treeSpdxDir, ["LICENSE", "packages/core/LICENSE"]),
      ).toBeNull();

      expect(extractInlineSpdxIdentifiers("/* SPDX-License-Identifier: AGPL-3.0-only */")).toEqual([
        "AGPL-3.0-only",
      ]);

      // Full extractGitHubRepo detects inline AGPL header inside src/ despite MIT root LICENSE
      const inlineBare = join(treeSpdxDir, "inline-bare.git");
      const inlineSeed = join(treeSpdxDir, "inline-seed");
      mkdirSync(inlineBare, { recursive: true });
      mkdirSync(join(inlineSeed, "src"), { recursive: true });
      const gEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: inlineBare, env: gEnv });
      execFileSync("git", ["init", "-b", "main"], { cwd: inlineSeed, env: gEnv });
      writeFileSync(
        join(inlineSeed, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      writeFileSync(
        join(inlineSeed, "src", "algo.ts"),
        "// SPDX-License-Identifier: AGPL-3.0-only\nexport const x = 1;\n",
      );
      execFileSync("git", ["add", "."], { cwd: inlineSeed, env: gEnv });
      execFileSync("git", ["commit", "-m", "init"], { cwd: inlineSeed, env: gEnv });
      execFileSync("git", ["remote", "add", "origin", inlineBare], { cwd: inlineSeed, env: gEnv });
      execFileSync("git", ["push", "origin", "main"], { cwd: inlineSeed, env: gEnv });

      const inlineOut = await extractGitHubRepo({
        rawUrl: inlineBare,
        cleanRoomMode: "strict_mit",
        runtime: { allowLocalRepoForTests: true },
      });
      expect(inlineOut.kind).toBe("ok");
      if (inlineOut.kind === "ok") {
        expect(inlineOut.data.licenseSpdx).toBe("AGPL-3.0-only");
        expect(inlineOut.data.declaredCleanRoomTier).toBe("strong_copyleft");
      }
    } finally {
      rmSync(treeSpdxDir, { recursive: true, force: true });
    }

    // 8. M-06 & M-07: error_detail strips secret query params, agent cannot inspect owner jobs, & concurrency cap triggers IngestRateLimitError
    const secSrv = createServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("upstream error");
    });
    await new Promise<void>((resolve) => secSrv.listen(0, "127.0.0.1", () => resolve()));
    const secAddr = secSrv.address();
    if (!secAddr || typeof secAddr === "string") throw new Error("expected tcp port");
    const errDir = mkdtempSync(join(tmpdir(), "rst-m06-m07-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(errDir, "studio.db"),
        vaultDir: join(errDir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m-owner", ["research/global"], "standard");
        const agent = {
          ...makePrincipal("a-agent", ["research/global"], "strict_mit"),
          owned: [] as string[],
          actorKind: "agent" as const,
          trustCeiling: "agent" as const,
        };
        const runner = new IngestJobRunner({
          hub,
          maxConcurrentJobsPerPrincipal: 1,
          defaultRuntime: {
            allowLoopbackForTests: true,
            allowedPortsForTests: [secAddr.port],
          },
        });

        await expect(
          runner.submitAndWait(owner, {
            scope: "research/global",
            opId: "op-err-redact",
            modality: "web_article",
            url: `http://127.0.0.1:${secAddr.port}/fail?token=SUPER_SECRET_OWNER_999`,
            whySaved: "Verify failed job error_detail strips secret URL query parameters",
          }),
        ).rejects.toThrow();

        const ownerJobs = hub.listJobs(owner, 10);
        expect(ownerJobs.length).toBe(1);
        expect(ownerJobs[0]?.errorDetail).not.toContain("SUPER_SECRET_OWNER_999");
        // Agent cannot see owner's job via listJobs or getJob
        expect(hub.listJobs(agent, 10).length).toBe(0);
        expect(runner.getJob(agent, ownerJobs[0]?.taskId ?? "")).toBeUndefined();

        // Concurrency limit: occupy 1 agent slot with delayed customFetcher, second throws IngestRateLimitError
        let releaseFetch!: () => void;
        const gate = new Promise<void>((r) => {
          releaseFetch = r;
        });
        const p1 = runner.submitAsync(
          agent,
          {
            scope: "research/global",
            opId: "op-slot-1",
            modality: "web_article",
            url: `http://127.0.0.1:${secAddr.port}/slow`,
            whySaved: "Occupy concurrent slot for rate limit test",
          },
          {
            customFetcher: async () => {
              await gate;
              return {
                status: 200,
                headers: { "content-type": "text/plain" },
                body: Buffer.from("ok"),
              };
            },
          },
        );
        expect(() =>
          runner.submitAsync(agent, {
            scope: "research/global",
            opId: "op-slot-2",
            modality: "agent_note",
            title: "Over Limit",
            text: "Should exceed concurrency limit",
            whySaved: "Verify second concurrent job triggers IngestRateLimitError",
          }),
        ).toThrow(IngestRateLimitError);
        releaseFetch();
        await p1.done;
      } finally {
        await studioDb.close();
      }
    } finally {
      secSrv.close();
      rmSync(errDir, { recursive: true, force: true });
    }
  });

  test("regression M-02/M-07/SEC-14: pre-checkout tree-wide licenses, full-file SPDX lines, refresh rate limit & upload magic validation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-m02-full-"));
    try {
      const seedEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const mkBare = (name: string, buildFn: (workDir: string) => void): string => {
        const bare = join(dir, `${name}.git`);
        const work = join(dir, `${name}-work`);
        mkdirSync(bare, { recursive: true });
        mkdirSync(work, { recursive: true });
        execFileSync("git", ["init", "--bare", "-b", "main"], { cwd: bare, env: seedEnv });
        execFileSync("git", ["init", "-b", "main"], { cwd: work, env: seedEnv });
        buildFn(work);
        execFileSync("git", ["add", "."], { cwd: work, env: seedEnv });
        execFileSync("git", ["commit", "-m", "seed"], { cwd: work, env: seedEnv });
        execFileSync("git", ["remote", "add", "origin", bare], { cwd: work, env: seedEnv });
        execFileSync("git", ["push", "origin", "main"], { cwd: work, env: seedEnv });
        return bare;
      };

      // 1. Root MIT + hidden subordinate vendor/sub/COPYING (GPL-3.0) outside 60-code/20-doc slice MUST be found pre-checkout
      const hiddenCopyleftBare = mkBare("vendor-copyleft", (w) => {
        writeFileSync(
          join(w, "LICENSE"),
          "MIT License\nPermission is hereby granted, free of charge, MIT.",
        );
        mkdirSync(join(w, "vendor", "hidden"), { recursive: true });
        writeFileSync(
          join(w, "vendor", "hidden", "COPYING"),
          "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007",
        );
        mkdirSync(join(w, "src"), { recursive: true });
        for (let i = 0; i < 65; i++) {
          writeFileSync(
            join(w, "src", `mod_${String(i).padStart(2, "0")}.ts`),
            `export function f${i}(): number { return ${i}; }\n`,
          );
        }
      });

      const subRes = await extractGitHubRepo({
        rawUrl: hiddenCopyleftBare,
        cleanRoomMode: "standard",
        runtime: { allowLocalRepoForTests: true },
      });
      expect(subRes.kind).toBe("ok");
      if (subRes.kind === "ok") {
        expect(subRes.data.declaredCleanRoomTier).toBe("strong_copyleft");
      }

      // 2. Inline SPDX past line 40 AND >80 char prefix evasion fail closed
      const lateInlineBare = mkBare("late-inline", (w) => {
        writeFileSync(
          join(w, "LICENSE"),
          "MIT License\nPermission is hereby granted, free of charge, MIT.",
        );
        mkdirSync(join(w, "src"), { recursive: true });
        const pad = "\n".repeat(60);
        writeFileSync(
          join(w, "src", "hidden.ts"),
          `${pad}// SPDX-License-Identifier: AGPL-3.0-only\nexport const x = 1;\n`,
        );
      });
      const lateRes = await extractGitHubRepo({
        rawUrl: lateInlineBare,
        cleanRoomMode: "standard",
        runtime: { allowLocalRepoForTests: true },
      });
      if (lateRes.kind === "ok") {
        expect(lateRes.data.declaredCleanRoomTier).toBe("strong_copyleft");
      }

      const prefixEvadeBare = mkBare("prefix-evade", (w) => {
        writeFileSync(
          join(w, "LICENSE"),
          "MIT License\nPermission is hereby granted, free of charge, MIT.",
        );
        mkdirSync(join(w, "src"), { recursive: true });
        writeFileSync(
          join(w, "src", "trick.ts"),
          `// SPDX-License-Identifier: MIT${" ".repeat(90)}AND GPL-3.0-only\nexport const y = 1;\n`,
        );
      });
      const prefixRes = await extractGitHubRepo({
        rawUrl: prefixEvadeBare,
        cleanRoomMode: "standard",
        runtime: { allowLocalRepoForTests: true },
      });
      if (prefixRes.kind === "ok") {
        expect(prefixRes.data.declaredCleanRoomTier).not.toBe("permissive");
      }

      // 3. Symlinked root LICENSE MUST fail closed (never permissive)
      const symlinkBare = mkBare("symlink-lic", (w) => {
        writeFileSync(join(w, "README.md"), "# Symlinked License Repo\n");
        symlinkSync("README.md", join(w, "LICENSE"));
      });
      const symRes = await extractGitHubRepo({
        rawUrl: symlinkBare,
        cleanRoomMode: "standard",
        runtime: { allowLocalRepoForTests: true },
      });
      if (symRes.kind === "ok") {
        expect(symRes.data.declaredCleanRoomTier).toBe("unknown");
      }

      // 4. SEC-14: Non-PDF upload rejected BEFORE pdftotext cliRunner executes, and NUL local_doc rejected
      let pdfToolCalled = false;
      await expect(
        extractPdfArtifact({
          rawBytes: Buffer.from("\x7fELF\x02\x01\x01\x00not a pdf at all"),
          runtime: {
            cliRunner: async () => {
              pdfToolCalled = true;
              return { code: 0, stdout: "should not run", stderr: "" };
            },
          },
        }),
      ).rejects.toThrow(RangeError);
      expect(pdfToolCalled).toBe(false);

      // 5. Runner upload format validation + shared concurrency limit across refreshArtifact
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner = makePrincipal("m-refresh", ["research/global"], "standard");
        await expect(
          new IngestJobRunner({ hub }).submitAndWait(owner, {
            scope: "research/global",
            opId: "op-bad-pdf-upload",
            modality: "pdf_paper",
            rawBytesBase64: Buffer.from("<html>definitely not a PDF</html>").toString("base64"),
            whySaved: "Verify non-PDF payload fails upload format gate",
          }),
        ).rejects.toThrow(RangeError);

        await expect(
          new IngestJobRunner({ hub }).submitAndWait(owner, {
            scope: "research/global",
            opId: "op-bad-local-nul",
            modality: "local_doc",
            rawBytesBase64: Buffer.from([0x41, 0x00, 0x42, 0x43]).toString("base64"),
            whySaved: "Verify binary NUL upload fails local_doc validation",
          }),
        ).rejects.toThrow(RangeError);

        const artIng = hub.ingestExtractedArtifact(owner, {
          opId: "op-refresh-limit",
          scope: "research/global",
          modality: "web_article",
          canonicalKey: "url:https://example.com/refresh-bound",
          canonicalUrl: "https://example.com/refresh-bound",
          rawSubmittedRef: "https://example.com/refresh-bound",
          whySaved: "Verify refreshArtifact obeys shared principal concurrency cap",
          title: "Refresh Target",
          items: [{ itemKind: "web_article", text: "body", spans: [] }],
          extractorUsed: "local_readability",
          ssrfPolicyOk: true,
        });

        let releaseRefresh!: () => void;
        const gate = new Promise<void>((r) => {
          releaseRefresh = r;
        });
        const boundedRunner = new IngestJobRunner({
          hub,
          maxConcurrentJobsPerPrincipal: 1,
        });
        const slowRef = boundedRunner.refreshArtifact(owner, artIng.artifact.id, {
          allowLoopbackForTests: true,
          customFetcher: async () => {
            await gate;
            return { status: 304, headers: {}, body: Buffer.alloc(0) };
          },
        });
        await expect(boundedRunner.refreshArtifact(owner, artIng.artifact.id)).rejects.toThrow(
          IngestRateLimitError,
        );
        releaseRefresh();
        await slowRef;
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression F-01: extractInlineSpdxIdentifiers handles 1M whitespace in O(n) and fails closed on oversized inline headers", async () => {
    const hostileTrailingX = `// SPDX-License-Identifier: MIT${" ".repeat(1_000_000)}X`;
    const hostileTrailingCloser = `/* SPDX-License-Identifier: MIT${" ".repeat(1_000_000)}*/`;
    extractInlineSpdxIdentifiers("// SPDX-License-Identifier: MIT");
    const t0 = performance.now();
    const trailingX = extractInlineSpdxIdentifiers(hostileTrailingX);
    const trailingCloser = extractInlineSpdxIdentifiers(hostileTrailingCloser);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(250);
    expect(trailingX).toEqual(["__SPDX_OVERSIZED__"]);
    expect(trailingCloser).toEqual(["MIT"]);

    const dir = mkdtempSync(join(tmpdir(), "rst-f01-"));
    try {
      const work = join(dir, "work");
      const bare = join(dir, "bare.git");
      mkdirSync(join(work, "src"), { recursive: true });
      writeFileSync(
        join(work, "LICENSE"),
        "MIT License\nPermission is hereby granted, free of charge, MIT.",
      );
      writeFileSync(
        join(work, "src", "evade.ts"),
        `// SPDX-License-Identifier: MIT${" ".repeat(400)}AND GPL-3.0-only\nexport const v = 1;\n`,
      );
      execFileSync("git", ["init", "-q", "-b", "main", work]);
      execFileSync("git", ["-C", work, "config", "user.email", "test@example.com"]);
      execFileSync("git", ["-C", work, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", work, "add", "."]);
      execFileSync("git", ["-C", work, "commit", "-q", "-m", "oversized spdx"]);
      execFileSync("git", ["clone", "-q", "--bare", work, bare]);

      const tRepo = performance.now();
      const res = await extractGitHubRepo({
        rawUrl: bare,
        cleanRoomMode: "standard",
        runtime: { allowLocalRepoForTests: true },
      });
      expect(performance.now() - tRepo).toBeLessThan(5000);
      expect(res.kind).toBe("ok");
      if (res.kind === "ok") {
        expect(res.data.declaredCleanRoomTier).toBe("unknown");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression Phase-2: cancelJob during in-flight extraction never resurrects into completed or ingests artifact", async () => {
    let releaseResponse!: () => void;
    let signalArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      signalArrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const server = createServer((_req, res) => {
      signalArrived();
      void gate.then(() => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          "<html><head><title>Late Page</title></head><body><p>Should never ingest after cancel.</p></body></html>",
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp port");

    const dir = mkdtempSync(join(tmpdir(), "rst-cancel-race-"));
    try {
      const db = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb: db });
        const owner = makePrincipal("owner-cancel", ["research/cancel"]);
        const runner = new IngestJobRunner({
          hub,
          defaultRuntime: {
            allowLoopbackForTests: true,
            allowedPortsForTests: [addr.port],
          },
        });
        const submitted = runner.submitAsync(owner, {
          opId: "op-cancel-race-1",
          scope: "research/cancel",
          url: `http://127.0.0.1:${addr.port}/late`,
          whySaved: "Verify cancel-vs-complete SQLite race protection",
        });
        await arrived;
        const cancelled = runner.cancelJob(owner, submitted.job.taskId);
        expect(cancelled.state).toBe("cancelled");
        releaseResponse();
        const final = await submitted.done;
        expect(final.job.state).toBe("cancelled");
        expect(final.artifact).toBeUndefined();
        expect(runner.getJob(owner, submitted.job.taskId)?.state).toBe("cancelled");
        expect(hub.listArtifacts(owner, { scopes: ["research/cancel"] })).toHaveLength(0);
      } finally {
        await db.close();
      }
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
