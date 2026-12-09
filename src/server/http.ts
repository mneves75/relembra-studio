import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync, constants as zlibConstants } from "node:zlib";
import {
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_VERSIONS,
  MemoryNotFoundError,
  ScopeDeniedError,
} from "relembra";
import { ExternalFetchBlockedError, IngestJobRunner } from "../connectors/runner.js";
import type { ConnectorRuntimeOptions } from "../connectors/types.js";
import type { StudioHub } from "../db/hub.js";
import { listEvalRuns, runStudioEvalSuite } from "../eval/suite.js";
import { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import {
  LicenseFirewallError,
  type TokenPolicyStore,
  validateHostAndOrigin,
} from "../security/policy.js";
import type { Artifact, EvalRunReport, StudioPrincipal } from "../types.js";
import { SseBroker } from "./sse.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function resolveUiDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "dist", "ui"),
    join(here, "..", "ui"),
    join(here, "..", "..", "src", "ui"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return null;
}

const STATIC_MIME: Readonly<Record<string, string>> = {
  "/index.html": "text/html; charset=utf-8",
  "/styles.css": "text/css; charset=utf-8",
  "/app.js": "application/javascript; charset=utf-8",
  "/theme-init.js": "application/javascript; charset=utf-8",
};

const UI_EXTRA_JS_RE = /^\/(?:ui-[a-z0-9-]+\.js|chunk-[A-Za-z0-9_-]+\.js)$/;

function applySecurityHeaders(res: ServerResponse, isHtmlOrUi = false): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  if (isHtmlOrUi) {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  }
}

const reqAcceptEnc = new WeakMap<ServerResponse, string>();

interface CachedStaticAsset {
  readonly size: number;
  readonly mtimeMs: number;
  readonly etag: string;
  readonly identity: Buffer;
  readonly br: Buffer;
  readonly gzip: Buffer;
}

const staticAssetCache = new Map<string, CachedStaticAsset>();

function pickEncoding(rawHeader: string | string[] | undefined): "br" | "gzip" | "identity" {
  const s = (Array.isArray(rawHeader) ? rawHeader.join(",") : (rawHeader ?? "")).toLowerCase();
  if (/\bbr\b/.test(s)) return "br";
  if (/\bgzip\b/.test(s)) return "gzip";
  return "identity";
}

function getCompressedStaticAsset(diskFile: string): CachedStaticAsset {
  const st = statSync(diskFile);
  const existing = staticAssetCache.get(diskFile);
  if (existing && existing.size === st.size && existing.mtimeMs === st.mtimeMs) {
    return existing;
  }
  const identity = readFileSync(diskFile);
  const etag = `"${createHash("sha256").update(identity).digest("hex").slice(0, 16)}"`;
  const br = brotliCompressSync(identity, {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  });
  const gzip = gzipSync(identity, { level: 6 });
  const entry: CachedStaticAsset = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    etag,
    identity,
    br,
    gzip,
  };
  staticAssetCache.set(diskFile, entry);
  return entry;
}

function projectArtifactListItem(a: Artifact): Record<string, unknown> {
  return {
    id: a.id,
    scope: a.scope,
    modality: a.modality,
    canonicalKey: a.canonicalKey,
    title: a.title,
    freshnessStatus: a.freshnessStatus,
    cleanRoomTier: a.cleanRoomTier,
    trust: a.trust,
    firstIngestedAt: a.firstIngestedAt,
    ...(a.canonicalUrl !== null ? { canonicalUrl: a.canonicalUrl } : {}),
    ...(a.authorOrChannel !== null ? { authorOrChannel: a.authorOrChannel } : {}),
    ...(a.licenseSpdx !== null ? { licenseSpdx: a.licenseSpdx } : {}),
    ...(a.repoFullName !== null ? { repoFullName: a.repoFullName } : {}),
    ...(a.repoCommitSha !== null ? { repoCommitSha: a.repoCommitSha } : {}),
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  applySecurityHeaders(res);
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const enc = raw.length >= 256 ? pickEncoding(reqAcceptEnc.get(res)) : "identity";
  const payload =
    enc === "br"
      ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
      : enc === "gzip"
        ? gzipSync(raw, { level: 6 })
        : raw;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Accept-Encoding",
    ...(enc !== "identity" ? { "Content-Encoding": enc } : {}),
    "Content-Length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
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
}

export interface StudioHttpServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly sse: SseBroker;
  readonly runner: IngestJobRunner;
  readonly dispatcher: StudioMcpDispatcher;
  close(): Promise<void>;
}

export async function startStudioHttpServer(
  options: StudioHttpServerOptions,
): Promise<StudioHttpServerHandle> {
  const bindHost = options.host ?? "127.0.0.1";
  if (bindHost !== "127.0.0.1" && bindHost !== "::1" && bindHost !== "localhost") {
    throw new Error(`Refusing non-loopback HTTP bind host "${bindHost}" (CVE-2025-66414)`);
  }

  const sse = new SseBroker();
  const runner = new IngestJobRunner({
    hub: options.hub,
    defaultRuntime: options.connectorRuntime,
    onEvent(ev) {
      sse.publish({
        event: "upsert",
        scope: ev.scope,
        entityKind: ev.kind,
        data: { id: ev.id },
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

  const server = createServer(async (req, res) => {
    const rawEnc = req.headers["accept-encoding"];
    reqAcceptEnc.set(res, Array.isArray(rawEnc) ? rawEnc.join(",") : (rawEnc ?? ""));
    try {
      const { hosts, origins } = getAllowedHostsAndOrigins();
      const hostCheck = validateHostAndOrigin(req.headers, new Set(hosts), new Set(origins));
      if (!hostCheck.ok) {
        sendJson(res, 403, { error: "forbidden_host_or_origin", reason: hostCheck.reason });
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const urlObj = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
      const pathname = urlObj.pathname;

      // Serve static UI routes on /
      if (
        method === "GET" &&
        (pathname === "/" || pathname in STATIC_MIME || UI_EXTRA_JS_RE.test(pathname))
      ) {
        const assetPath = pathname === "/" ? "/index.html" : pathname;
        const uiDir = resolveUiDir();
        applySecurityHeaders(res, true);
        if (!uiDir) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            "<!doctype html><html lang='pt-BR'><head><meta charset='utf-8'><meta name='color-scheme' content='light dark'><title>Relembra Studio</title></head><body><h1>Relembra Studio</h1></body></html>",
          );
          return;
        }
        const diskFile = join(uiDir, assetPath.slice(1));
        if (!existsSync(diskFile)) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const asset = getCompressedStaticAsset(diskFile);
        const ifNoneMatch = req.headers["if-none-match"];
        if (ifNoneMatch === asset.etag) {
          res.writeHead(304, {
            ETag: asset.etag,
            "Cache-Control": "no-cache",
            Vary: "Accept-Encoding",
          });
          res.end();
          return;
        }
        const enc = pickEncoding(reqAcceptEnc.get(res));
        const body = enc === "br" ? asset.br : enc === "gzip" ? asset.gzip : asset.identity;
        res.writeHead(200, {
          "Content-Type":
            STATIC_MIME[assetPath] ??
            (assetPath.endsWith(".js")
              ? "application/javascript; charset=utf-8"
              : "application/octet-stream"),
          "Cache-Control": "no-cache",
          ETag: asset.etag,
          Vary: "Accept-Encoding",
          ...(enc !== "identity" ? { "Content-Encoding": enc } : {}),
          "Content-Length": String(body.length),
        });
        res.end(body);
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          service: "relembra-studio",
          protocolVersion: MCP_PROTOCOL_VERSION,
        });
        return;
      }

      // Authenticate all API, MCP, and ticket requests via CSPRNG Bearer token.
      const principal = options.tokenStore.authenticate(req.headers["authorization"]);
      if (!principal) {
        applySecurityHeaders(res);
        res.writeHead(401, {
          "Content-Type": "application/json; charset=utf-8",
          "WWW-Authenticate": 'Bearer realm="relembra-studio"',
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (method === "POST" && pathname === "/mcp") {
        const headerProto = req.headers["mcp-protocol-version"];
        if (headerProto !== undefined) {
          const protoVal = Array.isArray(headerProto) ? headerProto[0] : headerProto;
          if (
            typeof protoVal !== "string" ||
            !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(protoVal)
          ) {
            sendJson(res, 400, {
              error: "invalid_mcp_protocol_version",
              supported: MCP_SUPPORTED_VERSIONS,
            });
            return;
          }
        }
        const body = await readJsonBody(req);
        const rpcResp = await dispatcher.dispatch(body, principal);
        if (rpcResp === null) {
          applySecurityHeaders(res);
          res.writeHead(202, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
          res.end();
          return;
        }
        sendJson(res, 200, rpcResp, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
        return;
      }

      if (method === "GET" && pathname === "/api/events") {
        applySecurityHeaders(res);
        sse.subscribe(res, principal, options.hub);
        return;
      }

      if (method === "GET" && pathname.startsWith("/tickets/")) {
        const ticketId = decodeURIComponent(pathname.slice("/tickets/".length));
        const att = options.hub.consumeAttachmentTicket(principal.id, ticketId);
        if (!att) {
          sendJson(res, 404, { error: "ticket_missing_or_consumed" });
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
        sendJson(res, 200, {
          id: principal.id,
          actorKind: principal.actorKind,
          trustCeiling: principal.trustCeiling,
          cleanRoomMode: principal.cleanRoomMode,
          readable: principal.readable,
          writable: principal.writable,
          owned: principal.owned,
        });
        return;
      }

      if (method === "GET" && pathname === "/api/artifacts") {
        const scope = urlObj.searchParams.get("scope");
        const limit = Number.parseInt(urlObj.searchParams.get("limit") ?? "100", 10);
        const artifacts = options.hub
          .listArtifacts(principal, {
            scopes: scope ? [scope] : undefined,
            limit: Number.isFinite(limit) ? limit : 100,
          })
          .map(projectArtifactListItem);
        sendJson(res, 200, { artifacts });
        return;
      }

      if (method === "POST" && pathname === "/api/ingest") {
        const body = await readJsonBody(req);
        const reqScope = String(body["scope"] ?? principal.writable[0] ?? "research/global");
        const opId = String(
          body["opId"] ?? `webop_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        );
        const out = await runner.submitAndWait(principal, {
          scope: reqScope,
          opId,
          modality: typeof body["modality"] === "string" ? (body["modality"] as never) : undefined,
          url:
            typeof body["url"] === "string" && body["url"].trim() ? body["url"].trim() : undefined,
          filePath:
            typeof body["filePath"] === "string" && body["filePath"].trim()
              ? body["filePath"].trim()
              : undefined,
          rawBytesBase64:
            typeof body["rawBytesBase64"] === "string" && body["rawBytesBase64"].trim()
              ? body["rawBytesBase64"].trim()
              : undefined,
          title:
            typeof body["title"] === "string" && body["title"].trim()
              ? body["title"].trim()
              : undefined,
          text: typeof body["text"] === "string" ? body["text"] : undefined,
          whySaved: String(body["whySaved"] ?? ""),
          taskContext: typeof body["taskContext"] === "string" ? body["taskContext"] : undefined,
          tags: Array.isArray(body["tags"]) ? (body["tags"] as string[]) : undefined,
        });
        sendJson(res, out.job.state === "input_required" ? 202 : 201, out);
        return;
      }

      if (method === "GET" && pathname === "/api/jobs") {
        sendJson(res, 200, { jobs: options.hub.listJobs(principal, 100) });
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/jobs/")) {
        const taskId = decodeURIComponent(pathname.slice("/api/jobs/".length));
        const job = runner.getJob(principal, taskId);
        if (!job) {
          sendJson(res, 404, { error: "job_not_found" });
          return;
        }
        sendJson(res, 200, { job });
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/jobs/") && pathname.endsWith("/cancel")) {
        const taskId = decodeURIComponent(
          pathname.slice("/api/jobs/".length, pathname.length - "/cancel".length),
        );
        const job = runner.cancelJob(principal, taskId);
        sendJson(res, 200, { job });
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/artifacts/") &&
        pathname.endsWith("/refresh")
      ) {
        const artifactId = decodeURIComponent(
          pathname.slice("/api/artifacts/".length, pathname.length - "/refresh".length),
        );
        const refreshed = await runner.refreshArtifact(principal, artifactId);
        sendJson(res, 200, { refresh: refreshed });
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
        sendJson(res, 200, searchRes);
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
        sendJson(res, 200, { ...rendered, abstained: searchRes.abstained });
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
        sendJson(res, 200, zoom);
        return;
      }

      if (method === "GET" && pathname === "/api/dossiers") {
        sendJson(res, 200, { dossiers: options.hub.listDossiers(principal) });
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
        sendJson(res, 201, { dossier: compiled });
        return;
      }

      if (method === "GET" && pathname === "/api/matrices") {
        sendJson(res, 200, { matrices: options.hub.listComparisonMatrices(principal) });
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
        sendJson(res, 201, { matrix: saved });
        return;
      }

      if (method === "GET" && pathname === "/api/facts") {
        sendJson(res, 200, { facts: options.hub.listProposedFacts(principal) });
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
        sendJson(res, 201, { fact });
        return;
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/facts/") &&
        pathname.endsWith("/approve")
      ) {
        const factId = decodeURIComponent(
          pathname.slice("/api/facts/".length, pathname.length - "/approve".length),
        );
        const body = await readJsonBody(req);
        const promoted = await options.hub.approveFactToRelembra(principal, {
          factId,
          editedText: typeof body["editedText"] === "string" ? body["editedText"] : undefined,
        });
        sse.publish({
          event: "upsert",
          scope: promoted.scope,
          entityKind: "fact_promoted",
          data: promoted,
        });
        sendJson(res, 200, { promoted });
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/facts/") && pathname.endsWith("/reject")) {
        const factId = decodeURIComponent(
          pathname.slice("/api/facts/".length, pathname.length - "/reject".length),
        );
        options.hub.rejectFactCandidate(principal, factId);
        sendJson(res, 200, { rejected: factId });
        return;
      }

      if (method === "GET" && pathname === "/api/policies") {
        sendJson(res, 200, { policies: options.hub.listScopePolicies(principal) });
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/policies/")) {
        const targetScope = decodeURIComponent(pathname.slice("/api/policies/".length));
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
        sendJson(res, 200, { policy: updated });
        return;
      }

      if (method === "GET" && pathname === "/api/audit") {
        sendJson(res, 200, { audit: options.hub.listAuditReads(principal, 100) });
        return;
      }

      if (method === "POST" && pathname === "/api/purge/plan") {
        const body = await readJsonBody(req);
        const plan = options.hub.planPurge(principal, String(body["artifactId"] ?? ""));
        sendJson(res, 200, { plan });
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
        sendJson(res, 200, { receipt });
        return;
      }

      if (method === "GET" && pathname === "/api/cemetery") {
        sendJson(res, 200, {
          stats: options.hub.getCemeteryStats(principal),
          purgeTrail: options.hub.getDerivedPurgeTrail(principal),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/eval/runs") {
        if (principal.actorKind !== "human" || principal.trustCeiling !== "owner") {
          throw new ScopeDeniedError("own");
        }
        const lister = options.evalHandlers?.listEvalRuns ?? listEvalRuns;
        sendJson(res, 200, { runs: lister(options.hub) });
        return;
      }

      if (method === "POST" && pathname === "/api/eval/run") {
        if (principal.actorKind !== "human" || principal.trustCeiling !== "owner") {
          throw new ScopeDeniedError("own");
        }
        const runnerFn = options.evalHandlers?.runEvalSuite ?? runStudioEvalSuite;
        const report = await runnerFn(options.hub, principal);
        sendJson(res, 200, { report });
        return;
      }

      if (method === "GET" && pathname === "/api/relembra/stats") {
        if (principal.readable.length === 0) {
          sendJson(res, 200, { liveMemories: 0, scopesCount: 0, scopes: [] });
          return;
        }
        const placeholders = principal.readable.map(() => "?").join(", ");
        const scopeRows = options.hub.db
          .prepare(
            `SELECT scope, COUNT(*) AS count
             FROM memories
             WHERE status = 'live' AND scope IN (${placeholders})
             GROUP BY scope
             ORDER BY count DESC, scope ASC`,
          )
          .all(...principal.readable) as { scope: string; count: number }[];
        const liveMemories = scopeRows.reduce((acc, row) => acc + Number(row.count), 0);
        sendJson(res, 200, {
          liveMemories,
          scopesCount: scopeRows.length,
          scopes: scopeRows.map((row) => ({ scope: row.scope, count: Number(row.count) })),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/relembra/wake") {
        const scope = urlObj.searchParams.get("scope") ?? undefined;
        const rendered = await options.hub.relembra.wake(principal, scope ? { scope } : {});
        sendJson(res, 200, rendered);
        return;
      }

      if (method === "POST" && pathname === "/api/relembra/find") {
        const body = await readJsonBody(req);
        const query = String(body["query"] ?? "");
        const scope =
          typeof body["scope"] === "string" && body["scope"].trim() !== ""
            ? body["scope"].trim()
            : undefined;
        const limit =
          typeof body["limit"] === "number" && Number.isFinite(body["limit"])
            ? Math.max(1, Math.min(100, Math.trunc(body["limit"])))
            : 15;
        const [ranked, rendered] = await Promise.all([
          options.hub.relembra.find(principal, {
            query,
            ...(scope !== undefined ? { scope } : {}),
            limit,
          }),
          options.hub.relembra.findRendering(principal, {
            query,
            ...(scope !== undefined ? { scope } : {}),
            limit,
          }),
        ]);
        sendJson(res, 200, {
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

      if (method === "GET" && pathname === "/api/describe") {
        const scopesParam = urlObj.searchParams.get("scopes");
        const scopes = scopesParam
          ? scopesParam
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const desc = await options.hub.describe(principal, scopes);
        sendJson(res, 200, desc);
        return;
      }

      if (method === "GET" && pathname === "/api/sessions") {
        const scopesParam = urlObj.searchParams.get("scopes");
        const scopes = scopesParam
          ? scopesParam
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const numParam = (k: string): number | undefined => {
          const raw = urlObj.searchParams.get(k);
          if (raw === null || raw.trim() === "") return undefined;
          const n = Number(raw);
          return Number.isFinite(n) ? n : undefined;
        };
        const listed = options.hub.listSessions(principal, {
          scopes,
          fromTime: numParam("fromTime"),
          toTime: numParam("toTime"),
          limit: numParam("limit"),
          offset: numParam("offset"),
        });
        sendJson(res, 200, listed);
        return;
      }

      if (method === "POST" && pathname === "/api/sessions") {
        const body = await readJsonBody(req);
        if (!Array.isArray(body["turns"])) {
          throw new RangeError("turns must be an array");
        }
        const turns = body["turns"].map((raw, idx) => {
          if (!raw || typeof raw !== "object") {
            throw new RangeError(`turns[${idx}] must be an object`);
          }
          const r = raw as Record<string, unknown>;
          const roleRaw = r["role"];
          if (
            roleRaw !== "user" &&
            roleRaw !== "assistant" &&
            roleRaw !== "tool" &&
            roleRaw !== "system"
          ) {
            throw new RangeError(`invalid role at turns[${idx}]`);
          }
          const role: "user" | "assistant" | "tool" | "system" = roleRaw;
          if (typeof r["content"] !== "string") {
            throw new RangeError(`turns[${idx}].content must be string`);
          }
          return {
            role,
            content: r["content"],
            ...(typeof r["turnIndex"] === "number" ? { turnIndex: r["turnIndex"] } : {}),
            ...(typeof r["createdAt"] === "number" ? { createdAt: r["createdAt"] } : {}),
          };
        });
        const out = options.hub.appendSessionTurns(principal, {
          scope: String(body["scope"] ?? ""),
          externalSessionId: String(body["externalSessionId"] ?? ""),
          agentName: typeof body["agentName"] === "string" ? body["agentName"] : undefined,
          startedAt: typeof body["startedAt"] === "number" ? body["startedAt"] : undefined,
          endedAt: typeof body["endedAt"] === "number" ? body["endedAt"] : undefined,
          turns,
        });
        sendJson(res, 201, out);
        return;
      }

      if (method === "POST" && pathname === "/api/sessions/search") {
        const body = await readJsonBody(req);
        const roleRaw = body["role"];
        const role =
          roleRaw === "user" ||
          roleRaw === "assistant" ||
          roleRaw === "tool" ||
          roleRaw === "system"
            ? roleRaw
            : undefined;
        const aggRaw = body["aggregate"];
        const aggregate =
          aggRaw === "none" || aggRaw === "count_by_role" || aggRaw === "count_by_session"
            ? aggRaw
            : undefined;
        const out = options.hub.searchSessions(principal, {
          query: String(body["query"] ?? ""),
          scopes: Array.isArray(body["scopes"]) ? (body["scopes"] as string[]) : undefined,
          sessionIds: Array.isArray(body["sessionIds"])
            ? (body["sessionIds"] as string[])
            : undefined,
          role,
          fromTime: typeof body["fromTime"] === "number" ? body["fromTime"] : undefined,
          toTime: typeof body["toTime"] === "number" ? body["toTime"] : undefined,
          contains: typeof body["contains"] === "string" ? body["contains"] : undefined,
          limit: typeof body["limit"] === "number" ? body["limit"] : undefined,
          aggregate,
        });
        sendJson(res, 200, out);
        return;
      }

      if (
        method === "GET" &&
        pathname.startsWith("/api/sessions/") &&
        pathname.endsWith("/turns")
      ) {
        const rawId = pathname.slice("/api/sessions/".length, -"/turns".length);
        const sessionId = decodeURIComponent(rawId);
        if (!sessionId || sessionId.includes("/")) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const numParam = (k: string): number | undefined => {
          const raw = urlObj.searchParams.get(k);
          if (raw === null || raw.trim() === "") return undefined;
          const n = Number(raw);
          return Number.isFinite(n) ? n : undefined;
        };
        const roleRaw = urlObj.searchParams.get("role");
        const role =
          roleRaw === "user" ||
          roleRaw === "assistant" ||
          roleRaw === "tool" ||
          roleRaw === "system"
            ? roleRaw
            : undefined;
        const out = options.hub.readSessionTurns(principal, {
          sessionId,
          fromTurn: numParam("fromTurn"),
          toTurn: numParam("toTurn"),
          role,
          limit: numParam("limit"),
          budgetBytes: numParam("budgetBytes"),
        });
        sendJson(res, 200, out);
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/sessions/")) {
        const rawId = pathname.slice("/api/sessions/".length);
        const sessionId = decodeURIComponent(rawId);
        if (!sessionId || sessionId.includes("/")) {
          sendJson(res, 404, { error: "not_found" });
          return;
        }
        const receipt = options.hub.purgeSession(principal, sessionId);
        sendJson(res, 200, receipt);
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      const status =
        err instanceof ScopeDeniedError ||
        err instanceof LicenseFirewallError ||
        err instanceof ExternalFetchBlockedError
          ? 403
          : err instanceof MemoryNotFoundError
            ? 404
            : err instanceof RangeError || err instanceof TypeError
              ? 400
              : typeof (err as { statusCode?: unknown }).statusCode === "number"
                ? (err as { statusCode: number }).statusCode
                : 500;
      sendJson(res, status, {
        error: err instanceof Error ? err.name : "server_error",
        message: err instanceof Error ? err.message : String(err),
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
    async close() {
      sse.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
