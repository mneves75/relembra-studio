import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { domainToASCII } from "node:url";
import { redactUrlsInText } from "./canonicalize.js";

export class SsrfBlockedError extends Error {
  override readonly name = "SsrfBlockedError";
}

export interface PinnedTarget {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  readonly pathAndQuery: string;
  readonly pinnedIp: string;
  readonly family: 4 | 6;
  readonly resolvedIps: readonly string[];
}

export interface ResolveOptions {
  readonly allowedPorts?: readonly number[] | undefined;
  readonly resolver?:
    | ((host: string) => Promise<readonly string[]> | readonly string[])
    | undefined;
  /** Test-only harness flag to allow exact 127.0.0.1 / ::1 + ephemeral ports against local HTTP fixtures. */
  readonly allowLoopbackForTests?: boolean | undefined;
}

export interface PinnedFetchOptions extends ResolveOptions {
  readonly maxRedirects?: number | undefined;
  /** Longest silence of the server. */
  readonly timeoutMs?: number | undefined;
  /** Longest whole fetch, redirects included. A slow drip of bytes never counts as silence. */
  readonly maxWallClockMs?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly customFetcher?:
    | ((target: PinnedTarget) => Promise<{
        readonly status: number;
        readonly headers: Readonly<Record<string, string>>;
        readonly body: Buffer;
      }>)
    | undefined;
}

export interface PinnedResponse {
  readonly target: PinnedTarget;
  readonly finalUrl: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

interface CidrV4 {
  readonly label: string;
  readonly net: number;
  readonly mask: number;
}

interface CidrV6 {
  readonly label: string;
  readonly net: bigint;
  readonly mask: bigint;
}

function makeCidrV4(cidr: string): CidrV4 {
  const [ipStr, prefixStr] = cidr.split("/");
  const prefix = Number(prefixStr);
  const ip = parseIPv4Number(ipStr as string);
  if (ip === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`invalid IPv4 CIDR: ${cidr}`);
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { label: cidr, net: (ip & mask) >>> 0, mask };
}

function makeCidrV6(cidr: string): CidrV6 {
  const [ipStr, prefixStr] = cidr.split("/");
  const prefix = Number(prefixStr);
  const ip = parseIPv6BigInt(ipStr as string);
  if (ip === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
    throw new Error(`invalid IPv6 CIDR: ${cidr}`);
  }
  const allOnes = (1n << 128n) - 1n;
  const hostMask = prefix === 128 ? 0n : (1n << BigInt(128 - prefix)) - 1n;
  const mask = allOnes ^ hostMask;
  return { label: cidr, net: ip & mask, mask };
}

export function parseIPv4Number(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

export function parseIPv6BigInt(raw: string): bigint | undefined {
  let addr = raw.trim();
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  if (addr === "" || addr.includes("%")) return undefined;

  // Handle trailing dotted IPv4 segment (e.g., ::ffff:127.0.0.1, 64:ff9b::100.64.0.42)
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const ipv4 = parseIPv4Number(addr.slice(lastColon + 1));
    if (ipv4 === undefined) return undefined;
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16);
    const lo = (ipv4 & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dbl = addr.split("::");
  if (dbl.length > 2) return undefined;
  const left = dbl[0] === "" ? [] : (dbl[0] as string).split(":");
  const right = dbl.length === 2 ? (dbl[1] === "" ? [] : (dbl[1] as string).split(":")) : [];

  if (dbl.length === 1) {
    if (left.length !== 8) return undefined;
  } else if (left.length + right.length >= 8) {
    return undefined;
  }

  const missing = dbl.length === 2 ? 8 - (left.length + right.length) : 0;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return undefined;

  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
    out = (out << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return out;
}

function formatIPv4(num: number): string {
  return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join(".");
}

const FORBIDDEN_IPV4_CIDRS: readonly CidrV4[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
].map(makeCidrV4);

const FORBIDDEN_IPV6_CIDRS: readonly CidrV6[] = [
  "::/128",
  "::1/128",
  "::/96",
  "::ffff:0:0:0/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001::/32",
  "2001:2::/48",
  "2001:10::/28",
  "2001:20::/28",
  "2001:db8::/32",
  "2002::/16",
  "3ffe::/16",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
].map(makeCidrV6);

const IPV6_MAPPED_NET = makeCidrV6("::ffff:0:0/96");
const IPV6_GLOBAL_UNICAST = makeCidrV6("2000::/3");

const FORBIDDEN_HOST_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".arpa",
  ".ts.net",
  ".lan",
  ".home",
] as const;

const OBSCURE_PART_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;

export function normalizeIdnaHost(rawHost: string): string {
  const cleaned = rawHost.trim().replace(/[.。\uff0e\uff61]+$/u, "");
  if (cleaned === "") throw new SsrfBlockedError("empty hostname");
  if (cleaned.includes(":")) {
    const bare = cleaned.startsWith("[") && cleaned.endsWith("]") ? cleaned.slice(1, -1) : cleaned;
    return bare.toLowerCase();
  }
  const ascii = domainToASCII(cleaned);
  if (ascii === "") {
    throw new SsrfBlockedError(`invalid IDNA hostname: ${rawHost}`);
  }
  return ascii.toLowerCase();
}

export function checkIpAllowed(
  rawIp: string,
  options?: { readonly allowLoopbackForTests?: boolean | undefined },
): { readonly ip: string; readonly family: 4 | 6 } {
  const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
  if (cleaned.includes("%")) {
    throw new SsrfBlockedError(`zone id forbidden in IP: ${rawIp}`);
  }
  const kind = isIP(cleaned);
  if (kind === 0) {
    throw new SsrfBlockedError(`invalid IP literal: ${rawIp}`);
  }

  if (kind === 6) {
    const v6 = parseIPv6BigInt(cleaned);
    if (v6 === undefined) throw new SsrfBlockedError(`invalid IPv6 literal: ${rawIp}`);

    if ((v6 & IPV6_MAPPED_NET.mask) === IPV6_MAPPED_NET.net) {
      const mappedV4 = Number(v6 & 0xffff_ffffn);
      const res = checkIpAllowed(formatIPv4(mappedV4), options);
      return { ip: res.ip, family: 4 };
    }

    if (options?.allowLoopbackForTests === true && v6 === 1n) {
      return { ip: "::1", family: 6 };
    }

    for (const cidr of FORBIDDEN_IPV6_CIDRS) {
      if ((v6 & cidr.mask) === cidr.net) {
        throw new SsrfBlockedError(`forbidden IPv6 range ${cidr.label}: ${cleaned}`);
      }
    }
    if ((v6 & IPV6_GLOBAL_UNICAST.mask) !== IPV6_GLOBAL_UNICAST.net) {
      throw new SsrfBlockedError(`non-global IPv6: ${cleaned}`);
    }
    return { ip: cleaned.toLowerCase(), family: 6 };
  }

  const v4 = parseIPv4Number(cleaned);
  if (v4 === undefined) throw new SsrfBlockedError(`invalid IPv4 literal: ${rawIp}`);
  if (options?.allowLoopbackForTests === true && v4 === 0x7f00_0001) {
    return { ip: "127.0.0.1", family: 4 };
  }
  for (const cidr of FORBIDDEN_IPV4_CIDRS) {
    if ((v4 & cidr.mask) >>> 0 === cidr.net) {
      throw new SsrfBlockedError(`forbidden IPv4 range ${cidr.label}: ${cleaned}`);
    }
  }
  return { ip: formatIPv4(v4), family: 4 };
}

function rejectObscureIpv4Host(host: string): void {
  if (host.startsWith("[") || host.includes(":")) return;
  const parts = host.split(".");
  const nonEmpty = parts.filter((p) => p !== "");
  if (nonEmpty.length > 0 && nonEmpty.every((p) => OBSCURE_PART_RE.test(p))) {
    if (
      parts.length !== 4 ||
      parts.some((p) => p.toLowerCase().startsWith("0x") || (p.length > 1 && p.startsWith("0")))
    ) {
      throw new SsrfBlockedError(`obscure numeric IPv4 host forbidden: ${host}`);
    }
  }
}

export function validateUrlSyntax(
  rawUrl: string,
  options?: ResolveOptions,
): {
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  readonly pathAndQuery: string;
} {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new SsrfBlockedError("empty URL forbidden");
  }
  for (let i = 0; i < rawUrl.length; i++) {
    const code = rawUrl.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new SsrfBlockedError("control characters in URL forbidden");
    }
  }
  if (rawUrl.includes("\\")) {
    throw new SsrfBlockedError("backslash in URL forbidden");
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(rawUrl);
  if (!schemeMatch) {
    const colon = rawUrl.indexOf(":");
    const badScheme = colon > 0 ? rawUrl.slice(0, colon) : "<empty>";
    throw new SsrfBlockedError(`scheme forbidden: ${badScheme}`);
  }
  const scheme = (schemeMatch[1] as string).toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new SsrfBlockedError(`scheme forbidden: ${scheme}`);
  }

  const afterProto = rawUrl.slice(schemeMatch[0].length);
  const authEnd = afterProto.search(/[/?#]/);
  const rawAuthority = authEnd === -1 ? afterProto : afterProto.slice(0, authEnd);
  if (rawAuthority === "") throw new SsrfBlockedError("missing hostname");
  if (rawAuthority.includes("@")) {
    throw new SsrfBlockedError("userinfo/@ in URL authority forbidden");
  }
  if (rawAuthority.includes("%")) {
    throw new SsrfBlockedError("percent/zone-id in authority forbidden");
  }

  // Extract raw hostname and validate port strictly BEFORE WHATWG URL normalizations.
  let rawHost = rawAuthority;
  let explicitPort: number | undefined;
  if (rawAuthority.startsWith("[")) {
    const closeBracket = rawAuthority.indexOf("]");
    if (closeBracket === -1)
      throw new SsrfBlockedError(`malformed IPv6 authority: ${rawAuthority}`);
    rawHost = rawAuthority.slice(0, closeBracket + 1);
    const tail = rawAuthority.slice(closeBracket + 1);
    if (tail !== "") {
      if (!/^:\d+$/.test(tail)) {
        throw new SsrfBlockedError(`malformed port in URL: ${rawAuthority}`);
      }
      explicitPort = Number(tail.slice(1));
    }
  } else {
    const colon = rawAuthority.indexOf(":");
    if (colon !== -1) {
      rawHost = rawAuthority.slice(0, colon);
      const portStr = rawAuthority.slice(colon + 1);
      if (!/^\d+$/.test(portStr)) {
        throw new SsrfBlockedError(`malformed port in URL: ${rawAuthority}`);
      }
      explicitPort = Number(portStr);
    }
  }

  const host = normalizeIdnaHost(rawHost);
  rejectObscureIpv4Host(host);

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`malformed URL: ${rawUrl}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new SsrfBlockedError("userinfo in URL forbidden");
  }

  const isLiteral = isIP(host) !== 0;
  if (isLiteral) {
    checkIpAllowed(host, options);
  } else {
    if (host === "localhost" || !host.includes(".")) {
      throw new SsrfBlockedError(`single-label or localhost hostname forbidden: ${host}`);
    }
    if (FORBIDDEN_HOST_SUFFIXES.some((suf) => host.endsWith(suf))) {
      throw new SsrfBlockedError(`internal domain suffix forbidden: ${host}`);
    }
  }

  const port = explicitPort ?? (scheme === "https" ? 443 : 80);
  const allowedPorts = options?.allowedPorts ?? [80, 443];
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || !allowedPorts.includes(port)) {
    throw new SsrfBlockedError(`port ${port} not in allowed ports ${allowedPorts.join(",")}`);
  }

  const path = parsed.pathname || "/";
  const pathAndQuery = `${path}${parsed.search}`;
  return { scheme, host, port, pathAndQuery };
}

async function defaultSystemResolve(host: string): Promise<string[]> {
  const records = await dnsLookup(host, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

export async function resolveAndPin(
  rawUrl: string,
  options?: ResolveOptions,
): Promise<PinnedTarget> {
  const { scheme, host, port, pathAndQuery } = validateUrlSyntax(rawUrl, options);
  const isLiteral = isIP(host) !== 0;
  const rawIps = isLiteral
    ? [host]
    : [...(await (options?.resolver ?? defaultSystemResolve)(host))];

  if (rawIps.length === 0) {
    throw new SsrfBlockedError(`DNS returned no records for ${host}`);
  }

  const checked: { readonly ip: string; readonly family: 4 | 6 }[] = [];
  for (const candidate of rawIps) {
    checked.push(checkIpAllowed(candidate, options));
  }

  const primary = checked[0] as { readonly ip: string; readonly family: 4 | 6 };
  return {
    scheme,
    host,
    port,
    pathAndQuery,
    pinnedIp: primary.ip,
    family: primary.family,
    resolvedIps: checked.map((c) => c.ip),
  };
}

const DEFAULT_FETCH_WALL_CLOCK_MS = 120_000;

function executePinnedHttpRequest(
  target: PinnedTarget,
  timeoutMs: number,
  maxBytes: number,
  deadline: AbortSignal,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<{
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const isV6Literal = isIP(target.host) === 6;
    const hostHeader =
      (target.scheme === "https" && target.port === 443) ||
      (target.scheme === "http" && target.port === 80)
        ? isV6Literal
          ? `[${target.host}]`
          : target.host
        : isV6Literal
          ? `[${target.host}]:${target.port}`
          : `${target.host}:${target.port}`;

    const reqOptions: https.RequestOptions = {
      hostname: target.host,
      port: target.port,
      path: target.pathAndQuery,
      method: "GET",
      timeout: timeoutMs,
      signal: deadline,
      family: target.family,
      lookup: (_hostname, _opts, cb) => {
        cb(null, target.pinnedIp, target.family);
      },
      ...(target.scheme === "https" && isIP(target.host) === 0 ? { servername: target.host } : {}),
      headers: {
        "User-Agent": "relembra-studio/0.1 (local clean-room fetcher)",
        Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
        ...extraHeaders,
        Host: hostHeader,
      },
    };

    const onResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let finished = false;
      res.on("data", (chunk: Buffer) => {
        if (finished) return;
        total += chunk.length;
        if (total > maxBytes) {
          finished = true;
          req.destroy();
          reject(new SsrfBlockedError(`response exceeds maxBytes (${maxBytes})`));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (finished) return;
        finished = true;
        const headersOut: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") headersOut[k.toLowerCase()] = v;
          else if (Array.isArray(v)) headersOut[k.toLowerCase()] = v.join(", ");
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: headersOut,
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", (err) => {
        if (!finished) {
          finished = true;
          reject(err);
        }
      });
    };

    const req =
      target.scheme === "https"
        ? https.request(reqOptions, onResponse)
        : http.request(reqOptions, onResponse);

    req.on("timeout", () => {
      req.destroy(new Error(`pinned fetch timeout after ${timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
}

export async function resolveAndPinFetch(
  rawUrl: string,
  options?: PinnedFetchOptions,
): Promise<PinnedResponse> {
  const maxRedirects = options?.maxRedirects ?? 5;
  const timeoutMs = options?.timeoutMs ?? 20_000;
  const maxBytes = options?.maxBytes ?? 16 * 1024 * 1024;
  const maxWallClockMs = options?.maxWallClockMs ?? DEFAULT_FETCH_WALL_CLOCK_MS;
  const deadline = AbortSignal.timeout(maxWallClockMs);
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const target = await resolveAndPin(currentUrl, options);
    const res = options?.customFetcher
      ? await options.customFetcher(target)
      : await executePinnedHttpRequest(
          target,
          timeoutMs,
          maxBytes,
          deadline,
          options?.headers,
        ).catch((err: unknown) => {
          if (!deadline.aborted) throw err;
          throw new Error(`pinned fetch exceeded ${maxWallClockMs}ms`);
        });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers["location"];
      if (!location) {
        throw new SsrfBlockedError("redirect without Location header");
      }
      if (hop === maxRedirects) {
        throw new SsrfBlockedError("too many redirects");
      }
      const hostFmt = isIP(target.host) === 6 ? `[${target.host}]` : target.host;
      currentUrl = new URL(
        location,
        `${target.scheme}://${hostFmt}:${target.port}${target.pathAndQuery}`,
      ).href;
      continue;
    }

    const hostFmt = isIP(target.host) === 6 ? `[${target.host}]` : target.host;
    const finalUrl = `${target.scheme}://${hostFmt}${
      (target.scheme === "https" && target.port === 443) ||
      (target.scheme === "http" && target.port === 80)
        ? ""
        : `:${target.port}`
    }${target.pathAndQuery}`;

    return {
      target,
      finalUrl,
      status: res.status,
      headers: res.headers,
      body: res.body,
    };
  }

  throw new SsrfBlockedError("redirect loop");
}

export interface SsrfProxyOptions extends ResolveOptions {
  readonly maxTunnelBytes?: number | undefined;
  readonly tunnelTimeoutMs?: number | undefined;
  readonly tunnelMaxWallClockMs?: number | undefined;
  readonly maxConcurrentTunnels?: number | undefined;
}

export interface SsrfProxyHandle {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

const DEFAULT_MAX_TUNNEL_BYTES = 32 * 1024 * 1024;
const DEFAULT_TUNNEL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_TUNNELS = 16;

/**
 * Local loopback HTTP/CONNECT egress proxy enforcing atomic IP pinning on subprocess network
 * connections (`git`, `yt-dlp`) so redirects or DNS rebinding cannot pivot into Tailnet/private IPs.
 */
export async function startSsrfPinningProxy(options?: SsrfProxyOptions): Promise<SsrfProxyHandle> {
  const maxTunnelBytes = options?.maxTunnelBytes ?? DEFAULT_MAX_TUNNEL_BYTES;
  const tunnelTimeoutMs = options?.tunnelTimeoutMs ?? DEFAULT_TUNNEL_TIMEOUT_MS;
  const tunnelMaxWallClockMs = options?.tunnelMaxWallClockMs ?? tunnelTimeoutMs;
  const maxConcurrentTunnels = options?.maxConcurrentTunnels ?? DEFAULT_MAX_CONCURRENT_TUNNELS;
  const activeSockets = new Set<Socket>();
  let activeTunnels = 0;

  const proxyServer = http.createServer(async (req, res) => {
    try {
      const targetUrl = req.url ?? "";
      if (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://")) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("blocked non-http proxy target");
        return;
      }
      const fetched = await resolveAndPinFetch(targetUrl, options);
      res.writeHead(fetched.status, fetched.headers);
      res.end(fetched.body);
    } catch (err) {
      const code = err instanceof SsrfBlockedError ? 403 : 502;
      const msg = err instanceof Error ? redactUrlsInText(err.message) : "proxy error";
      res.writeHead(code, { "Content-Type": "text/plain" });
      res.end(msg);
    }
  });

  proxyServer.on("connect", (req, clientSocket, head) => {
    if (activeTunnels >= maxConcurrentTunnels) {
      try {
        clientSocket.end("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      } catch {
        clientSocket.destroy();
      }
      return;
    }

    const rawTarget = (req.url ?? "").trim();
    const lastColon = rawTarget.lastIndexOf(":");
    const hostPart =
      lastColon > 0 ? rawTarget.slice(0, lastColon).replace(/^\[|\]$/g, "") : rawTarget;
    const portNum = lastColon > 0 ? Number.parseInt(rawTarget.slice(lastColon + 1), 10) : 443;
    const scheme = portNum === 80 ? "http" : "https";

    activeTunnels += 1;
    let decremented = false;
    const releaseTunnel = () => {
      if (!decremented) {
        decremented = true;
        activeTunnels = Math.max(0, activeTunnels - 1);
      }
    };

    activeSockets.add(clientSocket as Socket);
    clientSocket.on("close", () => {
      activeSockets.delete(clientSocket as Socket);
      releaseTunnel();
    });

    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    void resolveAndPin(
      `${scheme}://${rawTarget.includes(":") && hostPart.includes(":") ? `[${hostPart}]` : hostPart}:${portNum}/`,
      options,
    )
      .then((pinned) => {
        const upstream = netConnect({
          host: pinned.pinnedIp,
          port: pinned.port,
          family: pinned.family,
        });
        activeSockets.add(upstream);

        let transferredBytes = head.length;
        let terminated = false;
        const clearDeadline = () => {
          if (deadlineTimer !== undefined) {
            clearTimeout(deadlineTimer);
            deadlineTimer = undefined;
          }
        };
        const abortTunnel = (reason?: Error) => {
          if (terminated) return;
          terminated = true;
          clearDeadline();
          releaseTunnel();
          upstream.destroy(reason);
          clientSocket.destroy();
        };
        const accountBytes = (chunkLen: number) => {
          transferredBytes += chunkLen;
          if (transferredBytes > maxTunnelBytes) {
            abortTunnel(new Error("proxy tunnel transfer budget exceeded"));
          }
        };

        upstream.on("close", () => {
          activeSockets.delete(upstream);
          clearDeadline();
        });
        clientSocket.on("close", clearDeadline);

        deadlineTimer = setTimeout(
          () => abortTunnel(new Error("proxy tunnel wall-clock deadline exceeded")),
          tunnelMaxWallClockMs,
        );
        deadlineTimer.unref?.();

        upstream.setTimeout(tunnelTimeoutMs, () => abortTunnel());
        (clientSocket as Socket).setTimeout?.(tunnelTimeoutMs, () => abortTunnel());

        upstream.once("connect", () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (transferredBytes > maxTunnelBytes) {
            abortTunnel(new Error("proxy tunnel transfer budget exceeded"));
            return;
          }
          if (head.length > 0) upstream.write(head);
          clientSocket.on("data", (chunk) => accountBytes(chunk.length));
          upstream.on("data", (chunk) => accountBytes(chunk.length));
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on("error", () => abortTunnel());
        clientSocket.on("error", () => abortTunnel());
      })
      .catch((err) => {
        releaseTunnel();
        const statusLine =
          err instanceof SsrfBlockedError
            ? "HTTP/1.1 403 SSRF Blocked\r\n\r\n"
            : "HTTP/1.1 502 Bad Gateway\r\n\r\n";
        try {
          clientSocket.end(statusLine);
        } catch {
          clientSocket.destroy();
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(0, "127.0.0.1", () => {
      proxyServer.off("error", reject);
      resolve();
    });
  });

  const addr = proxyServer.address();
  const port = addr && typeof addr !== "string" ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    async close() {
      for (const sock of activeSockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    },
  };
}
