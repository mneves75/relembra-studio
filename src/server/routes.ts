import type { IncomingMessage, ServerResponse } from "node:http";
import { MCP_PROTOCOL_VERSION, MCP_SUPPORTED_VERSIONS } from "relembra";
import type { IngestJobRunner } from "../connectors/runner.js";
import type { StudioHub } from "../db/hub.js";
import type { StudioMcpDispatcher } from "../mcp/dispatcher.js";
import { STUDIO_TOOL_MANIFEST } from "../mcp/manifest.js";
import { ORG_MEMBER_PRINCIPAL_PREFIX, type OrgDirectory } from "../org/directory.js";
import type { StudioPrincipal } from "../types.js";
import type { SseBroker } from "./sse.js";
import { applySecurityHeaders, readJsonBody } from "./wire.js";

type Context = {
  req: IncomingMessage;
  res: ServerResponse;
  params: URLSearchParams;
  hub: StudioHub;
  principal: StudioPrincipal;
  org: OrgDirectory | undefined;
  refresh: Parameters<SseBroker["subscribe"]>[3];
  sse: SseBroker;
  dispatcher: StudioMcpDispatcher;
  runner: IngestJobRunner;
  reply: (status: number, body: unknown, headers?: Readonly<Record<string, string>>) => void;
  snapshot: (load: () => unknown) => void;
};

type Handler = (ctx: Context, id: string) => void | Promise<void>;

function protocolError({ headers }: IncomingMessage, body: unknown) {
  const rpc = body as {
    id?: unknown;
    method?: string;
    params?: {
      _meta?: Record<string, unknown>;
      name?: unknown;
      uri?: unknown;
    };
  } | null;
  const id = typeof rpc?.id === "string" || typeof rpc?.id === "number" ? rpc.id : null;
  const header = headers["mcp-protocol-version"];
  const version = rpc?.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  const requested = header ?? version;
  if (
    typeof requested === "string" &&
    !(MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requested)
  ) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: { requested, supported: MCP_SUPPORTED_VERSIONS },
      },
    };
  }
  if (header !== MCP_PROTOCOL_VERSION && version !== MCP_PROTOCOL_VERSION) return;
  const method = rpc?.method;
  const needsName =
    method === "tools/call" || method === "prompts/get" || method === "resources/read";
  const name = method === "resources/read" ? rpc?.params?.uri : rpc?.params?.name;
  const value = headers["mcp-name"];
  const matchesName =
    typeof name === "string" &&
    (value === name || value === `=?base64?${Buffer.from(name).toString("base64")}?=`);
  if (
    header !== version ||
    !method ||
    method !== headers["mcp-method"] ||
    (needsName && !matchesName)
  ) {
    return { jsonrpc: "2.0", id, error: { code: -32020, message: "Header mismatch" } };
  }
  return;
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

function trimmedString(body: Record<string, unknown>, key: string): string | undefined {
  const val = body[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed || undefined;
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
  const artifacts = hub.listArtifacts(principal);
  const jobs = hub.listJobs(principal);
  const active = jobs.filter(
    (j) => j.state === "queued" || j.state === "working" || j.state === "input_required",
  );
  const failed = jobs.filter((j) => j.state === "failed");
  const proposed = hub.listProposedFacts(principal).filter((f) => f.status === "proposed");
  const openDrafts = hub.listDocumentDrafts(principal);
  const ownerRole = principal.actorKind === "human" && principal.trustCeiling === "owner";
  const fact = ownerRole ? proposed[0] : undefined;
  const draft = !fact && ownerRole ? openDrafts[0] : undefined;
  const job = fact || draft ? undefined : (failed[0] ?? active[0]);
  return {
    stats: hub.memoryStats(principal),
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
    ...(openDrafts.length > 0 ? { openDrafts: openDrafts.length } : {}),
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

const routes: Record<string, Handler> = {
  async "POST /mcp"({ req, res, principal, sse, dispatcher, reply }) {
    const body = await readJsonBody(req);
    const error = protocolError(req, body);
    if (error) return reply(400, error);
    const rpcResp = await dispatcher.dispatch(body, principal);
    if (mayWrite(body)) sse.announce();
    if (rpcResp === null) {
      applySecurityHeaders(res);
      res.writeHead(202, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
      res.end();
      return;
    }
    const status =
      rpcResp.error?.code === -32022 ? 400 : rpcResp.error?.code === -32601 ? 404 : 200;
    reply(status, rpcResp, { "MCP-Protocol-Version": MCP_PROTOCOL_VERSION });
  },

  "GET /api/events"({ res, params, hub, principal, refresh, sse }) {
    applySecurityHeaders(res);
    sse.subscribe(
      res,
      principal,
      hub,
      refresh,
      params.get("view") === "signals" ? "signals" : "full",
    );
  },

  "GET /api/me"({ principal, org, reply }) {
    // A member sees their own display name so the console can greet them; nothing else leaks.
    const member = principal.id.startsWith(ORG_MEMBER_PRINCIPAL_PREFIX)
      ? org?.getMember(principal.id.slice(ORG_MEMBER_PRINCIPAL_PREFIX.length))
      : undefined;
    reply(200, {
      id: principal.id,
      displayName: member?.displayName ?? null,
      actorKind: principal.actorKind,
      trustCeiling: principal.trustCeiling,
      cleanRoomMode: principal.cleanRoomMode,
      readable: principal.readable,
      writable: principal.writable,
      owned: principal.owned,
    });
  },

  "GET /api/overview"({ hub, principal, snapshot }) {
    snapshot(() => overview(hub, principal));
  },

  "GET /api/inbox"({ hub, principal, snapshot }) {
    snapshot(() => ({
      jobs: hub.listJobs(principal).map((job) => ({
        taskId: job.taskId,
        scope: job.scope,
        modality: job.modality,
        state: job.state,
        progressPct: job.progressPct,
        errorCode: job.errorCode,
        stage: job.stage,
      })),
      artifacts: hub.listArtifacts(principal).map((item) => ({
        id: item.id,
        scope: item.scope,
        title: item.title,
        canonicalKey: item.canonicalKey,
        modality: item.modality,
        license: item.licenseSpdx || item.cleanRoomTier,
        freshnessStatus: item.freshnessStatus,
      })),
      drafts: hub.listDocumentDrafts(principal).map((d) => ({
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
  },

  "GET /api/docs"({ params, hub, principal, snapshot }) {
    const scope = params.get("scope") ?? undefined;
    const prefix = params.get("prefix") ?? undefined;
    const limit = Number.parseInt(params.get("limit") ?? "100", 10);
    snapshot(() => ({
      documents: hub.listLivingDocuments(principal, {
        scopes: scope ? [scope] : undefined,
        prefix,
        limit: Number.isFinite(limit) ? limit : 100,
      }),
    }));
  },

  "GET /api/artifacts/:id/original"({ res, hub, principal }, id) {
    const artifactId = id;
    const original = hub.readOriginal(principal, artifactId);
    applySecurityHeaders(res);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "Content-Disposition": `attachment; filename="${original.name}"`,
      "Content-Length": original.bytes.length,
    });
    res.end(original.bytes);
  },

  "GET /api/artifacts/:id/revisions"({ hub, principal, snapshot }, id) {
    const artifactId = id;
    snapshot(() => hub.listArtifactRevisions(principal, { artifactId }));
  },

  "GET /api/artifacts/:id/diff"({ params, hub, principal, reply }, id) {
    const artifactId = id;
    const fromParam = params.get("from");
    const toParam = params.get("to");
    const draftItemId = params.get("draftItemId") ?? undefined;
    let fromRevision: number | undefined;
    if (fromParam !== null && fromParam !== "") {
      if (!/^\d+$/.test(fromParam)) {
        reply(400, { error: "invalid_from_revision" });
        return;
      }
      fromRevision = Number.parseInt(fromParam, 10);
    }
    let toRevision: number | undefined;
    if (toParam !== null && toParam !== "") {
      if (!/^\d+$/.test(toParam) || Number.parseInt(toParam, 10) < 1) {
        reply(400, { error: "invalid_to_revision" });
        return;
      }
      toRevision = Number.parseInt(toParam, 10);
    }
    reply(200, {
      diff: hub.diffArtifactRevisions(
        principal,
        { artifactId },
        { fromRevision, toRevision, draftItemId },
      ),
    });
  },

  async "POST /api/artifacts/:id/rollback"({ req, hub, principal, sse, reply }, id) {
    const artifactId = id;
    const body = await readJsonBody(req);
    const out = hub.rollbackArtifactRevision(principal, {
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
    reply(200, out);
  },

  "GET /api/drafts"({ params, hub, principal, snapshot }) {
    const scope = params.get("scope") ?? undefined;
    const artifactId = params.get("artifactId") ?? undefined;
    snapshot(() => ({
      drafts: hub.listDocumentDrafts(principal, {
        scopes: scope ? [scope] : undefined,
        artifactId,
      }),
    }));
  },

  async "POST /api/drafts"({ req, hub, principal, sse, reply }) {
    const body = await readJsonBody(req);
    if (body["docPath"] !== undefined && typeof body["docPath"] !== "string") {
      throw new RangeError("docPath must be a string");
    }
    const reqScope = String(body["scope"] ?? principal.writable[0] ?? "research/global");
    const opId = String(
      body["opId"] ?? `webdraft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    );
    const out = hub.proposeDocumentDraft(principal, {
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
    reply(201, out);
  },

  async "POST /api/drafts/:id/publish"({ req, hub, principal, sse, reply }, id) {
    const draftItemId = id;
    const body = await readJsonBody(req);
    const out = hub.publishDocumentDraft(principal, {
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
    reply(200, out);
  },

  "POST /api/drafts/:id/discard"({ hub, principal, sse, reply }, id) {
    const draftItemId = id;
    const out = hub.discardDocumentDraft(principal, draftItemId);
    sse.publish({
      event: "upsert",
      scope: out.scope,
      entityKind: "draft",
      data: { id: draftItemId, artifactId: out.artifactId },
    });
    reply(200, out);
  },

  "GET /api/artifacts"({ params, hub, principal, snapshot }) {
    const scope = params.get("scope");
    const limit = Number.parseInt(params.get("limit") ?? "100", 10);
    snapshot(() => ({
      artifacts: hub.listArtifacts(principal, {
        scopes: scope ? [scope] : undefined,
        limit: Number.isFinite(limit) ? limit : 100,
      }),
    }));
  },

  async "POST /api/ingest"({ req, hub, principal, sse, runner, reply }) {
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
    if (body["asDraft"] === true) {
      if (!docPath) {
        reply(400, {
          error: "RangeError",
          message: "docPath is required when proposing a draft",
        });
        return;
      }
      const out = hub.proposeDocumentDraft(principal, {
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
      reply(201, out);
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
      whySaved: String(body["whySaved"] ?? ""),
      taskContext: typeof body["taskContext"] === "string" ? body["taskContext"] : undefined,
      tags: Array.isArray(body["tags"]) ? (body["tags"] as string[]) : undefined,
    });
    reply(out.job.state === "input_required" ? 202 : 201, out);
  },

  "GET /api/jobs"({ hub, principal, snapshot }) {
    snapshot(() => ({ jobs: hub.listJobs(principal, 100) }));
  },

  "GET /api/jobs/:id"({ hub, principal, reply }, id) {
    const taskId = id;
    const job = hub.getJob(principal, taskId);
    if (!job) {
      reply(404, { error: "job_not_found" });
      return;
    }
    reply(200, { job });
  },

  "POST /api/jobs/:id/cancel"({ principal, runner, reply }, id) {
    const job = runner.cancelJob(principal, id);
    reply(200, { job });
  },

  async "POST /api/artifacts/:id/refresh"({ principal, runner, reply }, id) {
    const refreshed = await runner.refreshArtifact(principal, id);
    reply(200, { refresh: refreshed });
  },

  async "POST /api/search"({ req, hub, principal, reply }) {
    const body = await readJsonBody(req);
    const searchRes = await hub.search(principal, {
      query: String(body["query"] ?? ""),
      scopes: Array.isArray(body["scopes"]) ? (body["scopes"] as string[]) : undefined,
      modality:
        typeof body["modality"] === "string" && body["modality"]
          ? (body["modality"] as never)
          : undefined,
      freshness: body["freshness"] === "fresh_only" ? "fresh_only" : "all",
      limit: typeof body["limit"] === "number" ? body["limit"] : 15,
    });
    reply(200, searchRes);
  },

  async "POST /api/brief"({ req, hub, principal, reply }) {
    const body = await readJsonBody(req);
    const searchRes = await hub.search(principal, {
      query: String(body["topic"] ?? body["query"] ?? ""),
      scopes: Array.isArray(body["scopes"]) ? (body["scopes"] as string[]) : undefined,
      limit: 8,
    });
    const rendered = await hub.renderEvidence(
      principal,
      searchRes.hits,
      typeof body["budgetBytes"] === "number" ? body["budgetBytes"] : 9_500,
    );
    reply(200, { ...rendered, abstained: searchRes.abstained });
  },

  "GET /api/zoom"({ params, hub, principal, reply }) {
    const artifactId = params.get("artifactId") ?? undefined;
    const spanId = params.get("spanId") ?? undefined;
    const zoom = hub.zoomArtifactOrSpan(principal, {
      artifactId,
      spanId,
    });
    reply(200, zoom);
  },

  "GET /api/dossiers"({ hub, principal, snapshot }) {
    snapshot(() => ({ dossiers: hub.listDossiers(principal) }));
  },

  async "POST /api/dossiers"({ req, hub, principal, sse, reply }) {
    const body = await readJsonBody(req);
    const compiled = hub.compileDossier(principal, {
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
    reply(201, { dossier: compiled });
  },

  "GET /api/matrices"({ hub, principal, snapshot }) {
    snapshot(() => ({ matrices: hub.listComparisonMatrices(principal) }));
  },

  async "POST /api/matrices"({ req, hub, principal, sse, reply }) {
    const body = await readJsonBody(req);
    const saved = hub.upsertComparisonMatrix(principal, {
      scope: String(body["scope"] ?? ""),
      slug: String(body["slug"] ?? ""),
      title: String(body["title"] ?? ""),
      criteria: Array.isArray(body["criteria"]) ? (body["criteria"] as string[]) : [],
      cells: Array.isArray(body["cells"]) ? (body["cells"] as never) : [],
    });
    sse.publish({ event: "upsert", scope: saved.scope, entityKind: "matrix", data: saved });
    reply(201, { matrix: saved });
  },

  "GET /api/facts"({ hub, principal, snapshot }) {
    snapshot(() => ({ facts: hub.listProposedFacts(principal) }));
  },

  async "POST /api/facts"({ req, hub, principal, sse, reply }) {
    const body = await readJsonBody(req);
    const fact = hub.proposeFactCandidate(principal, {
      scope: String(body["scope"] ?? ""),
      itemId: String(body["itemId"] ?? ""),
      spanId: String(body["spanId"] ?? ""),
      proposedText: String(body["proposedText"] ?? ""),
      subjectName: typeof body["subjectName"] === "string" ? body["subjectName"] : undefined,
    });
    sse.publish({ event: "upsert", scope: fact.scope, entityKind: "fact", data: fact });
    reply(201, { fact });
  },

  async "POST /api/facts/:id/approve"({ req, hub, principal, sse, reply }, id) {
    const factId = id;
    const body = await readJsonBody(req);
    const promoted = await hub.approveFactToRelembra(principal, {
      factId,
      editedText: typeof body["editedText"] === "string" ? body["editedText"] : undefined,
    });
    sse.publish({
      event: "upsert",
      scope: promoted.scope,
      entityKind: "fact_promoted",
      data: promoted,
    });
    reply(200, { promoted });
  },

  "POST /api/facts/:id/reject"({ hub, principal, sse, reply }, id) {
    const factId = id;
    hub.rejectFactCandidate(principal, factId);
    sse.announce();
    reply(200, { rejected: factId });
  },

  "GET /api/policies"({ hub, principal, snapshot }) {
    snapshot(() => ({ policies: hub.listScopePolicies(principal) }));
  },

  async "PUT /api/policies/:id"({ req, hub, principal, sse, reply }, id) {
    const targetScope = id;
    const body = await readJsonBody(req);
    const updated = hub.setScopePolicy(principal, {
      scope: targetScope,
      allowExternalFetch:
        typeof body["allowExternalFetch"] === "boolean" ? body["allowExternalFetch"] : undefined,
      cleanRoomMode:
        typeof body["cleanRoomMode"] === "string" ? (body["cleanRoomMode"] as never) : undefined,
      defaultFreshnessDays:
        typeof body["defaultFreshnessDays"] === "number" ? body["defaultFreshnessDays"] : undefined,
    });
    sse.publish({ event: "upsert", scope: targetScope, entityKind: "policy", data: updated });
    reply(200, { policy: updated });
  },

  "GET /api/audit"({ hub, principal, reply }) {
    // Reads add audit rows and publish no event, so this answer never counts as current.
    reply(200, {
      audit: hub.listAuditReads(principal, 100),
      securityEvents: hub.listSecurityEvents(principal, 100),
    });
  },

  async "POST /api/purge/plan"({ req, hub, principal, reply }) {
    const body = await readJsonBody(req);
    const plan = hub.planPurge(principal, String(body["artifactId"] ?? ""));
    reply(200, { plan });
  },

  async "POST /api/purge/execute"({ req, hub, principal, sse, reply }) {
    const body = await readJsonBody(req);
    const receipt = await hub.executePurge(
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
    reply(200, { receipt });
  },

  async "POST /api/purge/resume"({ hub, principal, sse, reply }) {
    const result = await hub.resumePartialPurges(principal);
    sse.announce();
    reply(200, { resume: result });
  },

  "GET /api/cemetery"({ hub, principal, reply }) {
    // Searches change these counts and publish no event, as with the audit above.
    reply(200, { stats: hub.getCemeteryStats(principal) });
  },

  "GET /api/relembra/stats"({ hub, principal, reply }) {
    reply(200, hub.memoryStats(principal));
  },

  async "GET /api/relembra/wake"({ params, hub, principal, reply }) {
    const scope = params.get("scope") ?? undefined;
    const rendered = await hub.relembra.wake(principal, scope ? { scope } : {});
    reply(200, rendered);
  },

  async "POST /api/relembra/supersede"({ req, hub, principal, sse, reply }) {
    const body = await readJsonBody(req);
    const memoryId = trimmedString(body, "memoryId") ?? "";
    const text = typeof body["text"] === "string" ? body["text"] : "";
    if (!memoryId || !text.trim()) {
      reply(400, {
        error: "RangeError",
        message: "memoryId and text are required",
      });
      return;
    }
    const mem = await hub.relembra.supersede(principal, {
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
    reply(200, { superseded: memoryId, memory: mem });
  },

  async "POST /api/relembra/find"({ req, hub, principal, reply }) {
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
          hub.relembra.find(principal, queryInput),
          hub.relembra.findRendering(principal, queryInput),
        ])
      : [await hub.relembra.find(principal, queryInput), undefined];
    reply(200, {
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
  },
};

// Match the raw path first. A policy scope may contain slashes (literal or encoded),
// and malformed escapes on an unknown path must still answer 404.
const exactRoutes = new Map(Object.entries(routes).filter(([path]) => !path.includes(":id")));
const variableRoutes = Object.entries(routes)
  .filter(([path]) => path.includes(":id"))
  .map(([path, handle]) => {
    const marker = path.indexOf(":id");
    return { prefix: path.slice(0, marker), suffix: path.slice(marker + 3), handle };
  });

export function dispatchRoute(method: string, pathname: string, ctx: Context) {
  const key = `${method} ${pathname}`;
  const exact = exactRoutes.get(key);
  if (exact) return exact(ctx, "");
  for (const { prefix, suffix, handle } of variableRoutes) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) {
      const raw = key.slice(prefix.length, key.length - suffix.length);
      return handle(ctx, decodePathSegment(raw));
    }
  }
  ctx.reply(404, { error: "not_found" });
}
