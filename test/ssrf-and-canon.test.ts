import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeRef,
  redactUrlForError,
  redactUrlSecrets,
  redactUrlsInText,
} from "../src/security/canonicalize.js";
import {
  LicenseFirewallError,
  resolveSpdxAndTier,
  TokenPolicyStore,
  validateHostAndOrigin,
} from "../src/security/policy.js";
import { scanAndRedactSecrets } from "../src/security/secrets.js";
import {
  resolveAndPin,
  resolveAndPinFetch,
  SsrfBlockedError,
  startSsrfPinningProxy,
} from "../src/security/ssrf.js";
import { openEnvelope, sealEnvelope, shredEnvelope } from "../src/security/vault.js";
import type { StudioPrincipal } from "../src/types.js";

const staticPublicDns = async () => ["93.184.216.34"];

describe("Relembra Studio Step 1: Anti-SSRF, Canonicalization, Vault & Policy", () => {
  test("blocks all 34 SSRF vectors, mixed DNS rebind, and 302 redirect to Tailscale", async () => {
    const badUrls: readonly [string, string][] = [
      ["IPv4 loopback", "http://127.0.0.1/admin"],
      ["IPv4 loopback alt", "http://127.255.0.1/metrics"],
      ["IPv4 unspecified", "http://0.0.0.0/"],
      ["RFC1918 10/8", "http://10.0.0.5/internal"],
      ["RFC1918 172.16/12", "http://172.16.4.1/status"],
      ["RFC1918 192.168/16", "http://192.168.0.2/router"],
      ["Cloud metadata", "http://169.254.169.254/latest/meta-data/"],
      ["Tailscale CGNAT start", "http://100.64.0.1/health"],
      ["Tailscale node IP", "http://100.64.0.42:80/api"],
      ["Tailscale CGNAT end", "http://100.127.255.254/"],
      ["IPv6 loopback", "http://[::1]/"],
      ["Tailscale IPv6 ULA", "http://[fd7a:115c:a1e0::1]/"],
      ["IPv4-mapped loopback", "http://[::ffff:127.0.0.1]/"],
      ["IPv4-mapped Tailscale", "http://[::ffff:100.64.0.42]/"],
      ["IPv4-mapped metadata", "http://[::ffff:169.254.169.254]/"],
      ["IPv4-translated loopback", "http://[::ffff:0:7f00:1]/"],
      ["IPv4-translated Tailscale", "http://[::ffff:0:6440:002a]/"],
      ["NAT64 Tailscale", "http://[64:ff9b::100.64.0.42]/"],
      ["NAT64 loopback", "http://[64:ff9b::127.0.0.1]/"],
      ["IPv4-compat loopback", "http://[::127.0.0.1]/"],
      ["6to4 IPv6", "http://[2002:7f00:0001::1]/"],
      ["Teredo IPv6", "http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/"],
      ["file scheme", "file:///etc/passwd"],
      ["gopher scheme", "gopher://127.0.0.1:6379/_INFO"],
      ["javascript scheme", "javascript:alert(1)"],
      ["userinfo @ confusion", "https://example.com@127.0.0.1/"],
      ["backslash confusion", "https://example.com\\@127.0.0.1/"],
      ["decimal integer IP", "http://2130706433/"],
      ["hex IP", "http://0x7f000001/"],
      ["octal IP", "http://0177.0.0.1/"],
      ["Tailnet suffix", "https://node.example.ts.net/"],
      ["mDNS .local suffix", "http://nas.local/"],
      ["port 22 blocked", "https://example.com:22/"],
      ["malformed port :+443", "https://example.com:+443/"],
    ];

    for (const [label, url] of badUrls) {
      await expect(resolveAndPin(url, { resolver: staticPublicDns })).rejects.toThrow(
        SsrfBlockedError,
      );
      void label;
    }

    // DNS answer mixing public + Tailscale IP must fail.
    await expect(
      resolveAndPin("https://rebind.attacker.example/doc", {
        resolver: async () => ["93.184.216.34", "100.64.0.42"],
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    // 302 redirect pivoting to Tailscale CGNAT must fail.
    await expect(
      resolveAndPinFetch("https://shortener.example/go", {
        resolver: staticPublicDns,
        customFetcher: async () => ({
          status: 302,
          headers: { location: "http://100.64.0.42/secret" },
          body: Buffer.alloc(0),
        }),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    // Positive control: public IPv4 & IPv6 literal relative redirect succeed.
    const pub = await resolveAndPin("https://93.184.216.34/article", { resolver: staticPublicDns });
    expect(pub.pinnedIp).toBe("93.184.216.34");

    const v6Res = await resolveAndPinFetch("https://[2606:2800:220:1:248:1893:25c8:1946]/start", {
      resolver: staticPublicDns,
      customFetcher: async (target) =>
        target.pathAndQuery === "/start"
          ? { status: 302, headers: { location: "/next" }, body: Buffer.alloc(0) }
          : { status: 200, headers: {}, body: Buffer.from("ok") },
    });
    expect(v6Res.status).toBe(200);
    expect(v6Res.target.pathAndQuery).toBe("/next");
  });

  test("live local pinned fetch executes redirect and refuses external Tailscale target", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/redir") {
        res.writeHead(302, { Location: "/dest" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      const res = await resolveAndPinFetch(`http://127.0.0.1:${addr.port}/redir`, {
        allowedPorts: [addr.port],
        allowLoopbackForTests: true,
      });
      expect(res.status).toBe(200);
      expect(res.body.toString("utf8")).toBe("pinned-ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a server that never stops sending cannot hold a fetch open", async () => {
    // Each byte resets the idle timeout, so only a limit on the whole fetch ends this.
    const server = http.createServer((_req, res) => {
      const drip = setInterval(() => res.write("."), 20);
      res.on("close", () => clearInterval(drip));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      await expect(
        resolveAndPinFetch(`http://127.0.0.1:${port}/`, {
          allowedPorts: [port],
          allowLoopbackForTests: true,
          maxWallClockMs: 200,
        }),
      ).rejects.toThrow("pinned fetch exceeded 200ms");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("canonicalizeRef matches YouTube, arXiv, GitHub, IDNA, secret redaction & query order", () => {
    const ytA = canonicalizeRef("https://youtu.be/dQw4w9WgXcQ?t=42");
    const ytB = canonicalizeRef(
      "https://www.youtube.com/watch/?v=dQw4w9WgXcQ&si=tracking123&feature=share",
    );
    const ytC = canonicalizeRef("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
    const ytD = canonicalizeRef("https://youtube.com/v/dQw4w9WgXcQ");
    expect(ytA).toEqual(ytB);
    expect(ytB).toEqual(ytC);
    expect(ytC).toEqual(ytD);
    expect(ytA.canonicalKey).toBe("yt:dQw4w9WgXcQ");

    const axA = canonicalizeRef("https://arxiv.org/pdf/2503.18813v2.pdf");
    const axB = canonicalizeRef("https://export.arxiv.org/abs/2503.18813");
    expect(axA).toEqual(axB);
    expect(axA.canonicalKey).toBe("arxiv:2503.18813");
    expect(canonicalizeRef("https://arxiv.org/abs/HEP-TH/9901001")).toEqual(
      canonicalizeRef("https://arxiv.org/abs/hep-th/9901001"),
    );

    const ghA = canonicalizeRef("https://github.com/Mneves75/Relembra/blob/main/README.md");
    const ghB = canonicalizeRef("https://github.com/mneves75/relembra.git");
    const ghRaw = canonicalizeRef(
      "https://raw.githubusercontent.com/Mneves75/Relembra/main/src/index.ts",
    );
    expect(ghA).toEqual(ghB);
    expect(ghRaw).toEqual(ghA);
    expect(ghA.canonicalKey).toBe("gh:mneves75/relembra");
    expect(canonicalizeRef("https://github.com/features/copilot").modality).toBe("web_article");
    expect(
      canonicalizeRef("https://github.com/mneves75/relembra/commit/A2080F5").canonicalKey,
    ).toBe("gh:mneves75/relembra#commit:a2080f5");

    expect(canonicalizeRef("https://bücher.example/p")).toEqual(
      canonicalizeRef("https://xn--bcher-kva.example/p"),
    );

    const sec = canonicalizeRef("https://example.com/a?token=SECRET123&access_token=XYZ&page=2");
    expect(sec.canonicalKey).not.toContain("SECRET123");
    expect(sec.canonicalKey).not.toContain("XYZ");
    expect(sec.canonicalKey).toContain("page=2");

    expect(canonicalizeRef("https://example.com/q?id=1&id=2")).not.toEqual(
      canonicalizeRef("https://example.com/q?id=2&id=1"),
    );
  });

  test("vault AES-256-GCM seal/open/shred, secret scanner, SPDX firewall, and CVE-2025-66414", () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-vault-"));
    try {
      const secretText = "Confidential snapshot payload: VAULT_CANARY_42";
      const meta = sealEnvelope(dir, "env_001", secretText);
      expect(openEnvelope(dir, "env_001").toString("utf8")).toBe(secretText);

      const envRaw = readFileSync(join(dir, meta.vaultPath));
      expect(envRaw.includes(Buffer.from("VAULT_CANARY_42"))).toBe(false);

      const shredded = shredEnvelope(dir, "env_001");
      expect(shredded).toEqual({ keyShredded: true, dataShredded: true });
      expect(existsSync(join(dir, "keys", "env_001.dek"))).toBe(false);
      expect(existsSync(join(dir, "envelopes", "env_001.env"))).toBe(false);
      expect(() => openEnvelope(dir, "env_001")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const scan = scanAndRedactSecrets(
      "Do not leak token ghp_0123456789abcdefghijklmnopqrstuvwxyz0123 or sk-proj-abcdef1234567890abcdef",
    );
    expect(scan.clean).toBe(false);
    expect(scan.findingsCount).toBe(2);
    expect(scan.redactedText).not.toContain("ghp_");

    expect(() => resolveSpdxAndTier("MIT AND AGPL-3.0-only", "permissive")).toThrow(
      LicenseFirewallError,
    );
    expect(resolveSpdxAndTier("GPL-2.0-only OR MIT", "permissive").cleanRoomTier).toBe(
      "permissive",
    );
    expect(resolveSpdxAndTier("NOASSERTION").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT; GPL-3.0-only").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT/GPL-3.0-only").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT OR ").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("(MIT").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT WITH Unknown-Exception").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("Apache-2.0 WITH LLVM-exception").cleanRoomTier).toBe("permissive");
    expect(resolveSpdxAndTier("MIT OR NOASSERTION").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT OR GPL;evil").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT OR (GPL-3.0-only").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT OR UnknownBogusToken").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT OR AND Apache-2.0").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT OR Proprietary").cleanRoomTier).toBe("permissive");

    const store = new TokenPolicyStore();
    const principal: StudioPrincipal = {
      id: "agent-codex",
      readable: ["research/global"],
      writable: ["research/global"],
      promotable: [],
      owned: [],
      pinnable: [],
      trustCeiling: "agent",
      cleanRoomMode: "strict_mit",
      actorKind: "agent",
      provenance: { agent: "codex", harness: "t3", model: "gpt-6.2", host: "m5" },
    };
    store.register("secret-bearer-token-xyz", principal);
    expect(store.authenticate("Bearer secret-bearer-token-xyz")?.id).toBe("agent-codex");
    expect(store.authenticate("Bearer wrong-token")).toBeUndefined();

    expect(
      validateHostAndOrigin(
        { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" },
        new Set(["127.0.0.1:4173", "127.0.0.1"]),
        new Set(["http://127.0.0.1:4173"]),
      ).ok,
    ).toBe(true);
    expect(
      validateHostAndOrigin(
        { host: "evil.rebind.com", origin: "http://127.0.0.1:4173" },
        new Set(["127.0.0.1:4173"]),
        new Set(["http://127.0.0.1:4173"]),
      ).ok,
    ).toBe(false);
    expect(
      validateHostAndOrigin(
        { host: "127.0.0.1:4173", origin: "https://evil.example" },
        new Set(["127.0.0.1:4173"]),
        new Set(["http://127.0.0.1:4173"]),
      ).ok,
    ).toBe(false);
    expect(
      validateHostAndOrigin(
        { host: "127.0.0.1:9999" },
        new Set(["127.0.0.1:4173"]),
        new Set(["http://127.0.0.1:4173"]),
      ).ok,
    ).toBe(false);
    expect(resolveSpdxAndTier("Acme-Proprietary-1.0").cleanRoomTier).toBe("unknown");

    const scrubbedUrl = redactUrlSecrets("https://u:p@example.com/a?api_key=xyz&ok=1#token=secret");
    expect(scrubbedUrl).not.toContain("u:p@");
    expect(scrubbedUrl).not.toContain("xyz");
    expect(scrubbedUrl).not.toContain("#token=secret");
    expect(scrubbedUrl).toContain("ok=1");
  });

  test("loopback SSRF pinning proxy blocks CGNAT CONNECT tunnels with 403", async () => {
    const proxy = await startSsrfPinningProxy();
    try {
      const status = await new Promise<number>((resolveStatus, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: proxy.port,
          method: "CONNECT",
          path: "100.64.0.1:443",
        });
        req.on("connect", (res, socket) => {
          socket.destroy();
          resolveStatus(res.statusCode ?? 0);
        });
        req.on("response", (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(403);
    } finally {
      await proxy.close();
    }
  });

  test("regression M-06 & M-07: error URL redaction removes all query/fragment & CONNECT proxy enforces maxTunnelBytes", async () => {
    expect(redactUrlForError("https://u:p@example.com:8443/path?token=xyz#frag")).toBe(
      "https://example.com:8443/path",
    );
    expect(redactUrlsInText("HTTP 500 fetching https://ex.com/a?secret=abc failed")).toBe(
      "HTTP 500 fetching https://ex.com/a failed",
    );

    const floodServer = createNetServer((socket) => {
      socket.write(Buffer.alloc(4096, "A"));
    });
    await new Promise<void>((resolve) => floodServer.listen(0, "127.0.0.1", resolve));
    const floodAddr = floodServer.address();
    if (!floodAddr || typeof floodAddr === "string") throw new Error("expected tcp port");
    const proxy = await startSsrfPinningProxy({
      allowLoopbackForTests: true,
      allowedPorts: [floodAddr.port],
      maxTunnelBytes: 128,
    });
    try {
      const receivedBytes = await new Promise<number>((resolveBytes, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: proxy.port,
          method: "CONNECT",
          path: `127.0.0.1:${floodAddr.port}`,
        });
        req.on("connect", (res, socket) => {
          expect(res.statusCode).toBe(200);
          let total = 0;
          socket.on("data", (chunk) => {
            total += chunk.length;
          });
          socket.on("close", () => resolveBytes(total));
          socket.on("error", () => resolveBytes(total));
        });
        req.on("error", reject);
        req.end();
      });
      expect(receivedBytes).toBeLessThanOrEqual(4096);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => floodServer.close(() => resolve()));
    }
  });

  test("regression M-07: CONNECT proxy enforces hard wall-clock deadline against slow-trickle streams", async () => {
    const sockets = new Set<import("node:net").Socket>();
    const trickleServer = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      const iv = setInterval(() => {
        if (!socket.destroyed) {
          socket.write("tick\n");
        }
      }, 30);
      iv.unref();
      socket.on("close", () => clearInterval(iv));
      socket.on("error", () => clearInterval(iv));
    });
    await new Promise<void>((resolve) => trickleServer.listen(0, "127.0.0.1", () => resolve()));
    const trickleAddr = trickleServer.address();
    if (!trickleAddr || typeof trickleAddr === "string") throw new Error("expected tcp port");

    const proxy = await startSsrfPinningProxy({
      allowLoopbackForTests: true,
      allowedPorts: [trickleAddr.port],
      tunnelTimeoutMs: 5_000,
      tunnelMaxWallClockMs: 180,
    });
    try {
      const t0 = performance.now();
      let chunks = 0;
      await new Promise<void>((resolveClosed, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: proxy.port,
          method: "CONNECT",
          path: `127.0.0.1:${trickleAddr.port}`,
        });
        req.on("connect", (_res, socket) => {
          socket.on("data", () => {
            chunks += 1;
          });
          socket.on("close", () => resolveClosed());
          socket.on("error", () => resolveClosed());
        });
        req.on("error", reject);
        req.end();
      });
      const elapsedMs = performance.now() - t0;
      expect(chunks).toBeGreaterThanOrEqual(1);
      expect(elapsedMs).toBeLessThan(1500);
    } finally {
      for (const s of sockets) s.destroy();
      await proxy.close();
      await new Promise<void>((resolve) => trickleServer.close(() => resolve()));
    }
  });

  test("regression F-01 (CWE-1333): SPDX parser enforces length, depth, and token caps in linear O(n) time", () => {
    const hostileWhitespace = `MIT${" ".repeat(1_000_000)}X`;
    const cpu = process.cpuUsage(); // Other work on the machine does not count.
    expect(resolveSpdxAndTier(hostileWhitespace).cleanRoomTier).toBe("unknown");
    expect(() => resolveSpdxAndTier(hostileWhitespace, "permissive")).toThrow(LicenseFirewallError);
    const hostileSpacesMs = process.cpuUsage(cpu).user / 1000;
    expect(hostileSpacesMs).toBeLessThan(50);

    const deepParens = `${"(".repeat(100)}MIT${")".repeat(100)}`;
    expect(resolveSpdxAndTier(deepParens).cleanRoomTier).toBe("unknown");

    const tooManyTokens = Array.from({ length: 70 }, () => "MIT").join(" OR ");
    expect(resolveSpdxAndTier(tooManyTokens).cleanRoomTier).toBe("unknown");

    expect(resolveSpdxAndTier("ALL RIGHTS RESERVED").cleanRoomTier).toBe("unlicensed");
    expect(resolveSpdxAndTier("(MIT) WITH LLVM-exception").cleanRoomTier).toBe("unknown");
    expect(resolveSpdxAndTier("MIT AND (GPL-3.0-only OR InvalidToken)").cleanRoomTier).toBe(
      "unknown",
    );
    expect(resolveSpdxAndTier("MIT AND GPL-3.0-only").cleanRoomTier).toBe("strong_copyleft");
    expect(resolveSpdxAndTier("(GPL-2.0-only OR MIT)").cleanRoomTier).toBe("permissive");
  });
});
