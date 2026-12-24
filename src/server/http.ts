import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  MCP_PROTOCOL_VERSION,
  MemoryNotFoundError,
  OpConflictError,
  ScopeDeniedError,
} from "relembra";
import { IngestJobRunner, IngestRateLimitError } from "../connectors/runner.js";
import type { ConnectorRuntimeOptions } from "../connectors/types.js";
import type { StudioHub } from "../db/hub.js";
import { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import type { OrgDirectory } from "../org/directory.js";
import {
  ExternalFetchBlockedError,
  isStudioOwner,
  LicenseFirewallError,
  type TokenPolicyStore,
  validateHostAndOrigin,
} from "../security/policy.js";
import { sanitizeDiagnosticMessage } from "../security/secrets.js";
import { STUDIO_VERSION } from "../version.js";
import { createAssetSender } from "./assets.js";
import { dispatchRoute } from "./routes.js";
import { SseBroker } from "./sse.js";
import { applySecurityHeaders, sendJson } from "./wire.js";

const DEFAULT_ORG_REVALIDATE_MS = 2_000;
const EXTERNAL_CHANGE_CHECK_MS = 1_000;
const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "via",
] as const;

/** A fully qualified DNS name: no IP literals, no wildcards, no single-label hosts. */
const PUBLIC_HOSTNAME_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parsePublicOrigin(raw: string): { readonly origin: string; readonly host: string } {
  const invalid = new Error(
    'publicOrigin must be an exact lowercase https origin such as "https://brain.example.com"',
  );
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid;
  }
  if (
    url.protocol !== "https:" ||
    raw !== url.origin ||
    !PUBLIC_HOSTNAME_RE.test(url.hostname) ||
    url.hostname.endsWith(".localhost")
  ) {
    throw invalid;
  }
  return { origin: url.origin, host: url.host };
}

/** The built pages, also when the server itself runs from source. */
const UI_DIR = fileURLToPath(new URL("../../dist/ui", import.meta.url));

/** Everything the build writes to dist/ui. Pages carry their own CSS and JS. */
const STATIC_MIME: Readonly<Record<string, string>> = {
  "/index.html": "text/html; charset=utf-8",
  "/panels.js": "application/javascript; charset=utf-8",
  "/doc-inspector.js": "application/javascript; charset=utf-8",
  "/doc-inspector.css": "text/css; charset=utf-8",
  "/manual.html": "text/html; charset=utf-8",
  "/i18n-en.js": "application/javascript; charset=utf-8",
  "/manual-en.js": "application/javascript; charset=utf-8",
};

function errorStatus(err: unknown): number {
  if (
    err instanceof ScopeDeniedError ||
    err instanceof LicenseFirewallError ||
    err instanceof ExternalFetchBlockedError
  )
    return 403;
  if (err instanceof IngestRateLimitError) return 429;
  if (err instanceof OpConflictError) return 409;
  if (err instanceof MemoryNotFoundError) return 404;
  if (err instanceof RangeError || err instanceof TypeError) return 400;
  if (err && typeof err === "object" && "statusCode" in err && typeof err.statusCode === "number")
    return err.statusCode;
  return 500;
}

export interface StudioHttpServerOptions {
  readonly hub: StudioHub;
  readonly tokenStore: TokenPolicyStore;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly connectorRuntime?: ConnectorRuntimeOptions | undefined;
  /** Company mode: per-person bearer tokens are resolved against this member directory. */
  readonly orgDirectory?: OrgDirectory | undefined;
  /** How often open member streams are re-checked against the directory, in milliseconds. */
  readonly orgRevalidateMs?: number | undefined;
  /**
   * Exact https origin of a TLS reverse proxy in front of this loopback server. Requests that
   * carry its Host are served to directory members only: owner and agent tokens and browser
   * launch codes keep working on loopback and are refused there.
   */
  readonly publicOrigin?: string | undefined;
  /**
   * Also serve the web console and manual on the public origin. Off by default. The console there
   * only works with member tokens: owner and agent tokens and launch codes stay loopback-only.
   */
  readonly publicUi?: boolean | undefined;
}

export interface StudioHttpServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly sse: SseBroker;
  readonly runner: IngestJobRunner;
  readonly dispatcher: StudioMcpDispatcher;
  issueLaunchCode(bearerToken: string, ttlMs?: number): string;
  close(): Promise<void>;
}

export async function startStudioHttpServer(
  options: StudioHttpServerOptions,
): Promise<StudioHttpServerHandle> {
  const bindHost = options.host ?? "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "::1" && bindHost !== "localhost") {
    throw new Error(`Refusing non-loopback HTTP bind host "${bindHost}" (CVE-2025-66414)`);
  }

  const publicSite =
    options.publicOrigin === undefined ? null : parsePublicOrigin(options.publicOrigin);
  if (options.publicUi === true && publicSite === null) {
    throw new Error("publicUi requires publicOrigin");
  }
  const servePublicUi = options.publicUi === true;
  const org = options.orgDirectory;

  // Member access can change at any time, from this process or from the CLI in another one, and
  // tokens expire on their own. Open streams are then re-resolved, so an offboarded member's
  // stream ends and a narrowed grant stops delivering events.
  const syncOrgAccess = (): void => {
    if (org && sse.clientCount() > 0) sse.revalidate();
  };
  const sse: SseBroker = new SseBroker({ beforePublish: syncOrgAccess });
  const orgTimer = org
    ? setInterval(syncOrgAccess, Math.max(10, options.orgRevalidateMs ?? DEFAULT_ORG_REVALIDATE_MS))
    : undefined;
  orgTimer?.unref();
  // Agents on stdio and the CLI write to the same database from other processes. SQLite counts
  // their commits, so an open page hears about them too.
  let seenVersion = options.hub.externalVersion();
  const externalTimer = setInterval(() => {
    if (sse.clientCount() === 0) return;
    const current = options.hub.externalVersion();
    if (current === seenVersion) return;
    seenVersion = current;
    sse.announce();
  }, EXTERNAL_CHANGE_CHECK_MS);
  externalTimer.unref();
  const launchCodes = new Map<
    string,
    { readonly bearerToken: string; readonly expiresAt: number }
  >();
  const pruneExpiredLaunchCodes = (now: number) => {
    for (const [k, entry] of launchCodes.entries()) {
      if (entry.expiresAt <= now) launchCodes.delete(k);
    }
  };
  const recordSecEventSafe = (entry: Parameters<StudioHub["recordSecurityEvent"]>[0]) => {
    try {
      options.hub.recordSecurityEvent(entry);
    } catch {
      // ignore audit failure on closed DB
    }
  };
  const issueLaunchCode = (bearerToken: string, ttlMs = 60_000): string => {
    const now = Date.now();
    pruneExpiredLaunchCodes(now);
    const code = randomBytes(24).toString("base64url");
    launchCodes.set(code, { bearerToken, expiresAt: now + Math.max(1_000, ttlMs) });
    recordSecEventSafe({
      actor: "owner",
      eventType: "launch_code_issued",
      outcome: "ok",
      detail: `ttl_ms=${Math.max(1_000, ttlMs)}`,
    });
    return code;
  };
  const redeemLaunchCode = (
    supplied: string,
    res: ServerResponse,
    reply: (status: number, body: unknown) => void,
  ) => {
    const now = Date.now();
    pruneExpiredLaunchCodes(now);
    const suppliedBuf = Buffer.from(supplied, "utf8");
    let matchedKey: string | null = null;
    for (const key of launchCodes.keys()) {
      const keyBuf = Buffer.from(key, "utf8");
      if (keyBuf.length === suppliedBuf.length && timingSafeEqual(keyBuf, suppliedBuf)) {
        matchedKey = key;
      }
    }
    const entry = matchedKey ? launchCodes.get(matchedKey) : undefined;
    if (matchedKey) launchCodes.delete(matchedKey);
    if (!entry || entry.expiresAt <= now) {
      recordSecEventSafe({
        actor: "anonymous",
        eventType: "launch_code_denied",
        outcome: "denied",
        detail: matchedKey ? "expired" : "invalid_or_replayed",
      });
      reply(404, { error: "launch_code_invalid_or_expired" });
      return;
    }
    recordSecEventSafe({
      actor: "owner",
      eventType: "launch_code_redeemed",
      outcome: "ok",
    });
    applySecurityHeaders(res);
    res.writeHead(302, {
      Location: `/#token=${encodeURIComponent(entry.bearerToken)}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    });
    res.end();
  };
  const runner = new IngestJobRunner({
    hub: options.hub,
    defaultRuntime: options.connectorRuntime,
    refreshPrincipal: org ? (submitter) => org.refresh(submitter) : undefined,
    onEvent(ev) {
      sse.publish({
        event: "upsert",
        scope: ev.scope,
        entityKind: ev.kind,
        data: { id: ev.id },
        ...(ev.kind === "job_upsert" ? { authorPrincipalId: ev.principalId } : {}),
      });
    },
  });
  const dispatcher = new StudioMcpDispatcher({ hub: options.hub, runner });

  let boundPort = options.port ?? 0;

  const getAllowedHostsAndOrigins = () => {
    const hosts = [
      `127.0.0.1:${boundPort}`,
      `localhost:${boundPort}`,
      `[::1]:${boundPort}`,
      ...(boundPort === 80 ? ["127.0.0.1", "localhost", "[::1]"] : []),
    ];
    const origins = [
      `http://127.0.0.1:${boundPort}`,
      `http://localhost:${boundPort}`,
      `http://[::1]:${boundPort}`,
      ...(boundPort === 80 ? ["http://127.0.0.1", "http://localhost", "http://[::1]"] : []),
    ];
    return { hosts, origins };
  };

  const sendAsset = createAssetSender(UI_DIR);
  const server = createServer(async (req, res) => {
    const replyJson = (
      status: number,
      body: unknown,
      extraHeaders?: Readonly<Record<string, string>>,
    ) => sendJson(req, res, status, body, extraHeaders);
    let ownerWrite = false;
    try {
      const rawHost = req.headers["host"];
      const viaPublic =
        publicSite !== null &&
        typeof rawHost === "string" &&
        rawHost.trim().toLowerCase() === publicSite.host;
      // The public Host pairs only with the public Origin, and loopback Hosts only with
      // loopback Origins, so neither side can vouch for the other.
      const { hosts, origins } = viaPublic
        ? { hosts: [publicSite.host], origins: [publicSite.origin] }
        : getAllowedHostsAndOrigins();
      const hostCheck = validateHostAndOrigin(req.headers, new Set(hosts), new Set(origins));
      if (!hostCheck.ok) {
        recordSecEventSafe({
          actor: "anonymous",
          eventType: "host_origin_denied",
          outcome: "denied",
          detail: hostCheck.reason,
        });
        replyJson(403, { error: "forbidden_host_or_origin", reason: hostCheck.reason });
        return;
      }
      // A proxy that rewrites Host to the upstream address would make remote traffic look local
      // and hand it the owner surface. Local clients never send forwarding headers, so refuse.
      if (
        publicSite !== null &&
        !viaPublic &&
        FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined)
      ) {
        recordSecEventSafe({
          actor: "anonymous",
          eventType: "host_origin_denied",
          outcome: "denied",
          detail: "forwarded_request_on_loopback_host",
        });
        replyJson(403, {
          error: "forwarded_request_on_loopback_host",
          message: "The reverse proxy must forward the public Host header unchanged.",
        });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
      const pathname = urlObj.pathname;

      // Serve static UI routes on /
      if (method === "GET" && (pathname === "/" || pathname in STATIC_MIME)) {
        if (viaPublic && !servePublicUi) {
          // Without the opt-in the public origin serves the API and MCP only.
          replyJson(404, { error: "not_found" });
          return;
        }
        const assetPath = pathname === "/" ? "/index.html" : pathname;
        applySecurityHeaders(res);
        if (!sendAsset(req, res, assetPath, STATIC_MIME[assetPath] ?? "application/octet-stream")) {
          replyJson(404, { error: "not_found" });
        }
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        replyJson(200, {
          ok: true,
          service: "relembra-studio",
          version: STUDIO_VERSION,
          protocolVersion: MCP_PROTOCOL_VERSION,
        });
        return;
      }

      if (method === "GET" && pathname === "/auth/launch") {
        if (viaPublic) {
          // Launch codes carry the owner token; they are never redeemable through the proxy.
          replyJson(404, { error: "not_found" });
          return;
        }
        redeemLaunchCode(urlObj.searchParams.get("code") ?? "", res, replyJson);
        return;
      }

      // Authenticate all API, MCP, and ticket requests via CSPRNG Bearer token. Owner and agent
      // tokens are static; member tokens are resolved against the directory on every request.
      const authorization = req.headers["authorization"];
      const staticPrincipal = options.tokenStore.authenticate(authorization);
      if (staticPrincipal && viaPublic) {
        recordSecEventSafe({
          actor: staticPrincipal.id,
          eventType: "local_credential_on_public_origin",
          outcome: "denied",
          detail: `${method} ${pathname}`,
        });
        replyJson(403, {
          error: "local_credential_on_public_origin",
          message: "Owner and agent tokens are accepted on loopback only.",
        });
        return;
      }
      const principal = staticPrincipal ?? org?.authenticate(authorization);
      if (!principal) {
        recordSecEventSafe({
          actor: "anonymous",
          eventType: "auth_denied",
          outcome: "denied",
          detail: `${method} ${pathname}`,
        });
        applySecurityHeaders(res);
        res.writeHead(401, {
          "Content-Type": "application/json; charset=utf-8",
          "WWW-Authenticate": 'Bearer realm="relembra-studio"',
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      ownerWrite = method !== "GET" && isStudioOwner(principal);
      const replySnapshotJson = (load: () => unknown) => {
        // Taken before the read, so a write in between makes the page read again.
        const seq = sse.seqFor(principal);
        replyJson(200, load(), seq === undefined ? undefined : { "X-Event-Seq": seq });
      };

      await dispatchRoute(method, pathname, {
        req,
        res,
        params: urlObj.searchParams,
        hub: options.hub,
        principal,
        org,
        runner,
        sse,
        dispatcher,
        refresh: staticPrincipal
          ? undefined
          : () => org?.authenticate(authorization, { touchLastUsed: false }),
        reply: replyJson,
        snapshot: replySnapshotJson,
      });
    } catch (err) {
      // Purges and promotions commit in steps, so a failed write may have changed something.
      if (ownerWrite) sse.announce();
      const status = errorStatus(err);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const safeMessage = sanitizeDiagnosticMessage(rawMessage);
      replyJson(status, {
        error: err instanceof Error ? err.name : "server_error",
        message: safeMessage,
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(boundPort, bindHost, () => {
      server.off("error", reject);
      const addr = server.address();
      if (addr && typeof addr !== "string") boundPort = addr.port;
      resolve();
    });
  });

  return {
    url: `http://${bindHost}:${boundPort}`,
    host: bindHost,
    port: boundPort,
    sse,
    runner,
    dispatcher,
    issueLaunchCode,
    async close() {
      if (orgTimer) clearInterval(orgTimer);
      clearInterval(externalTimer);
      launchCodes.clear();
      sse.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runner.drain();
    },
  };
}
