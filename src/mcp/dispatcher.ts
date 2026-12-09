import { randomUUID } from "node:crypto";
import { MCP_SUPPORTED_VERSIONS, MemoryNotFoundError, ScopeDeniedError } from "relembra";
import type { IngestJobRunner } from "../connectors/runner.js";
import { escapeXmlEvidence } from "../db/database.js";
import type { StudioHub } from "../db/hub.js";
import { LicenseFirewallError } from "../security/policy.js";
import type {
  ComparisonCellInput,
  DossierClaimInput,
  SessionRole,
  SessionTurnInput,
  StudioPrincipal,
} from "../types.js";
import {
  STUDIO_MCP_INSTRUCTIONS,
  STUDIO_MCP_PROTOCOL_VERSION,
  STUDIO_MCP_SUPPORTED_VERSIONS,
  STUDIO_TOOL_MANIFEST,
} from "./manifest.js";

export const MAX_PENDING_REQUESTS = 64;
export const JSONRPC_OVERLOADED = -31000;

interface JsonRpcRequest {
  readonly jsonrpc?: string | undefined;
  readonly id?: string | number | null | undefined;
  readonly method?: string | undefined;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

function asString(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim() === "") {
    throw new RangeError(`${field} must be a non-empty string`);
  }
  return v;
}

function asOptionalString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asOptionalStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
}

function asOptionalSessionRole(v: unknown): SessionRole | undefined {
  if (v === undefined) return undefined;
  if (v === "user" || v === "assistant" || v === "tool" || v === "system") return v;
  throw new RangeError(`invalid session role: ${String(v)}`);
}

function parseSessionTurns(v: unknown): readonly SessionTurnInput[] {
  if (!Array.isArray(v)) throw new RangeError("turns must be an array");
  return v.map((raw, idx) => {
    if (!raw || typeof raw !== "object") {
      throw new RangeError(`turns[${idx}] must be an object`);
    }
    const row = raw as Record<string, unknown>;
    const role = asOptionalSessionRole(row["role"]);
    if (!role) throw new RangeError(`turns[${idx}].role is required`);
    const content = row["content"];
    if (typeof content !== "string") {
      throw new RangeError(`turns[${idx}].content must be a string`);
    }
    const turnIndex = asOptionalNumber(row["turnIndex"]);
    const createdAt = asOptionalNumber(row["createdAt"]);
    return {
      role,
      content,
      ...(turnIndex !== undefined ? { turnIndex } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  });
}

function mapTaskStatus(state: string): string {
  if (state === "queued" || state === "working") return "working";
  return state;
}

function escapeCaMeLValue(value: unknown): unknown {
  if (typeof value === "string") {
    return escapeXmlEvidence(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => escapeCaMeLValue(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = escapeCaMeLValue(v);
    }
    return out;
  }
  return value;
}

interface InternalToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly structuredContent?: unknown;
  readonly xmlContent?: boolean | undefined;
}

export class StudioMcpDispatcher {
  private readonly hub: StudioHub;
  private readonly runner: IngestJobRunner;
  private pendingRequests = 0;

  constructor(options: { readonly hub: StudioHub; readonly runner: IngestJobRunner }) {
    this.hub = options.hub;
    this.runner = options.runner;
  }

  async handleRawLine(
    rawLine: string,
    principal: StudioPrincipal,
  ): Promise<JsonRpcResponse | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
    }
    return this.dispatch(parsed as JsonRpcRequest, principal);
  }

  async dispatch(req: JsonRpcRequest, principal: StudioPrincipal): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;
    const isNotification = req.id === undefined;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }

    if (req.method === "notifications/initialized") {
      return null;
    }

    if (this.pendingRequests >= MAX_PENDING_REQUESTS) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: JSONRPC_OVERLOADED,
          message: `OVERLOADED: pending requests limit (${MAX_PENDING_REQUESTS}) exceeded`,
        },
      };
    }

    this.pendingRequests += 1;
    try {
      const result = await this.handleMethod(req.method, req.params ?? {}, principal);
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (isNotification) return null;
      const rpcErr = err as { code?: number; message?: string };
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: typeof rpcErr.code === "number" ? rpcErr.code : -32602,
          message: escapeXmlEvidence(rpcErr.message ?? String(err)),
        },
      };
    } finally {
      this.pendingRequests -= 1;
    }
  }

  private async handleMethod(
    method: string,
    params: Readonly<Record<string, unknown>>,
    principal: StudioPrincipal,
  ): Promise<unknown> {
    if (method === "initialize") {
      const requestedVersion = params["protocolVersion"];
      if (requestedVersion !== undefined && typeof requestedVersion !== "string") {
        throw Object.assign(new Error("Invalid params: protocolVersion must be a string"), {
          code: -32602,
        });
      }
      const negotiatedVersion =
        typeof requestedVersion === "string" &&
        (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : STUDIO_MCP_PROTOCOL_VERSION;
      return {
        protocolVersion: negotiatedVersion,
        capabilities: {
          tools: { listChanged: false },
          tasks: { list: true, cancel: true },
        },
        serverInfo: { name: "relembra-studio", version: "0.1.0" },
        instructions: STUDIO_MCP_INSTRUCTIONS,
      };
    }

    if (method === "ping") return {};

    if (method === "server/discover") {
      return {
        protocolVersion: STUDIO_MCP_PROTOCOL_VERSION,
        supportedProtocolVersions: STUDIO_MCP_SUPPORTED_VERSIONS,
        capabilities: {
          tools: { listChanged: false },
          tasks: { list: true, cancel: true },
        },
        serverInfo: { name: "relembra-studio", version: "0.1.0" },
        principal: {
          id: principal.id,
          actorKind: principal.actorKind,
          cleanRoomMode: principal.cleanRoomMode,
          readable: principal.readable,
          writable: principal.writable,
        },
        tools: STUDIO_TOOL_MANIFEST,
      };
    }

    if (method === "tools/list") {
      return { tools: STUDIO_TOOL_MANIFEST };
    }

    if (method === "tasks/get") {
      const taskId = asString(params["taskId"], "taskId");
      const job = this.runner.getJob(principal, taskId);
      if (!job) {
        throw Object.assign(new Error(`Task not found: ${taskId}`), { code: -32602 });
      }
      let parsedResult: unknown = null;
      if (job.resultJson) {
        try {
          parsedResult = JSON.parse(job.resultJson);
        } catch {
          parsedResult = job.resultJson;
        }
      }
      return escapeCaMeLValue({
        taskId: job.taskId,
        status: mapTaskStatus(job.state),
        state: job.state,
        progressPct: job.progressPct,
        stage: job.stage,
        artifactId: job.artifactId,
        errorCode: job.errorCode,
        errorDetail: job.errorDetail ?? null,
        result: parsedResult,
      });
    }

    if (method === "tasks/update") {
      const taskId = asString(params["taskId"], "taskId");
      const action = asOptionalString(params["action"]);
      if (action === "cancel") {
        return escapeCaMeLValue(this.runner.cancelJob(principal, taskId));
      }
      const job = this.runner.getJob(principal, taskId);
      if (!job) throw Object.assign(new Error(`Task not found: ${taskId}`), { code: -32602 });
      return escapeCaMeLValue(job);
    }

    if (method === "tasks/cancel") {
      const taskId = asString(params["taskId"], "taskId");
      const job = this.runner.cancelJob(principal, taskId);
      return escapeCaMeLValue({
        taskId: job.taskId,
        status: mapTaskStatus(job.state),
        state: job.state,
      });
    }

    if (method === "tools/call") {
      const name = asString(params["name"], "name");
      const args = (params["arguments"] ?? {}) as Readonly<Record<string, unknown>>;
      return this.callTool(name, args, principal);
    }

    throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }

  private async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    principal: StudioPrincipal,
  ): Promise<Record<string, unknown>> {
    try {
      const data = await this.executeTool(name, args, principal);
      const safeContent = data.xmlContent
        ? data.content
        : data.content.map((c) => ({ ...c, text: escapeXmlEvidence(c.text) }));
      return {
        content: safeContent,
        ...(data.structuredContent !== undefined
          ? { structuredContent: escapeCaMeLValue(data.structuredContent) }
          : {}),
      };
    } catch (err) {
      const code =
        err instanceof ScopeDeniedError
          ? "scope_denied"
          : err instanceof LicenseFirewallError
            ? "license_firewall"
            : err instanceof MemoryNotFoundError
              ? "not_found"
              : err instanceof Error
                ? err.name
                : "tool_error";
      const message = escapeXmlEvidence(err instanceof Error ? err.message : String(err));
      return {
        isError: true,
        content: [{ type: "text", text: `${code}: ${message}` }],
        structuredContent: { errorCode: code, message },
      };
    }
  }

  private async executeTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    principal: StudioPrincipal,
  ): Promise<InternalToolResult> {
    switch (name) {
      // ----------------------------------------------------------- Layer 3 native Relembra tools
      case "wake": {
        const scope = asOptionalString(args["scope"]);
        const budgetBytes = asOptionalNumber(args["budgetBytes"]);
        const rendered = await this.hub.relembra.wake(principal, {
          ...(scope !== undefined ? { scope } : {}),
          ...(budgetBytes !== undefined ? { budgetBytes } : {}),
        });
        return {
          xmlContent: true,
          content: [{ type: "text", text: rendered.text }],
          structuredContent: {
            memoryIds: rendered.memoryIds,
          },
        };
      }

      case "find": {
        const query = asString(args["query"], "query");
        const scope = asOptionalString(args["scope"]);
        const limit = asOptionalNumber(args["limit"]);
        const budgetBytes = asOptionalNumber(args["budgetBytes"]);
        const rendered = await this.hub.relembra.findRendering(principal, {
          query,
          ...(scope !== undefined ? { scope } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(budgetBytes !== undefined ? { budgetBytes } : {}),
        });
        return {
          xmlContent: true,
          content: [{ type: "text", text: rendered.text }],
          structuredContent: {
            memoryIds: rendered.memoryIds,
          },
        };
      }

      case "brief": {
        const topic = asString(args["topic"], "topic");
        const scope = asOptionalString(args["scope"]);
        const budgetBytes = asOptionalNumber(args["budgetBytes"]);
        const rendered = await this.hub.relembra.brief(principal, {
          topic,
          ...(scope !== undefined ? { scope } : {}),
          ...(budgetBytes !== undefined ? { budgetBytes } : {}),
        });
        return {
          xmlContent: true,
          content: [{ type: "text", text: rendered.text }],
          structuredContent: {
            memoryIds: rendered.memoryIds,
          },
        };
      }

      case "note": {
        const scope = asString(args["scope"], "scope");
        const text = asString(args["text"], "text");
        const mem = await this.hub.relembra.note(principal, {
          scope,
          text,
          opId: asOptionalString(args["opId"]) ?? `mcp_note_${randomUUID()}`,
          ...(typeof args["pinned"] === "boolean" ? { pinned: args["pinned"] } : {}),
          provenance: {
            ...principal.provenance,
            trust: principal.trustCeiling === "owner" ? "owner" : "agent",
          },
        });
        return {
          content: [{ type: "text", text: `Recorded memory ${mem.id} in ${mem.scope}` }],
          structuredContent: { memory: mem },
        };
      }

      case "retract": {
        const memoryId = asString(args["memoryId"], "memoryId");
        await this.hub.relembra.retract(principal, { memoryId });
        return {
          content: [{ type: "text", text: `Retracted memory ${memoryId}` }],
          structuredContent: { retracted: memoryId },
        };
      }

      // ----------------------------------------------------------- Layer 1/2 Studio Hub tools
      case "kb_ingest": {
        const scope = asString(args["scope"], "scope");
        const opId = asString(args["opId"], "opId");
        const whySaved = asString(args["whySaved"], "whySaved");
        const req = {
          scope,
          opId,
          whySaved,
          modality: asOptionalString(args["modality"]) as
            | "web_article"
            | "link"
            | "pdf_paper"
            | "video"
            | "github_repo"
            | "local_doc"
            | "agent_note"
            | undefined,
          url: asOptionalString(args["url"]),
          filePath: asOptionalString(args["filePath"]),
          rawBytesBase64: asOptionalString(args["rawBytesBase64"]),
          title: asOptionalString(args["title"]),
          text: typeof args["text"] === "string" ? args["text"] : undefined,
          authorOrChannel: asOptionalString(args["authorOrChannel"]),
          taskContext: asOptionalString(args["taskContext"]),
          tags: asOptionalStringArray(args["tags"]),
        };
        if (args["async"] === true) {
          const queued = this.runner.submitAsync(principal, req);
          return {
            content: [{ type: "text", text: `Queued task ${queued.job.taskId} in ${scope}` }],
            structuredContent: {
              taskId: queued.job.taskId,
              status: mapTaskStatus(queued.job.state),
              job: queued.job,
            },
          };
        }
        const out = await this.runner.submitAndWait(principal, req);
        return {
          content: [
            {
              type: "text",
              text: out.artifact
                ? `Ingested ${out.artifact.canonicalKey} (${out.artifact.id}) via task ${out.job.taskId}`
                : `Task ${out.job.taskId} ended in state ${out.job.state}`,
            },
          ],
          structuredContent: {
            taskId: out.job.taskId,
            job: out.job,
            artifact: out.artifact ?? null,
          },
        };
      }

      case "kb_status": {
        const taskId = asOptionalString(args["taskId"]);
        if (taskId) {
          const job = this.runner.getJob(principal, taskId);
          if (!job) throw new MemoryNotFoundError();
          return {
            content: [
              { type: "text", text: `Task ${job.taskId}: ${job.state} (${job.progressPct}%)` },
            ],
            structuredContent: { job },
          };
        }
        const limit = asOptionalNumber(args["limit"]) ?? 50;
        const jobs = this.hub.listJobs(principal, limit);
        const artifacts = this.hub.listArtifacts(principal, {
          scopes: asOptionalString(args["scope"])
            ? [asOptionalString(args["scope"]) as string]
            : undefined,
          limit,
        });
        return {
          content: [
            { type: "text", text: `Status: ${jobs.length} jobs, ${artifacts.length} artifacts` },
          ],
          structuredContent: { jobs, artifacts },
        };
      }

      case "kb_search": {
        const query = asString(args["query"], "query");
        const searchRes = await this.hub.search(principal, {
          query,
          scopes: asOptionalStringArray(args["scopes"]),
          modality: asOptionalString(args["modality"]) as
            | "web_article"
            | "link"
            | "pdf_paper"
            | "video"
            | "github_repo"
            | "local_doc"
            | "agent_note"
            | undefined,
          freshness: asOptionalString(args["freshness"]) as "fresh_only" | "all" | undefined,
          asOf: asOptionalNumber(args["asOf"]),
          limit: asOptionalNumber(args["limit"]),
          minScore: asOptionalNumber(args["minScore"]),
          mode: asOptionalString(args["mode"]) as "lexical" | "semantic" | "hybrid" | undefined,
          cleanRoomMode: asOptionalString(args["cleanRoomMode"]) as
            | "strict_mit"
            | "standard"
            | "unrestricted"
            | undefined,
        });
        const rendered = await this.hub.renderEvidence(
          principal,
          searchRes.hits,
          asOptionalNumber(args["budgetBytes"]) ?? 9_500,
        );
        return {
          xmlContent: true,
          content: [{ type: "text", text: rendered.text }],
          structuredContent: {
            abstained: searchRes.abstained,
            abstainReason: searchRes.abstainReason ?? null,
            effectiveCleanRoomMode: searchRes.effectiveCleanRoomMode,
            citations: searchRes.hits.map((h) => h.citation),
            hits: searchRes.hits.map((h) => ({
              spanId: h.spanId,
              itemId: h.itemId,
              artifactId: h.artifactId,
              scope: h.scope,
              citation: h.citation,
              trust: h.trust,
              freshnessStatus: h.freshnessStatus,
              cleanRoomTier: h.cleanRoomTier,
              escapedText: h.text,
              score: h.score,
            })),
            nearMisses: searchRes.nearMisses.map((nm) => ({
              spanId: nm.spanId,
              citation: nm.citation,
              score: nm.score,
            })),
          },
        };
      }

      case "kb_brief": {
        const topic = asString(args["topic"], "topic");
        const searchRes = await this.hub.search(principal, {
          query: topic,
          scopes: asOptionalStringArray(args["scopes"]),
          modality: asOptionalString(args["modality"]) as
            | "web_article"
            | "link"
            | "pdf_paper"
            | "video"
            | "github_repo"
            | "local_doc"
            | "agent_note"
            | undefined,
          limit: 8,
        });
        const rendered = await this.hub.renderEvidence(
          principal,
          searchRes.hits,
          asOptionalNumber(args["budgetBytes"]) ?? 9_500,
        );
        return {
          xmlContent: true,
          content: [{ type: "text", text: rendered.text }],
          structuredContent: {
            abstained: searchRes.abstained,
            spanIds: rendered.spanIds,
          },
        };
      }

      case "kb_zoom": {
        const zoom = this.hub.zoomArtifactOrSpan(principal, {
          artifactId: asOptionalString(args["artifactId"]),
          spanId: asOptionalString(args["spanId"]),
          requestTicket: args["requestTicket"] === true,
        });
        const rendered = await this.hub.renderEvidence(principal, zoom.spans, 24_000);
        return {
          xmlContent: true,
          content: [{ type: "text", text: rendered.text }],
          structuredContent: {
            artifact: zoom.artifact,
            tickets: zoom.tickets.map((t) => ({
              ticketId: t.ticketId,
              downloadPath: `/tickets/${t.ticketId}`,
              expiresAt: t.expiresAt,
            })),
            spanIds: zoom.spans.map((s) => s.spanId),
          },
        };
      }

      case "kb_compare": {
        const action = asString(args["action"], "action");
        if (action === "list") {
          const matrices = this.hub.listComparisonMatrices(
            principal,
            asOptionalString(args["scope"])
              ? [asOptionalString(args["scope"]) as string]
              : undefined,
          );
          return {
            content: [{ type: "text", text: `Found ${matrices.length} comparison matrices` }],
            structuredContent: { matrices },
          };
        }
        if (action === "get") {
          const slug = asString(args["slug"], "slug");
          const m = this.hub.getComparisonMatrix(principal, slug);
          if (!m) throw new MemoryNotFoundError();
          return {
            content: [{ type: "text", text: `Matrix ${m.slug}: status=${m.status}` }],
            structuredContent: { matrix: m },
          };
        }
        const scope = asString(args["scope"], "scope");
        const slug = asString(args["slug"], "slug");
        const title = asString(args["title"], "title");
        const criteria = asOptionalStringArray(args["criteria"]) ?? [];
        const cells = (Array.isArray(args["cells"]) ? args["cells"] : []) as ComparisonCellInput[];
        const saved = this.hub.upsertComparisonMatrix(principal, {
          scope,
          slug,
          title,
          criteria,
          cells,
        });
        return {
          content: [
            { type: "text", text: `Upserted matrix ${saved.slug} (${saved.cells.length} cells)` },
          ],
          structuredContent: { matrix: saved },
        };
      }

      case "kb_dossier": {
        const action = asString(args["action"], "action");
        if (action === "list") {
          const dossiers = this.hub.listDossiers(
            principal,
            asOptionalString(args["scope"])
              ? [asOptionalString(args["scope"]) as string]
              : undefined,
          );
          return {
            content: [{ type: "text", text: `Found ${dossiers.length} dossiers` }],
            structuredContent: { dossiers },
          };
        }
        if (action === "get") {
          const key = asOptionalString(args["id"]) ?? asOptionalString(args["slug"]);
          if (!key) throw new RangeError("id or slug required");
          const d = this.hub.getDossierById(principal, key);
          if (!d) throw new MemoryNotFoundError();
          return {
            xmlContent: true,
            content: [
              {
                type: "text",
                text: `<dossier slug="${escapeXmlEvidence(d.slug)}" status="${d.status}">${escapeXmlEvidence(d.bodyMarkdown)}</dossier>`,
              },
            ],
            structuredContent: {
              dossier: d,
            },
          };
        }
        const scope = asString(args["scope"], "scope");
        const slug = asString(args["slug"], "slug");
        const title = asString(args["title"], "title");
        const topicKind = (asOptionalString(args["topicKind"]) ?? "topic") as
          | "topic"
          | "entity"
          | "technology"
          | "architecture"
          | "project";
        const bodyMarkdown = asString(args["bodyMarkdown"], "bodyMarkdown");
        const claims = (Array.isArray(args["claims"]) ? args["claims"] : []) as DossierClaimInput[];
        const compiled = this.hub.compileDossier(principal, {
          scope,
          slug,
          title,
          topicKind,
          bodyMarkdown,
          claims,
        });
        return {
          content: [
            {
              type: "text",
              text: `Compiled dossier ${compiled.slug} (${compiled.claims.length} verified claims)`,
            },
          ],
          structuredContent: { dossier: compiled },
        };
      }

      case "kb_refresh": {
        const artifactId = asString(args["artifactId"], "artifactId");
        const out = await this.runner.refreshArtifact(principal, artifactId);
        return {
          content: [
            {
              type: "text",
              text: `Refreshed ${out.artifactId}: status=${out.freshnessStatus}, changed=${out.changed}`,
            },
          ],
          structuredContent: { refresh: out },
        };
      }

      case "kb_promote_candidate": {
        const action = asString(args["action"], "action");
        if (action === "list") {
          const facts = this.hub.listProposedFacts(
            principal,
            asOptionalString(args["scope"])
              ? [asOptionalString(args["scope"]) as string]
              : undefined,
          );
          return {
            content: [{ type: "text", text: `Found ${facts.length} candidate facts` }],
            structuredContent: { facts },
          };
        }
        if (action === "propose") {
          const fact = this.hub.proposeFactCandidate(principal, {
            scope: asString(args["scope"], "scope"),
            itemId: asString(args["itemId"], "itemId"),
            spanId: asString(args["spanId"], "spanId"),
            proposedText: asString(args["proposedText"], "proposedText"),
            subjectName: asOptionalString(args["subjectName"]),
            rationale: asOptionalString(args["rationale"]),
          });
          return {
            content: [
              { type: "text", text: `Proposed candidate fact ${fact.id} (status=proposed)` },
            ],
            structuredContent: { fact },
          };
        }
        if (action === "approve") {
          const factId = asString(args["factId"], "factId");
          const promoted = await this.hub.approveFactToRelembra(principal, {
            factId,
            editedText: asOptionalString(args["editedText"]),
          });
          return {
            content: [
              {
                type: "text",
                text: `Promoted fact ${factId} to relembra memory ${promoted.memoryId}`,
              },
            ],
            structuredContent: { promoted },
          };
        }
        if (action === "reject") {
          const factId = asString(args["factId"], "factId");
          this.hub.rejectFactCandidate(principal, factId);
          return {
            content: [{ type: "text", text: `Rejected candidate fact ${factId}` }],
            structuredContent: { rejected: factId },
          };
        }
        throw new RangeError(`Unsupported kb_promote_candidate action: ${action}`);
      }

      case "kb_describe": {
        const desc = await this.hub.describe(principal, asOptionalStringArray(args["scopes"]));
        const summary =
          desc.scopes.length === 0
            ? "No readable scopes."
            : desc.scopes
                .map(
                  (s) =>
                    `${s.scope}: artifacts=${s.artifactCount}(stale=${s.staleArtifacts}), spans=${s.spanCount}, dossiers=${s.dossierCount}, sessions=${s.sessionCount}(turns=${s.turnCount}), l0=${s.l0MemoryCount}`,
                )
                .join("\n");
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: desc,
        };
      }

      case "sessions_append": {
        const out = this.hub.appendSessionTurns(principal, {
          scope: asString(args["scope"], "scope"),
          externalSessionId: asString(args["externalSessionId"], "externalSessionId"),
          agentName: asOptionalString(args["agentName"]),
          startedAt: asOptionalNumber(args["startedAt"]),
          endedAt: asOptionalNumber(args["endedAt"]),
          turns: parseSessionTurns(args["turns"]),
        });
        return {
          content: [
            {
              type: "text",
              text: `Appended ${out.appended} turns to session ${out.sessionId} (total=${out.turnCount}, secretsBlocked=${out.secretsBlocked})`,
            },
          ],
          structuredContent: out,
        };
      }

      case "sessions_list": {
        const out = this.hub.listSessions(principal, {
          scopes: asOptionalStringArray(args["scopes"]),
          fromTime: asOptionalNumber(args["fromTime"]),
          toTime: asOptionalNumber(args["toTime"]),
          limit: asOptionalNumber(args["limit"]),
          offset: asOptionalNumber(args["offset"]),
        });
        const xmlBody = out.sessions
          .map(
            (s) =>
              `<session id="${escapeXmlEvidence(s.id)}" external-id="${escapeXmlEvidence(s.externalSessionId)}" scope="${escapeXmlEvidence(s.scope)}" turns="${s.turnCount}">${escapeXmlEvidence(s.preview)}</session>`,
          )
          .join("\n");
        return {
          xmlContent: true,
          content: [
            {
              type: "text",
              text: `<untrusted-evidence kind="session-list">\n${xmlBody}\n</untrusted-evidence>`,
            },
          ],
          structuredContent: out,
        };
      }

      case "sessions_search": {
        const aggRaw = asOptionalString(args["aggregate"]);
        const aggregate =
          aggRaw === undefined ||
          aggRaw === "none" ||
          aggRaw === "count_by_role" ||
          aggRaw === "count_by_session"
            ? aggRaw
            : (() => {
                throw new RangeError(`invalid aggregate: ${aggRaw}`);
              })();
        const out = this.hub.searchSessions(principal, {
          query: asString(args["query"], "query"),
          scopes: asOptionalStringArray(args["scopes"]),
          sessionIds: asOptionalStringArray(args["sessionIds"]),
          role: asOptionalSessionRole(args["role"]),
          fromTime: asOptionalNumber(args["fromTime"]),
          toTime: asOptionalNumber(args["toTime"]),
          contains: asOptionalString(args["contains"]),
          limit: asOptionalNumber(args["limit"]),
          aggregate,
        });
        const xmlBody = out.hits
          .map(
            (h) =>
              `<hit session-id="${escapeXmlEvidence(h.sessionId)}" scope="${escapeXmlEvidence(h.scope)}" turn="${h.turnIndex}" role="${h.role}">${escapeXmlEvidence(h.snippet)}</hit>`,
          )
          .join("\n");
        return {
          xmlContent: true,
          content: [
            {
              type: "text",
              text: `<untrusted-evidence kind="session-search">\n${xmlBody}\n</untrusted-evidence>`,
            },
          ],
          structuredContent: out,
        };
      }

      case "sessions_read": {
        const out = this.hub.readSessionTurns(principal, {
          sessionId: asString(args["sessionId"], "sessionId"),
          fromTurn: asOptionalNumber(args["fromTurn"]),
          toTurn: asOptionalNumber(args["toTurn"]),
          role: asOptionalSessionRole(args["role"]),
          limit: asOptionalNumber(args["limit"]),
          budgetBytes: asOptionalNumber(args["budgetBytes"]),
        });
        const xmlBody = out.turns
          .map(
            (t) =>
              `<turn index="${t.turnIndex}" role="${t.role}">${escapeXmlEvidence(t.content)}</turn>`,
          )
          .join("\n");
        return {
          xmlContent: true,
          content: [
            {
              type: "text",
              text: `<untrusted-evidence kind="session-read" session-id="${escapeXmlEvidence(out.session.id)}" scope="${escapeXmlEvidence(out.session.scope)}">\n${xmlBody}\n</untrusted-evidence>`,
            },
          ],
          structuredContent: out,
        };
      }

      default:
        throw new RangeError(`Unknown tool: ${name}`);
    }
  }
}
