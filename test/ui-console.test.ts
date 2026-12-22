import { describe, expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { OrgDirectory } from "../src/org/directory.js";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { type StudioHttpServerHandle, startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const uiDir = join(root, "src", "ui");
const PUBLIC_HOST = "brain.empresa.test";
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;

/** Every file the console and the manual load, with the type the server must send. */
const UI_ASSETS: ReadonlyArray<readonly [string, string]> = [
  ["/", "text/html"],
  ["/index.html", "text/html"],
  ["/panels.js", "application/javascript"],
  ["/doc-inspector.js", "application/javascript"],
  ["/doc-inspector.css", "text/css"],
  ["/i18n-en.js", "application/javascript"],
  ["/manual.html", "text/html"],
  ["/manual-en.js", "application/javascript"],
];

/** The console is one page in three files: boot, live stream and the panels loaded on demand. */
const consoleSource = () =>
  ["app.js", "live-stream.ts", "panels.js", "doc-inspector.js"]
    .map((name) => readFileSync(join(uiDir, name), "utf8"))
    .join("\n");

function ownerPrincipal(): StudioPrincipal {
  const scopes = ["research/global", "empresa/geral"];
  return {
    id: "dona",
    readable: [...scopes],
    writable: [...scopes],
    promotable: [...scopes],
    owned: [...scopes],
    pinnable: [...scopes],
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "cli", harness: "test", model: "local", host: "localhost" },
  };
}

interface Fixture {
  readonly hub: StudioHub;
  readonly srv: StudioHttpServerHandle;
  readonly ownerToken: string;
  readonly memberToken: string;
}

async function withServer(
  options: { readonly publicOrigin?: string; readonly publicUi?: boolean },
  fn: (fx: Fixture) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rst-ui-"));
  const db = openStudioDatabase({ dbPath: join(dir, "studio.db"), vaultDir: join(dir, "vault") });
  try {
    const hub = new StudioHub({ studioDb: db });
    const ownerToken = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(ownerToken, ownerPrincipal());
    const org = new OrgDirectory(db.db, { actor: "test-owner" });
    const ana = org.addMember({ email: "ana@empresa.test", displayName: "Ana Souza" });
    org.grant({ member: ana.id, scope: "empresa/geral", access: "read" });
    const memberToken = org.issueToken(ana.id, { label: "web", kind: "human" }).token;
    const srv = await startStudioHttpServer({
      hub,
      tokenStore,
      host: "127.0.0.1",
      port: 0,
      orgDirectory: org,
      ...options,
    });
    try {
      await fn({ hub, srv, ownerToken, memberToken });
    } finally {
      await srv.close();
    }
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; type: string; csp: string; body: string }> {
  return new Promise((resolveReq, reject) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () =>
          resolveReq({
            status: res.statusCode ?? 0,
            type: String(res.headers["content-type"] ?? ""),
            csp: String(res.headers["content-security-policy"] ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("console and manual assets", () => {
  test("loopback serves every console and manual asset with its type and the strict CSP", async () => {
    await withServer({}, async ({ srv }) => {
      for (const [path, type] of UI_ASSETS) {
        const res = await rawGet(srv.port, path, { Host: `127.0.0.1:${srv.port}` });
        expect({ path, status: res.status }).toEqual({ path, status: 200 });
        expect(res.type).toContain(type);
        expect(res.csp).toContain("script-src 'self'");
        expect(res.csp).toContain("style-src 'self'");
      }
      const missing = await rawGet(srv.port, "/fonts/other.woff2", {
        Host: `127.0.0.1:${srv.port}`,
      });
      // Paths outside the whitelist are never served as files; they fall through to API auth.
      expect(missing.status).toBe(401);
      expect(missing.type).toContain("application/json");
    });
  });

  test("the public origin hides the console and manual unless the UI is opted in", async () => {
    await withServer({ publicOrigin: PUBLIC_ORIGIN }, async ({ srv }) => {
      for (const [path] of UI_ASSETS) {
        const res = await rawGet(srv.port, path, { Host: PUBLIC_HOST });
        expect({ path, status: res.status }).toEqual({ path, status: 404 });
      }
    });
  });

  test("public UI opt-in serves the console to members while owner access and launch stay loopback-only", async () => {
    await withServer(
      { publicOrigin: PUBLIC_ORIGIN, publicUi: true },
      async ({ srv, ownerToken, memberToken }) => {
        for (const [path, type] of UI_ASSETS) {
          const res = await rawGet(srv.port, path, { Host: PUBLIC_HOST });
          expect({ path, status: res.status }).toEqual({ path, status: 200 });
          expect(res.type).toContain(type);
          expect(res.csp).toContain("default-src 'self'");
          expect(res.csp).toContain("frame-ancestors 'none'");
        }
        // The documented proxy check: the public host answers not_found, a rewritten Host would not.
        const viaProxy = await rawGet(srv.port, "/auth/launch?code=teste", { Host: PUBLIC_HOST });
        expect(JSON.parse(viaProxy.body).error).toBe("not_found");
        const viaLoopback = await rawGet(srv.port, "/auth/launch?code=teste", {
          Host: `127.0.0.1:${srv.port}`,
        });
        expect(JSON.parse(viaLoopback.body).error).toBe("launch_code_invalid_or_expired");
        const launchCode = srv.issueLaunchCode(ownerToken);
        expect(
          (await rawGet(srv.port, `/auth/launch?code=${launchCode}`, { Host: PUBLIC_HOST })).status,
        ).toBe(404);
        const ownerViaProxy = await rawGet(srv.port, "/api/me", {
          Host: PUBLIC_HOST,
          Origin: PUBLIC_ORIGIN,
          Authorization: `Bearer ${ownerToken}`,
        });
        expect(ownerViaProxy.status).toBe(403);
        const memberViaProxy = await rawGet(srv.port, "/api/me", {
          Host: PUBLIC_HOST,
          Origin: PUBLIC_ORIGIN,
          Authorization: `Bearer ${memberToken}`,
        });
        expect(memberViaProxy.status).toBe(200);
        const me = JSON.parse(memberViaProxy.body) as {
          owned: string[];
          readable: string[];
          displayName: string | null;
        };
        expect(me.displayName).toBe("Ana Souza");
        expect(me.owned).toEqual([]);
        expect(me.readable).toEqual(["empresa/geral"]);
        // A forged origin on the public host is still refused before any asset is served.
        const forged = await rawGet(srv.port, "/", {
          Host: PUBLIC_HOST,
          Origin: "https://evil.example",
        });
        expect(forged.status).toBe(403);
        // The owner, on loopback, has no member display name.
        const ownerMe = await rawGet(srv.port, "/api/me", {
          Host: `127.0.0.1:${srv.port}`,
          Authorization: `Bearer ${ownerToken}`,
        });
        expect(JSON.parse(ownerMe.body).displayName).toBeNull();
      },
    );
  });

  test("public UI without a public origin is refused at startup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-ui-"));
    const db = openStudioDatabase({ dbPath: join(dir, "studio.db"), vaultDir: join(dir, "vault") });
    try {
      const hub = new StudioHub({ studioDb: db });
      await expect(
        startStudioHttpServer({
          hub,
          tokenStore: new TokenPolicyStore(),
          host: "127.0.0.1",
          port: 0,
          publicUi: true,
        }),
      ).rejects.toThrow(/publicUi requires publicOrigin/);
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const missingOrigin = "--public-ui requires --public-origin";
  const reserved = "rsm_ is reserved for member tokens";
  for (const [label, args, message] of [
    ["missing public origin", ["--public-ui"], missingOrigin],
    [
      "consumed origin option",
      ["--token", "--public-origin", PUBLIC_ORIGIN, "--public-ui"],
      missingOrigin,
    ],
    [
      "consumed inline origin",
      ["--token", `--public-origin=${PUBLIC_ORIGIN}`, "--public-ui"],
      missingOrigin,
    ],
    ["reserved owner prefix", ["--token", " rsm_test "], reserved],
    ["reserved agent prefix", ["--agent-token=rsm_test"], reserved],
  ] as const) {
    test(`serve refuses ${label}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "rst-ui-cli-"));
      try {
        const result = await new Promise<{ code: number | null; stderr: string }>((done) => {
          execFile(
            process.execPath,
            [
              join(root, "src", "cli", "main.ts"),
              "serve",
              ...args,
              "--port",
              "0",
              "--db",
              join(dir, "studio.db"),
              "--vault",
              join(dir, "vault"),
            ],
            { timeout: 30_000 },
            (err, _stdout, stderr) => done({ code: err ? (err.code as number) : 0, stderr }),
          );
        });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain(message);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }

  test("every option the CLI reads a value from is listed in VALUE_FLAGS", () => {
    const main = readFileSync(join(root, "src", "cli", "main.ts"), "utf8");
    const org = readFileSync(join(root, "src", "cli", "org.ts"), "utf8");
    const read = new Set(
      [
        ...`${main}\n${org}`.matchAll(
          /\b(?:flag\(|need\(|target\(|count\(|positiveDays\()"([a-z-]+)"/g,
        ),
      ].map((m) => `--${m[1]}`),
    );
    expect(read.size).toBeGreaterThan(30);
    const argsSource = readFileSync(join(root, "src", "cli", "args.ts"), "utf8");
    const listBody =
      /const VALUE_FLAGS[^=]*= new Set\(\[([\s\S]*?)\]\)/.exec(argsSource)?.[1] ?? "";
    const listed = new Set([...listBody.matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1] as string));
    for (const flag of read)
      expect({ flag, listed: listed.has(flag) }).toEqual({ flag, listed: true });
  });

  for (const [label, args, expected] of [
    [
      "a flag consumed as another option's value does not turn on --public-ui",
      ["--token", "--public-ui"],
      false,
    ],
    [
      "a value that looks like an option does not swallow the real --public-ui after it",
      ["--token", "--text", "--public-ui"],
      true,
    ],
  ] as const) {
    test(label, () => expectServePublicUi([...args], expected), 60_000);
  }
});

async function expectServePublicUi(extraArgs: string[], expected: boolean): Promise<void> {
  {
    const dir = mkdtempSync(join(tmpdir(), "rst-ui-cli-"));
    try {
      const listening = await new Promise<Record<string, unknown>>((done, fail) => {
        const child = spawn(
          process.execPath,
          [
            join(root, "src", "cli", "main.ts"),
            "serve",
            `--public-origin=${PUBLIC_ORIGIN}`,
            ...extraArgs,
            "--port",
            "0",
            "--db",
            join(dir, "studio.db"),
            "--vault",
            join(dir, "vault"),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let out = "";
        let err = "";
        let settled = false;
        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          fail(new Error(`no listening line; stderr: ${err}`));
        }, 30_000);
        child.stderr.on("data", (d) => {
          err += String(d);
        });
        child.stdout.on("data", (d) => {
          out += String(d);
          const line = out.split("\n").find((l) => l.includes('"status":"listening"'));
          if (line && !settled) {
            settled = true;
            clearTimeout(timer);
            child.kill("SIGTERM");
            done(JSON.parse(line) as Record<string, unknown>);
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          if (!settled) fail(new Error(`exit ${code}; stderr: ${err}`));
        });
      });
      expect(listening["publicOrigin"]).toBe(PUBLIC_ORIGIN);
      expect(listening["publicUi"]).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

describe("console markup contract", () => {
  const indexHtml = readFileSync(join(uiDir, "index.html"), "utf8");
  const consoleJs = consoleSource();
  const manualHtml = readFileSync(join(uiDir, "manual.html"), "utf8");

  test("every element the console looks up by id exists exactly once in index.html", () => {
    const ids = [...consoleJs.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1] as string);
    expect(ids.length).toBeGreaterThan(30);
    for (const id of new Set(ids)) {
      const count = indexHtml.split(`id="${id}"`).length - 1;
      expect({ id, count }).toEqual({ id, count: 1 });
    }
  });

  test("pages refer only to files the build can inline or serve, with no inline script or style", () => {
    for (const html of [indexHtml, manualHtml]) {
      const refs = [...html.matchAll(/(?:src|href)="(\/[^"#?]*)"/g)].map((m) => m[1] as string);
      expect(refs.length).toBeGreaterThan(2);
      for (const ref of refs)
        expect({ ref, found: existsSync(join(uiDir, ref === "/" ? "index.html" : ref)) }).toEqual({
          ref,
          found: true,
        });
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
      expect(html).not.toMatch(/<style[\s>]/);
      expect(html).not.toMatch(/\sstyle="/);
      expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    }
    expect(indexHtml).toContain('href="/manual.html"');
  });

  test("every in-page link of the manual resolves to a heading or section id", () => {
    const anchors = [...manualHtml.matchAll(/href="#([^"]+)"/g)].map((m) => m[1] as string);
    expect(anchors.length).toBeGreaterThan(15);
    for (const anchor of new Set(anchors)) {
      expect({ anchor, found: manualHtml.includes(`id="${anchor}"`) }).toEqual({
        anchor,
        found: true,
      });
    }
  });

  test("living-doc draft UI assets stay CSP-safe and inbox/overview expose draft counts per role", async () => {
    for (const id of ["ingest-doc-path", "ingest-as-draft", "drafts-tbody", "drafts-count"]) {
      expect(indexHtml.split(`id="${id}"`).length - 1).toBe(1);
    }
    const inspectorJs = readFileSync(join(uiDir, "doc-inspector.js"), "utf8");
    expect(inspectorJs).not.toContain("innerHTML");
    expect(inspectorJs).toContain('href = "/doc-inspector.css"');
    expect(inspectorJs).toContain("isOwner() && canOwn(art.scope)");

    await withServer({}, async ({ hub, srv, ownerToken, memberToken }) => {
      hub.proposeDocumentDraft(ownerPrincipal(), {
        scope: "empresa/geral",
        docPath: "editorial/guia.md",
        text: "# Guia\n\nRascunho inicial.",
        whySaved: "Testar visibilidade de rascunhos na UI por papel",
        opId: "ui-draft-role-1",
      });
      const ownerOv = await rawGet(srv.port, "/api/overview", {
        Host: `127.0.0.1:${srv.port}`,
        Authorization: `Bearer ${ownerToken}`,
      });
      const memberOv = await rawGet(srv.port, "/api/overview", {
        Host: `127.0.0.1:${srv.port}`,
        Authorization: `Bearer ${memberToken}`,
      });
      expect(JSON.parse(ownerOv.body).openDrafts).toBe(1);
      expect(JSON.parse(ownerOv.body).draft).toBeTruthy();
      expect(JSON.parse(memberOv.body).openDrafts).toBe(1);
      expect(JSON.parse(memberOv.body).draft).toBeFalsy();
      const memberInbox = await rawGet(srv.port, "/api/inbox", {
        Host: `127.0.0.1:${srv.port}`,
        Authorization: `Bearer ${memberToken}`,
      });
      expect(JSON.parse(memberInbox.body).drafts.length).toBe(1);
    });
  });
});

describe("token handoff through the URL fragment", () => {
  test("only loopback hosts adopt a #token= fragment, so a public link cannot sign a member into another account", async () => {
    const { handoffTokenFromHash, isLoopbackHost } = await import("../src/ui/session-handoff.js");
    for (const host of ["127.0.0.1", "localhost", "[::1]", "::1"]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of [
      PUBLIC_HOST,
      "127.0.0.1.evil.test",
      "localhost.evil.test",
      "10.0.0.5",
      "",
    ]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
    expect(handoffTokenFromHash("#token=rsm_abc%2Bdef", "127.0.0.1")).toEqual({
      present: true,
      token: "rsm_abc+def",
    });
    expect(handoffTokenFromHash("#token=rsm_attacker", PUBLIC_HOST)).toEqual({
      present: true,
      token: null,
    });
    expect(handoffTokenFromHash("#token=%E0%A4%A", "localhost")).toEqual({
      present: true,
      token: "%E0%A4%A",
    });
    expect(handoffTokenFromHash("#outra-coisa", "localhost")).toEqual({
      present: false,
      token: null,
    });
  });

  test("off loopback the sign-in form only sends member tokens, so an owner token never crosses the proxy", async () => {
    const { isTokenAllowedOnHost } = await import("../src/ui/session-handoff.js");
    const member = generateCsprngToken("rsm");
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      expect(isTokenAllowedOnHost("rst_owner", host)).toBe(true);
      expect(isTokenAllowedOnHost(member, host)).toBe(true);
    }
    expect(isTokenAllowedOnHost(member, PUBLIC_HOST)).toBe(true);
    for (const tok of [
      "rst_owner",
      "custom-owner-token",
      "RSM_upper",
      "rsm_",
      "rsm_member",
      `rsm_${"a".repeat(42)}`,
      `rsm_${"a".repeat(44)}`,
      `${member} `,
      "",
    ]) {
      expect(isTokenAllowedOnHost(tok, PUBLIC_HOST)).toBe(false);
    }
    const app = readFileSync(join(uiDir, "app.js"), "utf8");
    expect(app).toContain("isTokenAllowedOnHost(tok, window.location.hostname)");
  });

  test("a stored token is re-checked on read, so no request off loopback carries a non-member bearer", () => {
    const app = readFileSync(join(uiDir, "app.js"), "utf8");
    const getTokenBody = /function getToken\(\) \{([\s\S]*?)\n\}/.exec(app)?.[1] ?? "";
    expect(getTokenBody).toContain("isTokenAllowedOnHost(stored, window.location.hostname)");
    // Every bearer the console sends comes from getToken().
    const bearers = [...consoleSource().matchAll(/Bearer \$\{([^}]+)\}/g)].map((m) => m[1] ?? "");
    expect(bearers.length).toBeGreaterThan(0);
    for (const source of bearers) expect(["token", "getToken()"]).toContain(source);
  });

  test("fragment cleanup rebuilds the URL from href, so a //host path cannot make replaceState throw", () => {
    const app = readFileSync(join(uiDir, "app.js"), "utf8");
    expect(app).not.toContain("window.location.pathname + window.location.search");
    expect(app).toContain('cleanUrl.hash = ""');
  });

  test("app.js routes every fragment read through the loopback gate", () => {
    const app = readFileSync(join(uiDir, "app.js"), "utf8");
    expect(app).toContain('from "./session-handoff.js"');
    expect(app).not.toContain('hash.slice("#token=".length)');
    expect(app).toContain("handoffTokenFromHash(window.location.hash, window.location.hostname)");
  });
});

test("console snapshots count the same visible rows and only send display fields", async () => {
  await withServer({}, async ({ srv, hub, ownerToken, memberToken }) => {
    for (let i = 0; i < 12; i++) {
      const url = `https://example.org/${i}`;
      hub.ingestExtractedArtifact(ownerPrincipal(), {
        scope: i % 3 === 0 ? "empresa/geral" : "research/global",
        opId: `capture-${i}`,
        modality: "web_article",
        canonicalKey: `url:${url}`,
        rawSubmittedRef: url,
        whySaved: "Measure the console",
        title: `Source ${i}`,
        extractorUsed: "fixture",
        ssrfPolicyOk: true,
        items: [{ itemKind: "web_article", text: `Source ${i}`, spans: [] }],
      });
    }
    for (const [token, count] of [
      [memberToken, 4],
      [ownerToken, 12],
    ] as const) {
      const get = async (path: string) => {
        const res = await rawGet(srv.port, `/api/${path}`, { Authorization: `Bearer ${token}` });
        expect(res.status).toBe(200);
        return JSON.parse(res.body);
      };
      const { artifacts } = await get("artifacts");
      expect(artifacts.length).toBe(count);
      const overview = await get("overview");
      expect(overview.total).toBe(count);
      expect(overview.stale).toBe(0);
      expect(overview.stats).toEqual(await get("relembra/stats"));
      expect(overview.recent).toEqual(
        artifacts
          .slice(0, 6)
          .map(({ id, title, modality, scope, firstIngestedAt }: Record<string, unknown>) => ({
            id,
            title,
            modality,
            scope,
            firstIngestedAt,
          })),
      );
      const inbox = await get("inbox");
      expect(inbox.artifacts.map((a: { id: string }) => a.id)).toEqual(
        artifacts.map((a: { id: string }) => a.id),
      );
      expect(JSON.stringify(inbox).length).toBeLessThan(JSON.stringify(artifacts).length / 2);
    }
  });
});
