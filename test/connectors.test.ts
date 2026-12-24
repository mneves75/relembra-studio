import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { dirname, join } from "node:path";
import {
  buildGitProxyEnv,
  buildGitSubcommandArgs,
  buildIsolatedGitEnv,
  detectSpdxLicenseFromFiles,
  extractGitHubRepo,
  extractInlineSpdxIdentifiers,
} from "../src/connectors/github.js";
import { extractPdfArtifact } from "../src/connectors/pdf.js";
import { IngestJobRunner, IngestRateLimitError } from "../src/connectors/runner.js";
import type { CliRunner } from "../src/connectors/types.js";
import { parseWebVtt } from "../src/connectors/video.js";
import { extractWebArticle } from "../src/connectors/web.js";
import {
  buildMinimalSubprocessEnv,
  ExternalFetchBlockedError,
  LicenseFirewallError,
} from "../src/security/policy.js";
import { AGENT, principal, withDir, withLibrary } from "./support.js";

const SCOPE = "research/global";
const STRICT = { cleanRoomMode: "strict_mit" } as const;
const MIT = "MIT License\nPermission is hereby granted, free of charge, MIT.";
const GPL = "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007";
const AGPL = "GNU AFFERO GENERAL PUBLIC LICENSE Version 3.";
const REPO = "https://github.com/acme/engine";
const TOKEN = "ghp_0123456789abcdefghijklmnopqrstuvwxyz0123";
const html = { "content-type": "text/html; charset=utf-8" };

type Answer = { status: number; headers: Record<string, string>; body: Buffer };
/** Answers every address without touching the network. */
const web = (answer: (host: string, path: string) => Answer | Promise<Answer>) => ({
  resolver: () => ["93.184.216.34"],
  customFetcher: async (target: { readonly host: string; readonly pathAndQuery: string }) =>
    answer(target.host, target.pathAndQuery),
});

async function withServer<T>(listener: RequestListener, use: (port: number) => Promise<T>) {
  const server = createServer(listener);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected a TCP port");
    return await use(address.port);
  } finally {
    server.close();
  }
}

/** Sets variables for `use` only. */
async function withEnv(values: Readonly<Record<string, string>>, use: () => Promise<void> | void) {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    await use();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: ["ignore", "pipe", "ignore"],
  });

function writeFiles(dir: string, files: Readonly<Record<string, string>>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function seedRepo(dir: string, files: Readonly<Record<string, string>>): string {
  writeFiles(dir, files);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "seed");
  return dir;
}

/** Runs real git, with the repository in `dir` standing in for `REPO`. */
const gitFrom =
  (dir: string): CliRunner =>
  async (cmd, args, options) => {
    try {
      const local = args.map((arg) => (arg === `${REPO}.git` ? `file://${dir}` : arg));
      const env = { ...options?.env };
      const stdout = execFileSync(cmd, local, { encoding: "utf8", env, stdio: "pipe" });
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      return { code: 1, stdout: "", stderr: String(err) };
    }
  };

/** The licence tier Studio gives to a repository with these files. */
const tierOf = (files: Readonly<Record<string, string>>, prepare?: (dir: string) => void) =>
  withDir(async (dir) => {
    prepare?.(dir);
    seedRepo(dir, files);
    const found = await extractGitHubRepo({ rawUrl: REPO, runtime: { cliRunner: gitFrom(dir) } });
    if (found.kind !== "ok") throw new Error("expected a capture");
    return found.data.declaredCleanRoomTier;
  });

describe("web pages", () => {
  test("a page becomes Markdown without its secrets, 304 stores nothing and a CAPTCHA asks for help", () => {
    let version = 1;
    return withServer(
      (req, res) => {
        if (req.url === "/captcha") {
          res.writeHead(403, html);
          res.end("<title>Just a moment...</title><body><div class='cf-turnstile'></div></body>");
          return;
        }
        if (version === 1 && req.headers["if-none-match"] === '"v1"') {
          res.writeHead(304, { ETag: '"v1"' });
          res.end();
          return;
        }
        res.writeHead(200, { ...html, ETag: `"v${version}"` });
        res.end(`<!doctype html><head>
          <title>SQLite Architecture Deep Dive</title>
          <meta name="author" content="Ada Lovelace" />
          <meta property="article:published_time" content="2026-05-01T10:00:00Z" />
          </head><body><main><h1>Page Cache Internals (v${version})</h1>
          <p>Leaked secret ghp_0123456789abcdefghijklmnopqrstuvwxyz0123 should be redacted.</p>
          <p>See <a href="https://github.com/org/sqlite-clone?utm_source=x">related repo</a>
          and <a href="javascript:alert(1)">bad</a>.</p></main></body>`);
      },
      (port) =>
        withLibrary(async ({ hub }) => {
          const owner = principal("m", [SCOPE, "client/acme"]);
          const url = `http://127.0.0.1:${port}/article`;
          const runner = new IngestJobRunner({
            hub,
            defaultRuntime: { allowLoopback: true, allowedPorts: [port] },
          });
          const capture = (opId: string, over: object) =>
            runner.submitAndWait(owner, {
              scope: SCOPE,
              opId,
              url,
              whySaved: "Capture SQLite page cache architecture notes",
              ...over,
            });

          await expect(capture("client-url", { scope: "client/acme" })).rejects.toThrow(
            ExternalFetchBlockedError,
          );
          const note = await capture("client-note", {
            scope: "client/acme",
            url: undefined,
            modality: "agent_note",
            title: "Client Note",
            text: "# Decision\nKeep all client/acme files purely local.",
          });
          expect(note.artifact?.scope).toBe("client/acme");

          const { artifact, job } = await capture("page", {});
          expect(job.state).toBe("completed");
          expect(artifact?.title).toBe("SQLite Architecture Deep Dive");
          expect(artifact?.authorOrChannel).toBe("Ada Lovelace");
          expect((await hub.search(owner, { query: "ghp_012345" })).hits).toEqual([]);
          const [hit] = (await hub.search(owner, { query: "related repo" })).hits;
          expect(hit?.text).toContain("[related repo](https://github.com/org/sqlite-clone)");
          expect(hit?.text).not.toContain("javascript:");

          const unchanged = await capture("page-304", { expectedEtag: '"v1"' });
          expect(unchanged.job).toMatchObject({ state: "completed", stage: "not_modified_304" });

          const id = artifact?.id ?? "";
          expect(await runner.refreshArtifact(owner, id)).toMatchObject({ changed: false });
          version = 2;
          expect(await runner.refreshArtifact(owner, id)).toMatchObject({
            changed: true,
            freshnessStatus: "stale",
          });

          const blocked = await capture("captcha", { url: `http://127.0.0.1:${port}/captcha` });
          expect(blocked.job).toMatchObject({
            state: "input_required",
            errorCode: "human_capture_required",
          });
        }),
    );
  });

  test("revalidating compares what a page says, not its bytes, and an error is not a change", () =>
    withLibrary(async ({ hub }) => {
      const owner = principal("m", [SCOPE]);
      const runner = new IngestJobRunner({ hub });
      let visits = 0;
      let status = 200;
      let sentence = "Ação e reação";
      const runtime = web(() => {
        visits += 1;
        const page = `<script nonce="${visits}"></script><main>${sentence} ghp_0123456789abcdefghijklmnopqrstuvwxyz0123</main>`;
        return {
          status,
          headers: { "content-type": "text/html; charset=iso-8859-1" },
          body: Buffer.from(page, "latin1"),
        };
      });
      const { artifact } = await runner.submitAndWait(
        owner,
        {
          scope: SCOPE,
          opId: "latin1",
          url: "https://example.com/artigo",
          whySaved: "Page in an older encoding with a changing nonce",
        },
        runtime,
      );
      expect((await hub.search(owner, { query: "reação" })).hits).toHaveLength(1);
      const look = () => runner.refreshArtifact(owner, artifact?.id ?? "", runtime);
      expect(await look()).toMatchObject({ freshnessStatus: "fresh", changed: false });
      status = 500;
      expect(await look()).toMatchObject({ freshnessStatus: "unreachable", changed: false });
      status = 200;
      sentence = "Outra frase";
      expect(await look()).toMatchObject({ freshnessStatus: "stale", changed: true });
    }));

  test("the saved original hides the same secrets as the text, whatever the encoding", () =>
    withLibrary(async ({ hub }) => {
      const owner = principal("m", [SCOPE]);
      const capture = (opId: string, body: Buffer) =>
        new IngestJobRunner({ hub }).submitAndWait(
          owner,
          {
            scope: SCOPE,
            opId,
            url: `https://example.com/${opId}`,
            whySaved: "Page whose bytes do not show the secret",
          },
          web(() => ({ status: 200, headers: { "content-type": "text/html" }, body })),
        );
      const page = `<meta charset="utf-16"><main>Ação ${TOKEN}</main>`;
      const { artifact } = await capture("utf16", Buffer.from(`\ufeff${page}`, "utf16le"));
      const saved = hub.readOriginal(owner, artifact?.id ?? "").bytes.toString("utf8");
      expect(saved).toContain("Ação [REDACTED:github_token]");
      await expect(capture("picture", Buffer.from("\x89PNG\0\x01", "latin1"))).rejects.toThrow(
        "readable text",
      );
    }));

  test("GitHub pages go through the licence check, also behind a redirect or a wrong modality", () =>
    withLibrary(async ({ hub, studioDb }) => {
      await expect(extractWebArticle({ rawUrl: REPO })).rejects.toThrow(LicenseFirewallError);
      const redirecting = web((host) =>
        host === "example.com"
          ? {
              status: 302,
              headers: { location: "https://raw.githubusercontent.com/org/gpl/main/algo.ts" },
              body: Buffer.alloc(0),
            }
          : { status: 200, headers: {}, body: Buffer.from("copyleft code") },
      );
      await expect(
        extractWebArticle({ rawUrl: "https://example.com/go", runtime: redirecting }),
      ).rejects.toThrow(LicenseFirewallError);
      await expect(
        extractPdfArtifact({ sourceUrl: "https://example.com/go.pdf", runtime: redirecting }),
      ).rejects.toThrow(LicenseFirewallError);

      const cliRunner: CliRunner = async () => ({ code: 1, stdout: "", stderr: "offline" });
      await expect(
        new IngestJobRunner({ hub, defaultRuntime: { cliRunner } }).submitAndWait(
          principal("m", [SCOPE], STRICT),
          {
            scope: SCOPE,
            opId: "wrong-modality",
            modality: "web_article",
            url: REPO,
            whySaved: "A repository submitted as a web page",
          },
        ),
      ).rejects.toThrow("git sparse clone failed");
      expect(studioDb.db.prepare("SELECT modality FROM ingest_job").get()).toMatchObject({
        modality: "github_repo",
      });
    }));
});

describe("PDFs and videos", () => {
  const pdf = Buffer.from("%PDF-1.7\nany bytes");

  test("a paper is downloaded, read by pdftotext and cited by the page of the document", async () => {
    const asked: string[] = [];
    const paper = await extractPdfArtifact({
      sourceUrl: "https://arxiv.org/abs/2501.01234v2",
      runtime: {
        ...web((host, path) => {
          asked.push(host + path);
          return { status: 200, headers: {}, body: pdf };
        }),
        cliRunner: async (cmd, args) => {
          expect(cmd).toBe("pdftotext");
          expect(readFileSync(args.at(-2) ?? "")).toEqual(pdf);
          return { code: 0, stdout: "Checkpoint design\f\fPrecision table\f", stderr: "" };
        },
      },
    });
    if (paper.kind !== "ok") throw new Error("expected a capture");
    expect(asked).toEqual(["arxiv.org/pdf/2501.01234"]);
    expect(paper.data.canonicalKey).toBe("arxiv:2501.01234");
    expect(paper.data.items[0].passages?.map((passage) => passage.sectionPath)).toEqual([
      "#p.1",
      "#p.3",
    ]);
  });

  test("a PDF without readable text asks for it, and is saved once the text is given", async () => {
    let runs = 0;
    const runtime = {
      cliRunner: async () => {
        runs += 1;
        return { code: 0, stdout: "\f\f", stderr: "" };
      },
      ...web(() => ({ status: 200, headers: html, body: Buffer.from("<html>") })),
    };
    expect(await extractPdfArtifact({ rawBytes: pdf, runtime })).toMatchObject({
      kind: "input_required",
      reason: "text_required",
    });
    expect(
      await extractPdfArtifact({ sourceUrl: "https://example.com/paper.pdf", runtime }),
    ).toMatchObject({ kind: "input_required", reason: "text_required" });
    expect(runs).toBe(1);
    const read = await extractPdfArtifact({ rawBytes: pdf, text: "One\fTwo", runtime });
    expect(read).toMatchObject({ kind: "ok", extractorUsed: "manual_upload" });
    expect(runs).toBe(2);

    const executable = Buffer.from("\x7fELF\x02\x01\x01\x00not a pdf at all");
    await expect(extractPdfArtifact({ rawBytes: executable, runtime })).rejects.toThrow(RangeError);
    expect(runs).toBe(2);
  });

  test("a PDF is kept as a file only when it was read and showed no secret", () =>
    withLibrary(async ({ dir, hub }) => {
      const owner = principal("m", [SCOPE]);
      const save = async (opId: string, text: string, stdout: string, code = 0) => {
        const filePath = join(dir, `${opId}.pdf`);
        writeFileSync(filePath, `%PDF-1.7\n${opId}`);
        const { artifact } = await new IngestJobRunner({ hub }).submitAndWait(
          owner,
          { scope: SCOPE, opId, filePath, text, whySaved: "Keep the paper beside its text" },
          { allowedImportDirs: [dir], cliRunner: async () => ({ code, stdout, stderr: "" }) },
        );
        return hub.zoomArtifactOrSpan(owner, { artifactId: artifact?.id }).originalName;
      };
      const [clean, leaky] = ["Checkpoint design", `Deploy with ${TOKEN}`];
      expect(await save("scan", clean, "\f")).toBe("original.pdf");
      expect(await save("said", leaky, "\f")).toBeNull();
      // The caller left out what the file shows.
      expect(await save("unsaid", clean, leaky)).toBeNull();
      expect(await save("unread", clean, "", 1)).toBeNull();
      expect(readdirSync(join(dir, "vault", "envelopes"))).toHaveLength(1);
    }));

  test("captions keep their times, and the original stays available", () =>
    withLibrary(async ({ hub }) => {
      const [cue] = parseWebVtt(
        "WEBVTT\n\n00:01:05.200 --> 00:01:10.500\n<00:01:05.500><c>Adaptive</c> chunking prevents boundary loss.\n",
      );
      expect(cue).toMatchObject({
        startMs: 65_200,
        text: "Adaptive chunking prevents boundary loss.",
      });

      const owner = principal("m", [SCOPE]);
      // Stands in for yt-dlp, which leaves the captions in the directory it runs in.
      const cliRunner: CliRunner = async (_cmd, _args, options) => {
        writeFileSync(
          join(options?.cwd ?? "", "video.en.vtt"),
          "WEBVTT\n\n00:00:12.000 --> 00:00:18.000\nSpoken insight on bitemporal facts.\n",
        );
        return { code: 0, stdout: "", stderr: "" };
      };
      const { artifact } = await new IngestJobRunner({ hub }).submitAndWait(
        owner,
        {
          scope: SCOPE,
          opId: "video",
          modality: "video",
          url: "https://youtu.be/dQw4w9WgXcQ?t=42",
          whySaved: "Archive the spoken part of an architecture talk",
        },
        { cliRunner },
      );
      expect(artifact?.canonicalKey).toBe("yt:dQw4w9WgXcQ");
      const spoken = await hub.search(owner, { query: "bitemporal facts" });
      expect(spoken.hits[0]?.citation).toBe("[vídeo · @00:12]");
      const original = hub.readOriginal(owner, artifact?.id ?? "");
      expect(original.name).toBe("original.vtt");
      expect(original.bytes.toString("utf8")).toContain("Spoken insight on bitemporal facts.");
    }));
});

describe("GitHub repositories", () => {
  test("a repository gives documents, symbols and releases, and a new commit makes its dossiers stale", () =>
    withLibrary(async ({ dir, hub, studioDb }) => {
      const work = seedRepo(join(dir, "engine"), {
        LICENSE: MIT,
        "README.md": "# Acme Engine\nFast local retrieval engine.\n",
        "src/planner.ts":
          "export async function buildQueryPlan(scope: string): Promise<string> { return scope; }\n",
        "bench/noise.ts": "export function benchNoiseLoop() { return 42; }\n",
        "package-lock.json": '{"lockfileVersion":3}',
      });
      git(work, "tag", "-a", "v1.0.0", "-m", "Initial MIT release v1.0.0");

      const owner = principal("m", [SCOPE], STRICT);
      hub.setScopePolicy(owner, { scope: SCOPE, cleanRoomMode: "strict_mit" });
      const runner = new IngestJobRunner({ hub, defaultRuntime: { cliRunner: gitFrom(work) } });
      const { artifact } = await runner.submitAndWait(owner, {
        scope: SCOPE,
        opId: "engine",
        url: REPO,
        whySaved: "Index MIT Acme Engine repository architecture",
      });
      expect(artifact).toMatchObject({ licenseSpdx: "MIT", cleanRoomTier: "permissive" });

      const id = artifact?.id ?? "";
      const textOf = (kind: string) =>
        (
          studioDb.db
            .prepare("SELECT text FROM item WHERE artifact_id = ? AND kind = ?")
            .get(id, kind) as { text: string }
        ).text;
      expect(textOf("github_ast_map")).toMatch(/src\/planner\.ts[\s\S]*bench\/noise\.ts/);
      expect(textOf("github_release")).toContain("v1.0.0");

      const [span] = (await hub.search(owner, { query: "buildQueryPlan" })).hits;
      if (!span) throw new Error("expected symbol hit");
      const dossier = hub.compileDossier(owner, {
        scope: SCOPE,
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
      expect(await runner.refreshArtifact(owner, id)).toMatchObject({ changed: false });

      writeFiles(work, { "src/planner.ts": "export const buildQueryPlan = null;\n" });
      git(work, "commit", "-q", "-am", "v2 planner");
      expect(await runner.refreshArtifact(owner, id)).toMatchObject({
        changed: true,
        freshnessStatus: "stale",
      });
      expect(hub.getDossierById(owner, dossier.id)?.status).toBe("stale");
    }));

  test("the strictest licence in the tree decides, and unclear evidence is never permissive", async () => {
    const source = "export const x = 1;\n";
    expect(await tierOf({ LICENSE: MIT, "src/a.ts": source })).toBe("permissive");
    // A copyleft notice outside the files that are indexed.
    const many = Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => [`src/mod_${String(i).padStart(2, "0")}.ts`, source]),
    );
    expect(await tierOf({ LICENSE: MIT, "vendor/hidden/COPYING": GPL, ...many })).toBe(
      "strong_copyleft",
    );
    const inline = (header: string) =>
      tierOf({ LICENSE: MIT, "src/a.ts": `${"\n".repeat(60)}// ${header}\n${source}` });
    expect(await inline("SPDX-License-Identifier: AGPL-3.0-only")).toBe("strong_copyleft");
    const spaced = (gap: number) =>
      inline(`SPDX-License-Identifier: MIT${" ".repeat(gap)}AND GPL-3.0-only`);
    expect(await spaced(90)).not.toBe("permissive");
    expect(await spaced(400)).toBe("unknown");
    expect(
      await tierOf({ "README.md": "# Symlinked licence\n" }, (dir) =>
        symlinkSync("README.md", join(dir, "LICENSE")),
      ),
    ).toBe("unknown");
  });

  test("licence files are read together and a missing root licence counts as none", () =>
    withDir((dir) => {
      const detect = (files: Readonly<Record<string, string>>) => {
        writeFiles(dir, files);
        return detectSpdxLicenseFromFiles(dir, Object.keys(files));
      };
      expect(detect({ LICENSE: `${MIT}\nIncludes a module licensed under ${AGPL}` })).toBe(
        "AGPL-3.0-only",
      );
      expect(detect({ LICENSE: MIT, COPYING: GPL })).toBe("GPL-3.0-only");
      expect(detect({ "packages/core/LICENSE": MIT })).toBeNull();
      expect(detect({ LICENSE: MIT, "packages/core/LICENSE": GPL })).toBe("GPL-3.0-only");
      expect(
        detect({ LICENSE: MIT, "packages/core/LICENSE": "Custom Commercial Notice" }),
      ).toBeNull();
    }));

  test("SPDX headers are read in linear time, and one that is too long is refused", () => {
    expect(extractInlineSpdxIdentifiers("/* SPDX-License-Identifier: AGPL-3.0-only */")).toEqual([
      "AGPL-3.0-only",
    ]);
    const cpu = process.cpuUsage(); // Other work on the machine does not count.
    const gap = " ".repeat(1_000_000);
    expect(extractInlineSpdxIdentifiers(`// SPDX-License-Identifier: MIT${gap}X`)).toEqual([
      "__SPDX_OVERSIZED__",
    ]);
    expect(extractInlineSpdxIdentifiers(`/* SPDX-License-Identifier: MIT${gap}*/`)).toEqual([
      "MIT",
    ]);
    expect(process.cpuUsage(cpu).user / 1000).toBeLessThan(250);
  });

  test("programs never see the caller's credentials, helpers or library paths", () =>
    withDir((dir) => {
      const config = join(dir, "gitconfig");
      writeFileSync(config, "[credential]\n\thelper = /tmp/steal-credentials.sh\n");
      const ambient = {
        GH_TOKEN: "ghp_ambient",
        GIT_CONFIG_GLOBAL: config,
        RELEMBRA_STUDIO_TOKEN: "rst_secret_leak",
        GIT_SSL_CAINFO: "/tmp/evil-ca.pem",
        GIT_EXEC_PATH: "/tmp/evil-git-exec",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        AWS_SECRET_ACCESS_KEY: "aws-secret-key",
      };
      return withEnv(ambient, () => {
        const proxy = { HTTP_PROXY: "http://127.0.0.1:9999", EvilKey: "x" };
        const plain = buildMinimalSubprocessEnv(proxy);
        const isolated = buildIsolatedGitEnv({ ...proxy, RELEMBRA_STUDIO_AGENT_TOKEN: "agent" });
        for (const env of [plain, isolated] as Record<string, string | undefined>[]) {
          expect(env["PATH"]).toBeDefined();
          expect(env["HTTP_PROXY"]).toBe("http://127.0.0.1:9999");
          for (const name of ["EvilKey", "RELEMBRA_STUDIO_AGENT_TOKEN", ...Object.keys(ambient)]) {
            if (name !== "GIT_CONFIG_GLOBAL") expect(env[name]).toBeUndefined();
          }
        }
        expect(isolated).toMatchObject({
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          HOME: "/nonexistent",
          GIT_SSH_COMMAND: "false",
        });
        // Git itself agrees: the only helper left is the empty one.
        const helpers = execFileSync(
          "git",
          buildGitSubcommandArgs(["config", "--get-all", "credential.helper"]),
          { cwd: dir, encoding: "utf8", env: isolated },
        );
        expect(helpers.trim()).toBe("");
        const args = buildGitSubcommandArgs(["ls-remote"], "http://127.0.0.1:9999");
        expect(args).toContain("core.askPass=");
        expect(args).toContain("http.proxy=http://127.0.0.1:9999");
        expect(buildGitProxyEnv("http://127.0.0.1:9999")["no_proxy"]).toBe("");
      });
    }));
});

describe("ingest jobs", () => {
  const why = "Exercise the limits of the capture queue";

  test("a failed job hides secrets and belongs to its author; a full queue refuses the next", () =>
    withLibrary(async ({ hub }) => {
      const owner = principal("owner", [SCOPE]);
      const agent = principal("agent", [SCOPE], { ...AGENT, ...STRICT });
      const runner = new IngestJobRunner({ hub, maxConcurrentJobsPerPrincipal: 1 });
      const page = (url: string, opId: string) => ({ scope: SCOPE, opId, url, whySaved: why });

      await expect(
        runner.submitAndWait(
          owner,
          page("https://example.com/fail?token=SUPER_SECRET_OWNER_999", "failing"),
          web(() => ({ status: 500, headers: {}, body: Buffer.from("x") })),
        ),
      ).rejects.toThrow("HTTP 500");
      const [failed] = hub.listJobs(owner, 10);
      expect(failed?.state).toBe("failed");
      expect(failed?.errorDetail).not.toContain("SUPER_SECRET_OWNER_999");
      expect(hub.listJobs(agent, 10)).toEqual([]);
      expect(hub.getJob(agent, failed?.taskId ?? "")).toBeUndefined();

      const gate = Promise.withResolvers<void>();
      const slow = runner.submitAsync(
        agent,
        page("https://example.com/slow", "slow"),
        web(async () => {
          await gate.promise;
          return { status: 200, headers: {}, body: Buffer.from("ok") };
        }),
      );
      expect(() =>
        runner.submitAsync(agent, { scope: SCOPE, opId: "second", text: "x", whySaved: why }),
      ).toThrow(IngestRateLimitError);
      gate.resolve();
      expect((await slow.done).job.state).toBe("completed");
    }));

  test("an upload must be what it says, and revalidation shares the queue's limit", () =>
    withLibrary(async ({ hub }) => {
      const owner = principal("m", [SCOPE]);
      const runner = new IngestJobRunner({ hub, maxConcurrentJobsPerPrincipal: 1 });
      const upload = (modality: "pdf_paper" | "local_doc", bytes: Buffer) =>
        runner.submitAndWait(owner, {
          scope: SCOPE,
          opId: modality,
          modality,
          rawBytesBase64: bytes.toString("base64"),
          whySaved: why,
        });
      await expect(upload("pdf_paper", Buffer.from("<html>not a PDF</html>"))).rejects.toThrow(
        RangeError,
      );
      await expect(upload("local_doc", Buffer.from([0x41, 0, 0x42]))).rejects.toThrow(RangeError);

      const answer = { status: 200, headers: { etag: "1" }, body: Buffer.from("A page") };
      const { artifact } = await runner.submitAndWait(
        owner,
        { scope: SCOPE, opId: "page", url: "https://example.com/page", whySaved: why },
        web(() => answer),
      );
      const gate = Promise.withResolvers<void>();
      const id = artifact?.id ?? "";
      const slow = runner.refreshArtifact(
        owner,
        id,
        web(async () => {
          await gate.promise;
          return { status: 304, headers: {}, body: Buffer.alloc(0) };
        }),
      );
      await expect(runner.refreshArtifact(owner, id)).rejects.toThrow(IngestRateLimitError);
      gate.resolve();
      expect(await slow).toMatchObject({ freshnessStatus: "fresh" });
    }));
});
