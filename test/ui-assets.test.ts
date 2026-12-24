import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { openStudioDatabase } from "../src/db/database.js";
import { createStudioHub } from "../src/db/hub.js";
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
      hub: createStudioHub({ studioDb }),
      tokenStore: new TokenPolicyStore(),
    });
    try {
      let raw = 0,
        compressed = 0;
      for (const path of ["/", "/panels.js", "/doc-inspector.css"]) {
        const source = readFileSync(
          new URL(`../dist/ui${path === "/" ? "/index.html" : path}`, import.meta.url),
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
    const hub = createStudioHub({ studioDb });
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

      // 406 Not Acceptable for both small and large JSON endpoints when identity & codings are forbidden
      for (const path of ["/api/health", "/api/me"]) {
        const rejected = await download(`${url}${path}`, "*;q=0", undefined, { token });
        expect(rejected.status).toBe(406);
        expect(rejected.headers.vary).toBe("Accept-Encoding");
        expect(rejected.body.length).toBe(0);
      }

      // Small JSON payload honors identity;q=0 by compressing with br; allows uncompressed when identity is ok
      const smallForcedBr = await download(`${url}/api/health`, "br, identity;q=0");
      expect(smallForcedBr.status).toBe(200);
      expect(smallForcedBr.headers["content-encoding"]).toBe("br");
      expect(JSON.parse(brotliDecompressSync(smallForcedBr.body).toString("utf8"))).toHaveProperty(
        "ok",
        true,
      );

      const smallTie = await download(`${url}/api/health`, "gzip, br");
      expect(smallTie.status).toBe(200);
      expect(smallTie.headers["content-encoding"]).toBeUndefined();

      const largeTie = await download(`${url}/api/me`, "gzip, br", undefined, { token });
      expect(largeTie.status).toBe(200);
      expect(largeTie.headers["content-encoding"]).toBe("br");

      const overviewRes = await download(`${url}/api/overview`, "br, gzip", undefined, { token });
      expect(overviewRes.status).toBe(200);
      expect(overviewRes.headers["x-event-seq"]).toMatch(/^\w+\.\d+$/);
    } finally {
      await close();
    }
  } finally {
    await studioDb.close();
  }
});

test("SSE signals emit monotonic id watermarks matching X-Event-Seq across concurrent sessions", async () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "rst-sse-seq-"));
  const dir = fixture.path;
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  try {
    const hub = createStudioHub({ studioDb });
    const scopes = ["project/sse"];
    const sessionA: StudioPrincipal = {
      id: "owner-a",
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
    const sessionB: StudioPrincipal = {
      ...sessionA,
      id: "owner-b",
    };
    const tokenA = generateCsprngToken();
    const tokenB = generateCsprngToken();
    const tokenStore = new TokenPolicyStore();
    tokenStore.register(tokenA, sessionA);
    tokenStore.register(tokenB, sessionB);

    const { url, close } = await startStudioHttpServer({ hub, tokenStore });
    try {
      const sseController = new AbortController();
      const sseRes = await fetch(`${url}/api/events?view=signals`, {
        headers: { Authorization: `Bearer ${tokenA}` },
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      if (!sseRes.body) throw new Error("Expected SSE response body");
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let streamText = "";
      const readUntil = async (predicate: (text: string) => boolean) => {
        const deadline = Date.now() + 4000;
        while (!predicate(streamText)) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting on SSE: ${streamText}`);
          const { value, done } = await reader.read();
          if (done) break;
          streamText += decoder.decode(value, { stream: true });
        }
      };

      await readUntil((t) => t.includes("event: snapshot\ndata: null\n\n"));

      const snap0 = await download(`${url}/api/overview`, "identity", undefined, { token: tokenA });
      expect(snap0.status).toBe(200);
      const eventNumber = (res: typeof snap0) => {
        const [run, seq] = String(res.headers["x-event-seq"]).split(".");
        return { run, seq: Number(seq) };
      };
      const { run, seq: seqAtStart } = eventNumber(snap0);

      const postA = await download(`${url}/api/ingest`, "identity", undefined, {
        method: "POST",
        token: tokenA,
        body: JSON.stringify({
          scope: scopes[0],
          opId: "op-sse-a",
          modality: "agent_note",
          title: "Session A note",
          text: "First session write with enough detail for summary.",
          whySaved: "Verify SSE watermark progression",
        }),
      });
      expect(postA.status).toBe(201);

      const snapA = await download(`${url}/api/inbox`, "identity", undefined, { token: tokenA });
      expect(snapA.status).toBe(200);
      const { seq: seqAfterA } = eventNumber(snapA);
      expect(seqAfterA).toBeGreaterThan(seqAtStart);
      await readUntil((t) => t.includes(`id: ${run}.${seqAfterA}\nevent: upsert\ndata: null\n\n`));

      // Concurrent write from Session B advances SSE id past Session A's snapshot watermark.
      const postB = await download(`${url}/api/ingest`, "identity", undefined, {
        method: "POST",
        token: tokenB,
        body: JSON.stringify({
          scope: scopes[0],
          opId: "op-sse-b",
          modality: "agent_note",
          title: "Session B concurrent note",
          text: "Second session concurrent write that must trigger refresh.",
          whySaved: "Verify cross-session SSE notification",
        }),
      });
      expect(postB.status).toBe(201);

      const seqAfterB = seqAfterA + 1;
      await readUntil((t) => t.includes(`id: ${run}.${seqAfterB}\nevent: upsert\ndata: null\n\n`));
      const snapFinal = await download(`${url}/api/inbox`, "identity", undefined, {
        token: tokenA,
      });
      const inboxFinal = JSON.parse(snapFinal.body.toString("utf8")) as {
        artifacts: { title: string }[];
      };
      expect(inboxFinal.artifacts.map((a) => a.title)).toContain("Session A note");
      expect(inboxFinal.artifacts.map((a) => a.title)).toContain("Session B concurrent note");
      expect(eventNumber(snapFinal).seq).toBeGreaterThanOrEqual(seqAfterB);

      // Over MCP, a write moves the number and a read through the same tool does not.
      const callDoc = async (args: Record<string, unknown>) => {
        await download(`${url}/mcp`, "identity", undefined, {
          method: "POST",
          token: tokenA,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "kb_doc", arguments: args },
          }),
        });
        const after = await download(`${url}/api/inbox`, "identity", undefined, { token: tokenA });
        return eventNumber(after).seq;
      };
      const seqAfterList = await callDoc({ action: "list" });
      expect(seqAfterList).toBe(eventNumber(snapFinal).seq);
      const draft = {
        scope: scopes[0],
        docPath: "guide.md",
        text: "Draft",
        whySaved: "Sequence check",
      };
      expect(await callDoc({ action: "propose_draft", ...draft })).toBeGreaterThan(seqAfterList);

      sseController.abort();
      await reader.cancel().catch(() => {});
    } finally {
      await close();
    }
  } finally {
    await studioDb.close();
  }
});
