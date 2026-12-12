import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { get, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";

function download(url: string, encoding: string, validator?: string) {
  const headers = {
    "Accept-Encoding": encoding,
    ...(validator ? { "If-None-Match": validator } : {}),
  };
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      get(url, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      }).on("error", reject);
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
