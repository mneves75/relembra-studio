import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import {
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_VERSIONS,
  MemoryNotFoundError,
  OpConflictError,
  ScopeDeniedError,
} from "relembra";
import {
  ExternalFetchBlockedError,
  IngestJobRunner,
  IngestRateLimitError,
} from "../connectors/runner.js";
import type { ConnectorRuntimeOptions } from "../connectors/types.js";
import { cachedStmt } from "../db/database.js";
import type { StudioHub } from "../db/hub.js";
import { parseStrictIsoDateToMs } from "../docs/date.js";
import { listEvalRuns, runStudioEvalSuite } from "../eval/suite.js";
import { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import { STUDIO_TOOL_MANIFEST } from "../mcp/manifest.js";
import { ORG_MEMBER_PRINCIPAL_PREFIX, type OrgDirectory } from "../org/directory.js";
import {
  isStudioOwner,
  LicenseFirewallError,
  type TokenPolicyStore,
  validateHostAndOrigin,
} from "../security/policy.js";
import { sanitizeDiagnosticMessage } from "../security/secrets.js";
import type { EvalRunReport, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";
import { createAssetSender, encodingFor } from "./assets.js";
import { SseBroker } from "./sse.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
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

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
}

const WRITE_TOOLS = new Set(
  STUDIO_TOOL_MANIFEST.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name),
);
/** What a write tool can also do without writing. */
const READ_ACTIONS = new Set(["get", "list", "history", "diff", "list_drafts"]);

/** A refused call counts too, because an approval can fail after it has written. */
function mayWrite(body: unknown): boolean {
  const { method, params } = (body ?? {}) as {
    method?: unknown;
    params?: { name?: unknown; arguments?: { action?: unknown } | null };
  };
  return (
    method === "tools/call" &&
    WRITE_TOOLS.has(String(params?.name)) &&
    !READ_ACTIONS.has(String(params?.arguments?.action))
  );
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    if (err instanceof URIError) {
      throw new RangeError("invalid percent-encoding in URL path");
    }
    throw err;
  }
}

function segmentBetween(pathname: string, prefix: string, suffix = ""): string {
  return decodePathSegment(pathname.slice(prefix.length, pathname.length - suffix.length));
}

function trimmedString(body: Record<string, unknown>, key: string): string | undefined {
  const val = body[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed || undefined;
}

function requireOwner(principal: StudioPrincipal): void {
  if (!isStudioOwner(principal)) throw new ScopeDeniedError("own");
}

function memoryStats(hub: StudioHub, principal: StudioPrincipal) {
  if (principal.readable.length === 0) {
    return { liveMemories: 0, scopesCount: 0, scopes: [] };
  }
  const scopeRows = cachedStmt(
    hub.db,
    `SELECT scope, COUNT(*) AS count
     FROM memories
     WHERE status = 'live' AND scope IN (SELECT value FROM json_each(?))
     GROUP BY scope
     ORDER BY count DESC, scope ASC`,
  ).all(JSON.stringify(principal.readable)) as { scope: string; count: number }[];
  const liveMemories = scopeRows.reduce((acc, row) => acc + Number(row.count), 0);
  return {
    liveMemories,
    scopesCount: scopeRows.length,
    scopes: scopeRows.map((row) => ({ scope: row.scope, count: Number(row.count) })),
  };
}

function parseOptionalNonNegInt(body: Record<string, unknown>, key: string): number | undefined {
  if (!(key in body) || body[key] === undefined) return undefined;
  const val = body[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
    throw new RangeError(`${key} must be a non-negative integer`);
  }
  return val;
}

function parseRequiredPosInt(body: Record<string, unknown>, key: string): number {
  const val = body[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    throw new RangeError(`${key} must be a positive integer`);
  }
  return val;
}

function overview(hub: StudioHub, principal: StudioPrincipal) {
  const artifacts = hub.listArtifactSummaries(principal);
  const jobs = hub.listJobSummaries(principal);
  const active = jobs.filter(
    (j) => j.state === "queued" || j.state === "working" || j.state === "input_required",
  );
  const failed = jobs.filter((j) => j.state === "failed");
  const proposed = hub.listFactSummaries(principal);
  const openDraftsInfo = hub.getOpenDraftOverview(principal);
  const ownerRole = principal.actorKind === "human" && principal.trustCeiling === "owner";
  const fact = ownerRole ? proposed[0] : undefined;
  const draft = !fact && ownerRole ? openDraftsInfo.first : undefined;
  const job = fact || draft ? undefined : (failed[0] ?? active[0]);
  return {
    stats: memoryStats(hub, principal),
    total: artifacts.length,
    stale: artifacts.filter((a) => a.freshnessStatus !== "fresh").length,
    recent: artifacts
      .slice(0, 6)
      .map(({ id, title, canonicalKey, modality, scope, firstIngestedAt }) => ({
        id,
        title: title || canonicalKey,
        modality,
        scope,
        firstIngestedAt,
      })),
    active: active.length,
    failed: failed.length,
    proposed: proposed.length,
    ...(openDraftsInfo.count > 0 ? { openDrafts: openDraftsInfo.count } : {}),
    draft:
      draft &&
      ({
        itemId: draft.itemId,
        artifactId: draft.artifactId,
        scope: draft.scope,
        path: draft.path ?? draft.canonicalKey,
        title: draft.title,
      } as const),
    job: job && {
      scope: job.scope,
      submittedUrl: job.submittedUrl,
      modality: job.modality,
      state: job.state,
      progressPct: job.progressPct,
      errorCode: job.errorCode,
      errorDetail: job.errorDetail,
    },
    fact: fact && { scope: fact.scope, objectText: fact.objectText.slice(0, 141) },
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
  acceptEncoding?: string,
): void {
  applySecurityHeaders(res);
  const coding = acceptEncoding !== undefined ? encodingFor(acceptEncoding) : "identity";
  if (coding === null) {
    res.writeHead(406, {
      "Cache-Control": "no-store",
      Vary: "Accept-Encoding",
      ...extraHeaders,
    });
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const identityAllowed =
    acceptEncoding === undefined ||
    encodingFor(`${acceptEncoding}, br;q=0, gzip;q=0`) === "identity";
  let wire: Buffer = raw;
  let contentEncoding: "br" | "gzip" | undefined;
  if (coding === "br" && (raw.length >= 256 || !identityAllowed)) {
    const br = brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } });
    if (br.length < raw.length || !identityAllowed) {
      wire = br;
      contentEncoding = "br";
    }
  } else if (coding === "gzip" && (raw.length >= 256 || !identityAllowed)) {
    const gz = gzipSync(raw);
    if (gz.length < raw.length || !identityAllowed) {
      wire = gz;
      contentEncoding = "gzip";
    }
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Accept-Encoding",
    ...(contentEncoding ? { "Content-Encoding": contentEncoding } : {}),
    "Content-Length": String(wire.length),
    ...extraHeaders,
  });
  res.end(wire);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error("Request body exceeds 4 MiB limit"), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw === "") return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Expected JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw Object.assign(new Error("Malformed JSON request body"), { statusCode: 400 });
  }
}

export interface StudioHttpServerOptions {
  readonly hub: StudioHub;
  readonly tokenStore: TokenPolicyStore;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly connectorRuntime?: ConnectorRuntimeOptions | undefined;
  readonly evalHandlers?:
    | {
        readonly runEvalSuite: (
          hub: StudioHub,
          principal: StudioPrincipal,
        ) => Promise<EvalRunReport>;
        readonly listEvalRuns: (
          hub: StudioHub,
          limit?: number,
        ) => readonly Record<string, unknown>[];
      }
    | undefined;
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
    ) => sendJson(res, status, body, extraHeaders, req.headers["accept-encoding"]);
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
        const now = Date.now();
        pruneExpiredLaunchCodes(now);
        const supplied = urlObj.searchParams.get("code") ?? "";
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
          replyJson(404, { error: "launch_code_invalid_or_expired" });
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

      if (method === "POST" && pathname === "/mcp") {
        const headerProto = req.headers["mcp-protocol-version"];
        if (headerProto !== undefined) {
          const protoVal = Array.isArray(headerProto) ? headerProto[0] : headerProto;
          if (
            typeof protoVal !== "string" ||
            !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(protoVal)
          ) {
            replyJson(400, {
              error: "invalid_mcp_protocol_version",
              supported: MCP_SUPPORTED_VERSIONS,
            });
            return;
          }
        }
        const body = await readJsonBody(req);
        const rpcResp = await dispatcher.dispatch(body, principal);
        if (mayWrite(body)) sse.announce();
        if (rpcResp === null) {
          applySecurityHeaders(res);
          res.writeHead(202, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
          res.end();
          return;
        }
        replyJson(200, rpcResp, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        applySecurityHeaders(res);
        sse.subscribe(
          res,
          principal,
          options.hub,
          staticPrincipal
            ? undefined
            : () => org?.authenticate(authorization, { touchLastUsed: false }),
          urlObj.searchParams.get("view") === "signals" ? "signals" : "full",
        );
        return;
      }

      if (method === "GET" && pathname.startsWith("/tickets/")) {
        const ticketId = decodePathSegment(pathname.slice("/tickets/".length));
        const att = options.hub.consumeAttachmentTicket(principal, ticketId);
        if (!att) {
          replyJson(404, { error: "ticket_missing_or_consumed" });
          return;
        }
        applySecurityHeaders(res);
        res.writeHead(200, {
          "Content-Type": att.mime,
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="${att.filename.replace(/["\r\n]/g, "_")}"`,
          "Content-Length": att.bytes.length,
        });
        res.end(att.bytes);
        return;
      }

      if (method === "GET" && pathname === "/api/me") {
        // A member sees their own display name so the console can greet them; nothing else leaks.
        const member = principal.id.startsWith(ORG_MEMBER_PRINCIPAL_PREFIX)
          ? org?.getMember(principal.id.slice(ORG_MEMBER_PRINCIPAL_PREFIX.length))
          : undefined;
        replyJson(200, {
          id: principal.id,
          displayName: member?.displayName ?? null,
          actorKind: principal.actorKind,
          trustCeiling: principal.trustCeiling,
          cleanRoomMode: principal.cleanRoomMode,
          readable: principal.readable,
          writable: principal.writable,
          owned: principal.owned,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/overview") {
        replySnapshotJson(() => overview(options.hub, principal));
        return;
      }

      if (method === "GET" && pathname === "/api/inbox") {
        replySnapshotJson(() => ({
          jobs: options.hub.listJobSummaries(principal).map((job) => ({
            taskId: job.taskId,
            scope: job.scope,
            modality: job.modality,
            state: job.state,
            progressPct: job.progressPct,
            errorCode: job.errorCode,
            stage: job.stage,
          })),
          artifacts: options.hub.listArtifactSummaries(principal).map((item) => ({
            id: item.id,
            scope: item.scope,
            title: item.title,
            canonicalKey: item.canonicalKey,
            modality: item.modality,
            license: item.licenseSpdx || item.cleanRoomTier,
            freshnessStatus: item.freshnessStatus,
          })),
          drafts: options.hub.listDocumentDrafts(principal).map((d) => ({
            itemId: d.itemId,
            artifactId: d.artifactId,
            scope: d.scope,
            path: d.path ?? d.canonicalKey,
            title: d.title,
            draftRevision: d.draftRevision,
            basedOnRevision: d.basedOnRevision,
            currentHeadRevision: d.currentHeadRevision,
            staleBase: d.staleBase,
            proposedBy: d.proposedBy,
            whySaved: d.whySaved,
            addedLines: d.addedLines,
            removedLines: d.removedLines,
          })),
        }));
        return;
      }

      if (method === "GET" && pathname === "/api/docs") {
        const scope = urlObj.searchParams.get("scope") ?? undefined;
        const prefix = urlObj.searchParams.get("prefix") ?? undefined;
        const limit = Number.parseInt(urlObj.searchParams.get("limit") ?? "100", 10);
        replySnapshotJson(() => ({
          documents: options.hub.listLivingDocuments(principal, {
            scopes: scope ? [scope] : undefined,
            prefix,
            limit: Number.isFinite(limit) ? limit : 100,
          }),
        }));
        return;
      }

      if (
        method === "GET" &&
        pathname.startsWith("/api/artifacts/") &&
        pathname.endsWith("/revisions")
      ) {
        const artifactId = segmentBetween(pathname, "/api/artifacts/", "/revisions");
        replySnapshotJson(() => options.hub.listArtifactRevisions(principal, { artifactId }));
        return;
      }

      if (
        method === "GET" &&
        pathname.startsWith("/api/artifacts/") &&
        pathname.endsWith("/diff")
      ) {
        const artifactId = segmentBetween(pathname, "/api/artifacts/", "/diff");
        const fromParam = urlObj.searchParams.get("from");
        const toParam = urlObj.searchParams.get("to");
        const draftItemId = urlObj.searchParams.get("draftItemId") ?? undefined;
        let fromRevision: number | undefined;
        if (fromParam !== null && fromParam !== "") {
          if (!/^\d+$/.test(fromParam)) {
            replyJson(400, { error: "invalid_from_revision" });
            return;
          }
          fromRevision = Number.parseInt(fromParam, 10);
        }
        let toRevision: number | undefined;
        if (toParam !== null && toParam !== "") {
          if (!/^\d+$/.test(toParam) || Number.parseInt(toParam, 10) < 1) {
            replyJson(400, { error: "invalid_to_revision" });
            return;
          }
          toRevision = Number.parseInt(toParam, 10);
        }
        replyJson(200, {
          diff: options.hub.diffArtifactRevisions(
            principal,
            { artifactId },
            { fromRevision, toRevision, draftItemId },
          ),
        });
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/artifacts/") &&
        pathname.endsWith("/rollback")
      ) {
        const artifactId = segmentBetween(pathname, "/api/artifacts/", "/rollback");
        const body = await readJsonBody(req);
        const out = options.hub.rollbackArtifactRevision(principal, {
          artifactId,
          toRevision: parseRequiredPosInt(body, "toRevision"),
          whySaved: String(body["whySaved"] ?? ""),
          expectedRevision: parseOptionalNonNegInt(body, "expectedRevision"),
          opId: trimmedString(body, "opId"),
        });
        sse.publish({
          event: "upsert",
          scope: out.artifact.scope,
          entityKind: "artifact_upsert",
          data: { id: out.artifact.id },
        });
        replyJson(200, out);
        return;
      }

      if (method === "GET" && pathname === "/api/drafts") {
        const scope = urlObj.searchParams.get("scope") ?? undefined;
        const artifactId = urlObj.searchParams.get("artifactId") ?? undefined;
        replySnapshotJson(() => ({
          drafts: options.hub.listDocumentDrafts(principal, {
            scopes: scope ? [scope] : undefined,
            artifactId,
          }),
        }));
        return;
      }

      if (method === "POST" && pathname === "/api/drafts") {
        const body = await readJsonBody(req);
        if (body["docPath"] !== undefined && typeof body["docPath"] !== "string") {
          throw new RangeError("docPath must be a string");
        }
        const reqScope = String(body["scope"] ?? principal.writable[0] ?? "research/global");
        const opId = String(
          body["opId"] ?? `webdraft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        );
        const out = options.hub.proposeDocumentDraft(principal, {
          scope: reqScope,
          docPath: String(body["docPath"] ?? ""),
          title: trimmedString(body, "title"),
          text: typeof body["text"] === "string" ? body["text"] : "",
          whySaved: String(body["whySaved"] ?? ""),
          expectedRevision: parseOptionalNonNegInt(body, "expectedRevision"),
          taskContext: trimmedString(body, "taskContext"),
          tags: Array.isArray(body["tags"]) ? (body["tags"] as string[]) : undefined,
          opId,
        });
        sse.publish({
          event: "upsert",
          scope: out.artifact.scope,
          entityKind: "draft",
          data: { id: out.draft.itemId, artifactId: out.artifact.id },
        });
        replyJson(201, out);
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/drafts/") &&
        pathname.endsWith("/publish")
      ) {
        const draftItemId = segmentBetween(pathname, "/api/drafts/", "/publish");
        const body = await readJsonBody(req);
        const out = options.hub.publishDocumentDraft(principal, {
          draftItemId,
          expectedRevision: parseOptionalNonNegInt(body, "expectedRevision"),
          force: body["force"] === true,
          whySaved: trimmedString(body, "whySaved"),
          opId: trimmedString(body, "opId"),
        });
        sse.publish({
          event: "upsert",
          scope: out.artifact.scope,
          entityKind: "artifact_upsert",
          data: { id: out.artifact.id },
        });
        sse.publish({
          event: "upsert",
          scope: out.artifact.scope,
          entityKind: "draft",
          data: { id: draftItemId, artifactId: out.artifact.id },
        });
        replyJson(200, out);
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/drafts/") &&
        pathname.endsWith("/discard")
      ) {
        const draftItemId = segmentBetween(pathname, "/api/drafts/", "/discard");
        const out = options.hub.discardDocumentDraft(principal, draftItemId);
        sse.publish({
          event: "upsert",
          scope: out.scope,
          entityKind: "draft",
          data: { id: draftItemId, artifactId: out.artifactId },
        });
        replyJson(200, out);
        return;
      }

      if (method === "GET" && pathname === "/api/artifacts") {
        const scope = urlObj.searchParams.get("scope");
        const limit = Number.parseInt(urlObj.searchParams.get("limit") ?? "100", 10);
        replySnapshotJson(() => ({
          artifacts: options.hub.listArtifacts(principal, {
            scopes: scope ? [scope] : undefined,
            limit: Number.isFinite(limit) ? limit : 100,
          }),
        }));
        return;
      }

      if (method === "POST" && pathname === "/api/ingest") {
        const body = await readJsonBody(req);
        if (body["docPath"] !== undefined) {
          if (typeof body["docPath"] !== "string" || body["docPath"].trim() === "") {
            throw new RangeError("docPath must be a non-empty string");
          }
        }
        const reqScope = String(body["scope"] ?? principal.writable[0] ?? "research/global");
        const opId = String(
          body["opId"] ?? `webop_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        );
        const docPath = trimmedString(body, "docPath");
        const expectedRevision = parseOptionalNonNegInt(body, "expectedRevision");
        if (body["asDraft"] !== undefined && typeof body["asDraft"] !== "boolean") {
          throw new RangeError("asDraft must be a boolean");
        }
        const occurredAt =
          body["occurredAt"] === undefined
            ? undefined
            : (() => {
                const raw = trimmedString(body, "occurredAt");
                if (!raw) throw new RangeError("occurredAt must be a non-empty string");
                parseStrictIsoDateToMs(raw);
                return raw;
              })();
        if (body["asDraft"] === true) {
          if (occurredAt !== undefined) {
            throw new RangeError("occurredAt cannot be combined with asDraft");
          }
          if (!docPath) {
            replyJson(400, {
              error: "RangeError",
              message: "docPath is required when proposing a draft",
            });
            return;
          }
          const out = options.hub.proposeDocumentDraft(principal, {
            scope: reqScope,
            docPath,
            title: trimmedString(body, "title"),
            text: typeof body["text"] === "string" ? body["text"] : "",
            whySaved: String(body["whySaved"] ?? ""),
            expectedRevision,
            taskContext: typeof body["taskContext"] === "string" ? body["taskContext"] : undefined,
            tags: Array.isArray(body["tags"]) ? (body["tags"] as string[]) : undefined,
            opId,
          });
          sse.publish({
            event: "upsert",
            scope: out.artifact.scope,
            entityKind: "draft",
            data: { id: out.draft.itemId, artifactId: out.artifact.id },
          });
          replyJson(201, out);
          return;
        }
        const out = await runner.submitAndWait(principal, {
          scope: reqScope,
          opId,
          docPath,
          expectedRevision,
          modality: typeof body["modality"] === "string" ? (body["modality"] as never) : undefined,
          url: trimmedString(body, "url"),
          filePath: trimmedString(body, "filePath"),
          rawBytesBase64: trimmedString(body, "rawBytesBase64"),
          title: trimmedString(body, "title"),
          text: typeof body["text"] === "string" ? body["text"] : undefined,
          occurredAt,
          whySaved: String(body["whySaved"] ?? ""),
          taskContext: typeof body["taskContext"] === "string" ? body["taskContext"] : undefined,
          tags: Array.isArray(body["tags"]) ? (body["tags"] as string[]) : undefined,
        });
        replyJson(out.job.state === "input_required" ? 202 : 201, out);
        return;
      }

      if (method === "GET" && pathname === "/api/jobs") {
        replySnapshotJson(() => ({ jobs: options.hub.listJobs(principal, 100) }));
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/jobs/")) {
        const taskId = segmentBetween(pathname, "/api/jobs/");
        const job = runner.getJob(principal, taskId);
        if (!job) {
          replyJson(404, { error: "job_not_found" });
          return;
        }
        replyJson(200, { job });
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/jobs/") && pathname.endsWith("/cancel")) {
        const job = runner.cancelJob(principal, segmentBetween(pathname, "/api/jobs/", "/cancel"));
        replyJson(200, { job });
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/artifacts/") &&
        pathname.endsWith("/refresh")
      ) {
        const refreshed = await runner.refreshArtifact(
          principal,
          segmentBetween(pathname, "/api/artifacts/", "/refresh"),
        );
        replyJson(200, { refresh: refreshed });
        return;
      }

      if (method === "POST" && pathname === "/api/search") {
        const body = await readJsonBody(req);
        const searchRes = await options.hub.search(principal, {
          query: String(body["query"] ?? ""),
          scopes: Array.isArray(body["scopes"]) ? (body["scopes"] as string[]) : undefined,
          modality:
            typeof body["modality"] === "string" && body["modality"]
              ? (body["modality"] as never)
              : undefined,
          freshness: body["freshness"] === "fresh_only" ? "fresh_only" : "all",
          mode:
            typeof body["mode"] === "string" && body["mode"] ? (body["mode"] as never) : "lexical",
          limit: typeof body["limit"] === "number" ? body["limit"] : 15,
        });
        replyJson(200, searchRes);
        return;
      }

      if (method === "POST" && pathname === "/api/recall") {
        const body = await readJsonBody(req);
        if (body["altQueries"] !== undefined && !Array.isArray(body["altQueries"])) {
          throw new RangeError("altQueries must be an array of strings");
        }
        if (body["scopes"] !== undefined) {
          if (!Array.isArray(body["scopes"])) {
            throw new RangeError("scopes must be an array of non-empty strings");
          }
          for (const sc of body["scopes"]) {
            if (typeof sc !== "string" || sc.trim() === "") {
              throw new RangeError("scopes must contain only non-empty strings");
            }
          }
        }
        if (body["explain"] !== undefined && typeof body["explain"] !== "boolean") {
          throw new RangeError("explain must be a boolean");
        }
        const recallRes = await options.hub.recall(principal, {
          query: typeof body["query"] === "string" ? body["query"] : "",
          altQueries: body["altQueries"] as string[] | undefined,
          scopes: body["scopes"] as string[] | undefined,
          modality:
            typeof body["modality"] === "string" && body["modality"]
              ? (body["modality"] as never)
              : undefined,
          freshness: body["freshness"] === "fresh_only" ? "fresh_only" : "all",
          cleanRoomMode:
            typeof body["cleanRoomMode"] === "string" && body["cleanRoomMode"]
              ? (body["cleanRoomMode"] as never)
              : undefined,
          limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          maxPerArtifact:
            typeof body["maxPerArtifact"] === "number" ? body["maxPerArtifact"] : undefined,
          budgetBytes: typeof body["budgetBytes"] === "number" ? body["budgetBytes"] : undefined,
          explain: body["explain"] === true,
        });
        replyJson(200, recallRes);
        return;
      }

      if (method === "POST" && pathname === "/api/brief") {
        const body = await readJsonBody(req);
        const searchRes = await options.hub.search(principal, {
          query: String(body["topic"] ?? body["query"] ?? ""),
          scopes: Array.isArray(body["scopes"]) ? (body["scopes"] as string[]) : undefined,
          limit: 8,
        });
        const rendered = await options.hub.renderEvidence(
          principal,
          searchRes.hits,
          typeof body["budgetBytes"] === "number" ? body["budgetBytes"] : 9_500,
        );
        replyJson(200, { ...rendered, abstained: searchRes.abstained });
        return;
      }

      if (method === "GET" && pathname === "/api/zoom") {
        const artifactId = urlObj.searchParams.get("artifactId") ?? undefined;
        const spanId = urlObj.searchParams.get("spanId") ?? undefined;
        const requestTicket =
          urlObj.searchParams.get("requestTicket") === "1" ||
          urlObj.searchParams.get("requestTicket") === "true";
        const zoom = options.hub.zoomArtifactOrSpan(principal, {
          artifactId,
          spanId,
          requestTicket,
        });
        replyJson(200, zoom);
        return;
      }

      if (method === "GET" && pathname === "/api/dossiers") {
        replySnapshotJson(() => ({ dossiers: options.hub.listDossiers(principal) }));
        return;
      }

      if (method === "POST" && pathname === "/api/dossiers") {
        const body = await readJsonBody(req);
        const compiled = options.hub.compileDossier(principal, {
          scope: String(body["scope"] ?? ""),
          slug: String(body["slug"] ?? ""),
          title: String(body["title"] ?? ""),
          topicKind: (body["topicKind"] as never) ?? "topic",
          bodyMarkdown: String(body["bodyMarkdown"] ?? ""),
          claims: Array.isArray(body["claims"]) ? (body["claims"] as never) : [],
        });
        sse.publish({
          event: "upsert",
          scope: compiled.scope,
          entityKind: "dossier",
          data: compiled,
        });
        replyJson(201, { dossier: compiled });
        return;
      }

      if (method === "GET" && pathname === "/api/matrices") {
        replySnapshotJson(() => ({ matrices: options.hub.listComparisonMatrices(principal) }));
        return;
      }

      if (method === "POST" && pathname === "/api/matrices") {
        const body = await readJsonBody(req);
        const saved = options.hub.upsertComparisonMatrix(principal, {
          scope: String(body["scope"] ?? ""),
          slug: String(body["slug"] ?? ""),
          title: String(body["title"] ?? ""),
          criteria: Array.isArray(body["criteria"]) ? (body["criteria"] as string[]) : [],
          cells: Array.isArray(body["cells"]) ? (body["cells"] as never) : [],
        });
        sse.publish({ event: "upsert", scope: saved.scope, entityKind: "matrix", data: saved });
        replyJson(201, { matrix: saved });
        return;
      }

      if (method === "GET" && pathname === "/api/facts") {
        replySnapshotJson(() => ({ facts: options.hub.listProposedFacts(principal) }));
        return;
      }

      if (method === "POST" && pathname === "/api/facts") {
        const body = await readJsonBody(req);
        const fact = options.hub.proposeFactCandidate(principal, {
          scope: String(body["scope"] ?? ""),
          itemId: String(body["itemId"] ?? ""),
          spanId: String(body["spanId"] ?? ""),
          proposedText: String(body["proposedText"] ?? ""),
          subjectName: typeof body["subjectName"] === "string" ? body["subjectName"] : undefined,
        });
        sse.publish({ event: "upsert", scope: fact.scope, entityKind: "fact", data: fact });
        replyJson(201, { fact });
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/facts/") && pathname.endsWith("/leads")) {
        const factId = segmentBetween(pathname, "/api/facts/", "/leads");
        const leads = await options.hub.getFactReviewLeads(principal, factId);
        replyJson(200, { leads });
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/facts/") &&
        pathname.endsWith("/approve")
      ) {
        const factId = segmentBetween(pathname, "/api/facts/", "/approve");
        const body = await readJsonBody(req);
        const promoted = await options.hub.approveFactToRelembra(principal, {
          factId,
          editedText: typeof body["editedText"] === "string" ? body["editedText"] : undefined,
          supersedesMemoryId:
            typeof body["supersedesMemoryId"] === "string" ? body["supersedesMemoryId"] : undefined,
        });
        sse.publish({
          event: "upsert",
          scope: promoted.scope,
          entityKind: "fact_promoted",
          data: promoted,
        });
        replyJson(200, { promoted });
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/facts/") && pathname.endsWith("/reject")) {
        const factId = segmentBetween(pathname, "/api/facts/", "/reject");
        options.hub.rejectFactCandidate(principal, factId);
        sse.announce();
        replyJson(200, { rejected: factId });
        return;
      }

      if (method === "GET" && pathname === "/api/policies") {
        replySnapshotJson(() => ({ policies: options.hub.listScopePolicies(principal) }));
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/policies/")) {
        const targetScope = segmentBetween(pathname, "/api/policies/");
        const body = await readJsonBody(req);
        const updated = options.hub.setScopePolicy(principal, {
          scope: targetScope,
          allowExternalFetch:
            typeof body["allowExternalFetch"] === "boolean"
              ? body["allowExternalFetch"]
              : undefined,
          allowExternalApis:
            typeof body["allowExternalApis"] === "boolean" ? body["allowExternalApis"] : undefined,
          cleanRoomMode:
            typeof body["cleanRoomMode"] === "string"
              ? (body["cleanRoomMode"] as never)
              : undefined,
          defaultFreshnessDays:
            typeof body["defaultFreshnessDays"] === "number"
              ? body["defaultFreshnessDays"]
              : undefined,
        });
        sse.publish({ event: "upsert", scope: targetScope, entityKind: "policy", data: updated });
        replyJson(200, { policy: updated });
        return;
      }

      if (method === "GET" && pathname === "/api/audit") {
        // Reads add audit rows and publish no event, so this answer never counts as current.
        replyJson(200, {
          audit: options.hub.listAuditReads(principal, 100),
          securityEvents: options.hub.listSecurityEvents(principal, 100),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/purge/plan") {
        const body = await readJsonBody(req);
        const plan = options.hub.planPurge(principal, String(body["artifactId"] ?? ""));
        replyJson(200, { plan });
        return;
      }

      if (method === "POST" && pathname === "/api/purge/execute") {
        const body = await readJsonBody(req);
        const receipt = await options.hub.executePurge(
          principal,
          String(body["artifactId"] ?? ""),
          String(body["confirmToken"] ?? ""),
        );
        sse.publish({
          event: "purge",
          scope: receipt.scope,
          entityKind: "artifact",
          data: { artifactId: receipt.artifactId },
        });
        replyJson(200, { receipt });
        return;
      }

      if (method === "POST" && pathname === "/api/purge/resume") {
        const result = await options.hub.resumePartialPurges(principal);
        sse.announce();
        replyJson(200, { resume: result });
        return;
      }

      if (method === "GET" && pathname === "/api/cemetery") {
        // Searches change these counts and publish no event, as with the audit above.
        replyJson(200, {
          stats: options.hub.getCemeteryStats(principal),
          purgeTrail: options.hub.getDerivedPurgeTrail(principal),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/eval/runs") {
        requireOwner(principal);
        const lister = options.evalHandlers?.listEvalRuns ?? listEvalRuns;
        replySnapshotJson(() => ({ runs: lister(options.hub) }));
        return;
      }

      if (method === "POST" && pathname === "/api/eval/run") {
        requireOwner(principal);
        const runnerFn = options.evalHandlers?.runEvalSuite ?? runStudioEvalSuite;
        const report = await runnerFn(options.hub, principal);
        sse.announce();
        replyJson(200, { report });
        return;
      }

      if (method === "GET" && pathname === "/api/relembra/stats") {
        replyJson(200, memoryStats(options.hub, principal));
        return;
      }

      if (method === "GET" && pathname === "/api/relembra/wake") {
        const scope = urlObj.searchParams.get("scope") ?? undefined;
        const rendered = await options.hub.relembra.wake(principal, scope ? { scope } : {});
        replyJson(200, rendered);
        return;
      }

      if (method === "POST" && pathname === "/api/relembra/supersede") {
        const body = await readJsonBody(req);
        const memoryId = trimmedString(body, "memoryId") ?? "";
        const text = typeof body["text"] === "string" ? body["text"] : "";
        if (!memoryId || !text.trim()) {
          replyJson(400, {
            error: "RangeError",
            message: "memoryId and text are required",
          });
          return;
        }
        const mem = await options.hub.relembra.supersede(principal, {
          memoryId,
          text,
          opId:
            trimmedString(body, "opId") ??
            `websup_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          ...(typeof body["pinned"] === "boolean" ? { pinned: body["pinned"] } : {}),
          provenance: {
            ...principal.provenance,
            trust: principal.trustCeiling === "owner" ? "owner" : "agent",
          },
        });
        sse.publish({
          event: "upsert",
          scope: mem.scope,
          entityKind: "memory",
          data: { id: mem.id, superseded: memoryId },
        });
        replyJson(200, { superseded: memoryId, memory: mem });
        return;
      }

      if (method === "POST" && pathname === "/api/relembra/find") {
        const body = await readJsonBody(req);
        const query = String(body["query"] ?? "");
        const scope = trimmedString(body, "scope");
        const limit =
          typeof body["limit"] === "number" && Number.isFinite(body["limit"])
            ? Math.max(1, Math.min(100, Math.trunc(body["limit"])))
            : 15;
        const includeText = body["includeText"] !== false;
        const queryInput = {
          query,
          ...(scope !== undefined ? { scope } : {}),
          limit,
        };
        const [ranked, rendered] = includeText
          ? await Promise.all([
              options.hub.relembra.find(principal, queryInput),
              options.hub.relembra.findRendering(principal, queryInput),
            ])
          : [await options.hub.relembra.find(principal, queryInput), undefined];
        replyJson(200, {
          ...rendered,
          results: ranked.map((r) => ({
            id: r.memory.id,
            scope: r.memory.scope,
            text: r.memory.revision.text,
            pinned: r.memory.pinned,
            notedAt: r.memory.notedAt,
            trust: r.memory.revision.provenance.trust,
            score: r.score,
          })),
        });
        return;
      }

      replyJson(404, { error: "not_found" });
    } catch (err) {
      // Purges and promotions commit in steps, so a failed write may have changed something.
      if (ownerWrite) sse.announce();
      const status =
        err instanceof ScopeDeniedError ||
        err instanceof LicenseFirewallError ||
        err instanceof ExternalFetchBlockedError
          ? 403
          : err instanceof IngestRateLimitError
            ? 429
            : err instanceof OpConflictError
              ? 409
              : err instanceof MemoryNotFoundError
                ? 404
                : err instanceof RangeError || err instanceof TypeError
                  ? 400
                  : typeof (err as { statusCode?: unknown }).statusCode === "number"
                    ? (err as { statusCode: number }).statusCode
                    : 500;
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
