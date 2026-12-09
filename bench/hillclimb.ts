import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { chunkStructuredMarkdown } from "../src/db/chunker.js";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

function percentile95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx] ?? 0;
}

const OWNER: StudioPrincipal = {
  id: "bench_owner",
  readable: ["research/global", "project/alpha", "client/eval"],
  writable: ["research/global", "project/alpha", "client/eval"],
  promotable: ["research/global", "project/alpha"],
  owned: ["research/global", "project/alpha", "client/eval"],
  pinnable: ["research/global", "project/alpha"],
  trustCeiling: "owner",
  cleanRoomMode: "standard",
  actorKind: "human",
  provenance: { agent: "bench", harness: "hillclimb", model: "none", host: "local" },
};

async function measureWire(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    headers: { "Accept-Encoding": "br, gzip", ...headers },
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const contentEncoding = res.headers.get("content-encoding") ?? "identity";
  return {
    status: res.status,
    encoding: contentEncoding,
    rawOrDecodedBytes: buf.length,
    headerContentLength: res.headers.get("content-length"),
  };
}

import { brotliDecompressSync, gunzipSync } from "node:zlib";

async function rawHttpWireBytes(
  host: string,
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; wireBytes: number; encoding: string; decodedText: string }> {
  const { createConnection } = await import("node:net");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const hdrLines = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    socket.on("connect", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nAccept-Encoding: br, gzip\r\nConnection: close\r\n${hdrLines}\r\n`,
      );
    });
    const chunks: Buffer[] = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf("\r\n\r\n");
      const head = full.subarray(0, sep === -1 ? 0 : sep).toString("latin1");
      const body = sep === -1 ? full : full.subarray(sep + 4);
      const statusMatch = /^HTTP\/1\.[01]\s+(\d+)/.exec(head);
      const encMatch = /^content-encoding:\s*([^\r\n]+)/im.exec(head);
      const encoding = encMatch ? encMatch[1]!.trim() : "identity";
      const plain =
        encoding === "br"
          ? brotliDecompressSync(body)
          : encoding === "gzip"
            ? gunzipSync(body)
            : body;
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        wireBytes: body.length,
        encoding,
        decodedText: plain.toString("utf8"),
      });
    });
    socket.on("error", reject);
  });
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "rst-hill-"));
  const dbPath = join(dir, "studio.db");
  const vaultDir = join(dir, "vault");
  const studioDb = openStudioDatabase({ dbPath, vaultDir });
  const hub = new StudioHub({ studioDb });

  let errorCount = 0;
  let workDone = 0;

  try {
    const scopes = ["research/global", "project/alpha", "client/eval"] as const;
    const topics = [
      "sqlite wal checkpoint truncate secure delete",
      "bm25 ranking lexical retrieval reciprocal fusion",
      "camel xml evidence untrusted injection guard",
      "ssrf tailscale cgnat loopback ipv6 pinning",
      "spdx clean room license dual permissive copyleft",
      "agent memory bitter lesson event log foraging",
      "youtube keyframes vtt transcript audio transcription",
      "github sparse clone ast symbol parser",
      "dossier stale trigger cascading invalidation",
      "layout shift tabular numbers mobile viewport",
    ];

    const ingestTimes: number[] = [];
    const totalArtifacts = 500; // 500 artifacts * 10 spans = 5,000 spans
    for (let a = 0; a < totalArtifacts; a++) {
      const scope = scopes[a % scopes.length]!;
      const topic = topics[a % topics.length]!;
      const spans = [];
      for (let s = 0; s < 10; s++) {
        const text = `Artifact ${a} section ${s}: ${topic} iteration=${a * 10 + s} token_bench_${a % 25} latency_probe_x${s}.`;
        const built = chunkStructuredMarkdown({
          text,
          title: `Bench Doc ${a}`,
        });
        for (const sp of built) {
          spans.push({ ...sp, ordinal: spans.length });
        }
      }
      const t0 = performance.now();
      hub.ingestExtractedArtifact(OWNER, {
        opId: `bench-art-${a}`,
        scope,
        modality: a % 2 === 0 ? "web_article" : "agent_note",
        canonicalKey: `https://bench.example/doc/${a}`,
        canonicalUrl: `https://bench.example/doc/${a}`,
        rawSubmittedRef: `https://bench.example/doc/${a}`,
        whySaved: "Frozen hillclimb benchmark artifact for span search",
        title: `Bench Doc ${a} (${topic.split(" ")[0]})`,
        licenseSpdx: "MIT",
        declaredCleanRoomTier: "permissive",
        items: [{ itemKind: "web_article", text: spans.map((x) => x.text).join("\n"), spans }],
        extractorUsed: "markdown",
        ssrfPolicyOk: true,
      });
      ingestTimes.push(performance.now() - t0);
      workDone += spans.length;
    }

    const queries = [
      "sqlite wal checkpoint",
      "bm25 reciprocal fusion",
      "tailscale cgnat pinning",
      "bitter lesson event log",
      "layout shift tabular numbers",
    ];

    // Warmup
    for (const q of queries) {
      await hub.search(OWNER, { query: q, scopes: ["research/global", "project/alpha"] });
    }

    const runMedians: number[] = [];
    const allSearchSamples: number[] = [];
    for (let round = 0; round < 15; round++) {
      const roundSamples: number[] = [];
      for (const q of queries) {
        const t0 = performance.now();
        const res = await hub.search(OWNER, {
          query: q,
          scopes: ["research/global", "project/alpha"],
          limit: 10,
        });
        const dt = performance.now() - t0;
        if (res.hits.length === 0) errorCount++;
        roundSamples.push(dt);
        allSearchSamples.push(dt);
        workDone += res.hits.length;
      }
      runMedians.push(median(roundSamples));
    }

    // Measure HTTP asset wire bytes
    const tokenStore = new TokenPolicyStore();
    const token = "bench-owner-token-0123456789abcdef";
    tokenStore.register(token, OWNER);
    const srv = await startStudioHttpServer({ hub, tokenStore, host: "127.0.0.1", port: 0 });
    let totalAssetWireBytes = 0;
    let totalApiWireBytes = 0;
    let htmlEncoding = "identity";
    try {
      const paths = ["/", "/styles.css", "/app.js", "/theme-init.js"];
      const seen = new Set(paths);
      while (paths.length > 0) {
        const p = paths.shift()!;
        const r = await rawHttpWireBytes("127.0.0.1", srv.port, p);
        totalAssetWireBytes += r.wireBytes;
        if (p === "/") htmlEncoding = r.encoding;
        if (r.status !== 200) errorCount++;
        if (p.endsWith(".js") && p !== "/theme-init.js") {
          for (const m of r.decodedText.matchAll(/from\s*["']\.\/(chunk-[A-Za-z0-9_-]+\.js)["']/g)) {
            const chunkPath = `/${m[1]!}`;
            if (!seen.has(chunkPath)) {
              seen.add(chunkPath);
              paths.push(chunkPath);
            }
          }
        }
      }
      const apiR = await rawHttpWireBytes("127.0.0.1", srv.port, "/api/artifacts?limit=50", {
        Authorization: `Bearer ${token}`,
      });
      totalApiWireBytes += apiR.wireBytes;
      if (apiR.status !== 200) errorCount++;
      const verifyFetch = await measureWire(`${srv.url}/api/health`);
      if (verifyFetch.status !== 200) errorCount++;
    } finally {
      await srv.close();
    }

    const dbBytes = statSync(dbPath).size;
    console.log(
      JSON.stringify(
        {
          errorCount,
          workDone,
          spansSeeded: totalArtifacts * 10,
          ingestP95Ms: Number(percentile95(ingestTimes).toFixed(3)),
          searchMedianMs: Number(median(runMedians).toFixed(3)),
          searchP95Ms: Number(percentile95(allSearchSamples).toFixed(3)),
          httpAssetWireBytes: totalAssetWireBytes,
          httpApiArtifactsWireBytes: totalApiWireBytes,
          totalInitialWireBytes: totalAssetWireBytes + totalApiWireBytes,
          htmlEncoding,
          dbBytes,
        },
        null,
        2,
      ),
    );
  } finally {
    await studioDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

void main();
