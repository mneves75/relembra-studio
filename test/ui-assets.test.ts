import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

function download(
  url: string,
  encoding: string,
  validator?: string,
  options?: { method?: string; token?: string; body?: string },
) {
  const headers: Record<string, string> = {
    "Accept-Encoding": encoding,
    ...(validator ? { "If-None-Match": validator } : {}),
    ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...(options?.body ? { "Content-Type": "application/json" } : {}),
  };
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      const req = httpRequest(url, { method: options?.method ?? "GET", headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      });
      req.on("error", reject);
      if (options?.body) req.write(options.body);
      req.end();
    },
  );
}

test("static UI negotiates smaller, byte-equivalent bodies and revalidates on loopback", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "rst-ui-"));
  const dir = fixture.path;
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  try {
    const { url, close } = await startStudioHttpServer({
      hub: new StudioHub({ studioDb }),
      tokenStore: new TokenPolicyStore(),
    });
    try {
      let raw = 0,
        compressed = 0;
      for (const path of ["/", "/app.js", "/styles.css", "/theme-init.js"]) {
        const source = readFileSync(
          new URL(`../src/ui${path === "/" ? "/index.html" : path}`, import.meta.url),
        );
        const plain = await download(url + path, "br;q=0, gzip;q=0");
        expect(plain.status).toBe(200);
        expect(plain.headers["content-encoding"]).toBeUndefined();
        expect(plain.body.equals(source)).toBe(true);
        const br = await download(url + path, "gzip, BR");
        expect(br.status).toBe(200);
        expect(br.headers["content-encoding"]).toBe("br");
        expect(br.headers.vary).toBe("Accept-Encoding");
        expect(br.headers["cache-control"]).toBe("private, no-cache");
        expect(br.headers.etag).toBeTruthy();
        expect(brotliDecompressSync(br.body).equals(source)).toBe(true);
        raw += source.length;
        compressed += br.body.length;
        const gzip = await download(url + path, "br;q=0.5, gzip", '"stale"');
        expect(gzip.status).toBe(200);
        expect(gzip.headers["content-encoding"]).toBe("gzip");
        expect(gunzipSync(gzip.body).equals(source)).toBe(true);
        const hit = await download(url + path, "br", `"stale", ${br.headers.etag}`);
        expect(hit.status).toBe(304);
        expect(hit.headers.etag).toBe(br.headers.etag);
        expect(hit.headers["content-security-policy"]).toContain("script-src 'self'");
        expect(hit.body.length).toBe(0);
      }
      expect(compressed).toBeLessThan(raw / 2);
      expect((await download(`${url}/`, "*;q=0")).status).toBe(406);
      expect((await download(`${url}/index.html`, "br", "*")).status).toBe(304);
      const api = await download(`${url}/api/health`, "br, gzip");
      expect(api.headers["cache-control"]).toBe("no-store");
      expect(api.headers["content-encoding"]).toBeUndefined();
      expect(api.headers.etag).toBeUndefined();
    } finally {
      await close();
    }
  } finally {
    await studioDb.close();
  }
});

test("JSON responses >= 256 B negotiate br/gzip while preserving small /api/health and includeText flag", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "rst-json-wire-"));
  const dir = fixture.path;
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  try {
    const hub = new StudioHub({ studioDb });
    const scopes = Array.from({ length: 12 }, (_, i) => `project/scope-${i}`);
    const owner: StudioPrincipal = {
      id: "marcus",
      readable: scopes,
      writable: scopes,
      promotable: scopes,
      owned: scopes,
      pinnable: scopes,
      trustCeiling: "owner",
      cleanRoomMode: "standard",
      actorKind: "human",
      provenance: { agent: "claude", harness: "web", model: "opus", host: "m5" },
    };
    const token = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(token, owner);
    const noted = await hub.relembra.note(owner, {
      scope: "project/scope-0",
      opId: "op-comp-1",
      text: "Latency optimization property test memory for HTTP compression and includeText verification.",
      provenance: owner.provenance,
    });

    const { url, close } = await startStudioHttpServer({ hub, tokenStore });
    try {
      const health = await download(`${url}/api/health`, "br, gzip");
      expect(health.status).toBe(200);
      expect(health.body.length).toBeLessThan(256);
      expect(health.headers["content-encoding"]).toBeUndefined();

      const mePlain = await download(`${url}/api/me`, "identity", undefined, { token });
      expect(mePlain.status).toBe(200);
      expect(mePlain.body.length).toBeGreaterThanOrEqual(256);
      expect(mePlain.headers["content-encoding"]).toBeUndefined();
      expect(mePlain.headers.vary).toBe("Accept-Encoding");

      const meBr = await download(`${url}/api/me`, "br, gzip", undefined, { token });
      expect(meBr.status).toBe(200);
      expect(meBr.headers["content-encoding"]).toBe("br");
      expect(meBr.headers.vary).toBe("Accept-Encoding");
      expect(meBr.body.length).toBeLessThan(mePlain.body.length);
      expect(brotliDecompressSync(meBr.body).equals(mePlain.body)).toBe(true);

      const meGz = await download(`${url}/api/me`, "gzip", undefined, { token });
      expect(meGz.status).toBe(200);
      expect(meGz.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(meGz.body).equals(mePlain.body)).toBe(true);

      const findCompact = await download(`${url}/api/relembra/find`, "br", undefined, {
        method: "POST",
        token,
        body: JSON.stringify({ query: "Latency optimization", includeText: false }),
      });
      expect(findCompact.status).toBe(200);
      const compactJson = JSON.parse(
        (findCompact.headers["content-encoding"] === "br"
          ? brotliDecompressSync(findCompact.body)
          : findCompact.body
        ).toString("utf8"),
      ) as { text?: string; results: { id: string }[] };
      expect(compactJson.text).toBeUndefined();
      expect(compactJson.results.some((r) => r.id === noted.id)).toBe(true);

      const findFull = await download(`${url}/api/relembra/find`, "br", undefined, {
        method: "POST",
        token,
        body: JSON.stringify({ query: "Latency optimization" }),
      });
      expect(findFull.status).toBe(200);
      const fullJson = JSON.parse(
        (findFull.headers["content-encoding"] === "br"
          ? brotliDecompressSync(findFull.body)
          : findFull.body
        ).toString("utf8"),
      ) as { text?: string; results: { id: string }[] };
      expect(typeof fullJson.text).toBe("string");
      expect(fullJson.text).toContain(noted.id);
      expect(fullJson.results.some((r) => r.id === noted.id)).toBe(true);
    } finally {
      await close();
    }
  } finally {
    await studioDb.close();
  }
});
