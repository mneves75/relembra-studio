import { randomUUID } from "node:crypto";
import { MCP_SUPPORTED_VERSIONS, MemoryNotFoundError, ScopeDeniedError } from "relembra";
import type { IngestJobRunner } from "../connectors/runner.js";
import { escapeXmlEvidence } from "../db/database.js";
import type { StudioHub } from "../db/hub.js";
import { LicenseFirewallError } from "../security/policy.js";
import { sanitizeDiagnosticMessage } from "../security/secrets.js";
import type { ComparisonCellInput, DossierClaimInput, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";
import {
  STUDIO_MCP_INSTRUCTIONS,
  STUDIO_MCP_PROTOCOL_VERSION,
  STUDIO_MCP_SUPPORTED_VERSIONS,
  STUDIO_TOOL_MANIFEST,
} from "./manifest.js";

export const MAX_PENDING_REQUESTS = 64;
export const MAX_MCP_LINE_BYTES = 4 * 1024 * 1024;
export const JSONRPC_OVERLOADED = -31000;

interface JsonRpcRequest {
  readonly jsonrpc?: string | undefined;
  readonly id?: string | number | null | undefined;
  readonly method?: string | undefined;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}

function isValidRpcId(v: unknown): v is string | number | null {
  return v === null || typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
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

interface JsonSchemaProperty {
  readonly type?: string | undefined;
  readonly enum?: readonly unknown[] | undefined;
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly minItems?: number | undefined;
  readonly maxItems?: number | undefined;
  readonly items?:
    | {
        readonly type?: string | undefined;
        readonly minLength?: number | undefined;
        readonly maxLength?: number | undefined;
      }
    | undefined;
}

interface StrictToolSchema {
  readonly properties: Readonly<Record<string, JsonSchemaProperty>>;
  readonly required: readonly string[];
}

const TOOL_SCHEMAS = new Map<string, StrictToolSchema>(
  STUDIO_TOOL_MANIFEST.map((tool): [string, StrictToolSchema] => {
    const schema = tool.inputSchema as {
      readonly properties?: Readonly<Record<string, JsonSchemaProperty>>;
      readonly required?: readonly string[];
    };
    return [
      tool.name,
      {
        properties: schema.properties ?? {},
        required: schema.required ?? [],
      },
    ];
  }),
);

function validatePropertyValue(
  toolName: string,
  key: string,
  val: unknown,
  spec: JsonSchemaProperty,
): void {
  if (spec.enum !== undefined && !spec.enum.includes(val)) {
    throw new RangeError(`Invalid value for argument "${key}" in tool "${toolName}"`);
  }
  if (spec.type === "string") {
    if (typeof val !== "string") {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be a string`);
    }
    if (spec.minLength !== undefined && val.trim().length < spec.minLength) {
      throw new RangeError(
        `Argument "${key}" in tool "${toolName}" must be at least ${spec.minLength} non-whitespace characters`,
      );
    }
    if (spec.maxLength !== undefined && val.length > spec.maxLength) {
      throw new RangeError(
        `Argument "${key}" in tool "${toolName}" must be at most ${spec.maxLength} characters`,
      );
    }
    return;
  }
  if (spec.type === "integer") {
    if (typeof val !== "number" || !Number.isInteger(val)) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be an integer`);
    }
    if (spec.minimum !== undefined && val < spec.minimum) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be >= ${spec.minimum}`);
    }
    if (spec.maximum !== undefined && val > spec.maximum) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be <= ${spec.maximum}`);
    }
    return;
  }
  if (spec.type === "number") {
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be a finite number`);
    }
    if (spec.minimum !== undefined && val < spec.minimum) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be >= ${spec.minimum}`);
    }
    if (spec.maximum !== undefined && val > spec.maximum) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be <= ${spec.maximum}`);
    }
    return;
  }
  if (spec.type === "boolean") {
    if (typeof val !== "boolean") {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be a boolean`);
    }
    return;
  }
  if (spec.type === "array") {
    if (!Array.isArray(val)) {
      throw new RangeError(`Argument "${key}" in tool "${toolName}" must be an array`);
    }
    if (spec.minItems !== undefined && val.length < spec.minItems) {
      throw new RangeError(
        `Argument "${key}" in tool "${toolName}" must contain at least ${spec.minItems} item(s)`,
      );
    }
    if (spec.maxItems !== undefined && val.length > spec.maxItems) {
      throw new RangeError(
        `Argument "${key}" in tool "${toolName}" must contain at most ${spec.maxItems} items`,
      );
    }
    const itemType = spec.items?.type;
    if (itemType === "string") {
      for (const item of val) {
        if (typeof item !== "string") {
          throw new RangeError(`Argument "${key}" in tool "${toolName}" must contain only strings`);
        }
        if (spec.items?.minLength !== undefined && item.trim().length < spec.items.minLength) {
          throw new RangeError(
            `Each item of "${key}" in tool "${toolName}" must be at least ${spec.items.minLength} non-whitespace characters`,
          );
        }
        if (spec.items?.maxLength !== undefined && item.length > spec.items.maxLength) {
          throw new RangeError(
            `Each item of "${key}" in tool "${toolName}" must be at most ${spec.items.maxLength} characters`,
          );
        }
      }
    } else if (itemType === "object") {
      for (const item of val) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          throw new RangeError(`Argument "${key}" in tool "${toolName}" must contain only objects`);
        }
      }
    }
  }
}

export function validateToolArguments(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): void {
  const schema = TOOL_SCHEMAS.get(toolName);
  if (!schema) return;
  for (const [key, val] of Object.entries(args)) {
    if (val === undefined) continue;
    const spec = schema.properties[key];
    if (!spec) {
      throw new RangeError(`Unknown argument "${key}" for tool "${toolName}"`);
    }
    validatePropertyValue(toolName, key, val, spec);
  }
  for (const req of schema.required) {
    if (args[req] === undefined) {
      throw new RangeError(`Missing required argument "${req}" for tool "${toolName}"`);
    }
  }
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

function asOptionalNonEmptyString(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim() === "") {
    throw new RangeError(`${field} must be a non-empty string`);
  }
  return v;
}

function asOptionalNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asOptionalNonNegInt(v: unknown, field: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new RangeError(`${field} must be a non-negative integer`);
  }
  return v;
}

function asOptionalPosInt(v: unknown, field: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    throw new RangeError(`${field} must be a positive integer`);
  }
  return v;
}

function asPosInt(v: unknown, field: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    throw new RangeError(`${field} must be a positive integer`);
  }
  return v;
}

function asOptionalStrictStringArray(v: unknown, field: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new RangeError(`${field} must be an array of non-empty strings`);
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new RangeError(`${field} must contain only non-empty strings`);
    }
    out.push(item);
  }
  return out;
}

function asOptionalStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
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
    if (Buffer.byteLength(rawLine, "utf8") > MAX_MCP_LINE_BYTES) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: `Invalid Request: frame exceeds ${MAX_MCP_LINE_BYTES} byte limit`,
        },
      };
    }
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
    return this.dispatch(parsed, principal);
  }

  async dispatch(rawReq: unknown, principal: StudioPrincipal): Promise<JsonRpcResponse | null> {
    if (rawReq === null || typeof rawReq !== "object" || Array.isArray(rawReq)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const reqRec = rawReq as Record<string, unknown>;
    const hasIdField = Object.hasOwn(reqRec, "id") && reqRec["id"] !== undefined;
    if (hasIdField && !isValidRpcId(reqRec["id"])) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const id = hasIdField ? (reqRec["id"] as string | number | null) : null;
    const isNotification = !hasIdField;

    if (
      reqRec["jsonrpc"] !== "2.0" ||
      typeof reqRec["method"] !== "string" ||
      reqRec["method"].trim() === ""
    ) {
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }

    const rawParams = reqRec["params"];
    if (
      rawParams !== undefined &&
      (rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams))
    ) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: params must be an object" },
      };
    }

    const req: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: isNotification ? undefined : id,
      method: reqRec["method"] as string,
      params: (rawParams as Readonly<Record<string, unknown>> | undefined) ?? {},
    };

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
      const result = await this.handleMethod(req.method as string, req.params ?? {}, principal);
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
          message: escapeXmlEvidence(sanitizeDiagnosticMessage(rpcErr.message ?? String(err))),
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
          tasks: { cancel: {} },
        },
        serverInfo: { name: "relembra-studio", version: STUDIO_VERSION },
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
          tasks: { cancel: {} },
        },
        serverInfo: { name: "relembra-studio", version: STUDIO_VERSION },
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
      const rawArgs = params["arguments"];
      if (
        rawArgs !== undefined &&
        (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
      ) {
        throw new RangeError("arguments must be a JSON object");
      }
      const args = (rawArgs ?? {}) as Readonly<Record<string, unknown>>;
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
      const message = escapeXmlEvidence(
        sanitizeDiagnosticMessage(err instanceof Error ? err.message : String(err)),
      );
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
    validateToolArguments(name, args);
    switch (name) {
      // ----------------------------------------------------------- Layer 3 native Relembra tools
      case "wake": {
        const scope = asOptionalString(args["scope"]);
        const budgetBytes =
          asOptionalNumber(args["budgetBytes"]) ?? asOptionalNumber(args["budget"]);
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
        const budgetBytes =
          asOptionalNumber(args["budgetBytes"]) ?? asOptionalNumber(args["budget"]);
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
        const budgetBytes =
          asOptionalNumber(args["budgetBytes"]) ?? asOptionalNumber(args["budget"]);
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

      case "supersede": {
        const memoryId = asString(args["memoryId"], "memoryId");
        const text = asString(args["text"], "text");
        const mem = await this.hub.relembra.supersede(principal, {
          memoryId,
          text,
          opId: asOptionalString(args["opId"]) ?? `mcp_sup_${randomUUID()}`,
          ...(typeof args["pinned"] === "boolean" ? { pinned: args["pinned"] } : {}),
          provenance: {
            ...principal.provenance,
            trust: principal.trustCeiling === "owner" ? "owner" : "agent",
          },
        });
        return {
          content: [
            { type: "text", text: `Superseded ${memoryId} with memory ${mem.id} in ${mem.scope}` },
          ],
          structuredContent: { superseded: memoryId, memory: mem },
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
          docPath: asOptionalNonEmptyString(args["docPath"], "docPath"),
          expectedRevision: asOptionalNonNegInt(args["expectedRevision"], "expectedRevision"),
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
          occurredAt: asOptionalNonEmptyString(args["occurredAt"], "occurredAt"),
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

      case "kb_recall": {
        const res = await this.hub.recall(principal, {
          query: asString(args["query"], "query"),
          altQueries: asOptionalStrictStringArray(args["altQueries"], "altQueries"),
          scopes: asOptionalStrictStringArray(args["scopes"], "scopes"),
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
          cleanRoomMode: asOptionalString(args["cleanRoomMode"]) as
            | "strict_mit"
            | "standard"
            | "unrestricted"
            | undefined,
          limit: asOptionalNumber(args["limit"]),
          maxPerArtifact: asOptionalNumber(args["maxPerArtifact"]),
          budgetBytes: asOptionalNumber(args["budgetBytes"]),
          explain: args["explain"] === true,
        });
        return {
          xmlContent: true,
          content: [{ type: "text", text: res.renderedXml }],
          structuredContent: {
            query: res.query,
            queriesUsed: res.queriesUsed,
            scopes: res.scopes,
            effectiveCleanRoomMode: res.effectiveCleanRoomMode,
            abstained: res.abstained,
            abstainReason: res.abstainReason ?? null,
            curatedMemories: res.curatedMemories,
            canonicalDocs: res.canonicalDocs,
            dossiers: res.dossiers,
            rawEvidence: res.rawEvidence,
            pendingCounts: res.pendingCounts,
            ...(res.explain !== undefined ? { explain: res.explain } : {}),
          },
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
              publishedAt: h.publishedAt,
              ingestedAt: h.ingestedAt,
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
            supersedesMemoryId: asOptionalString(args["supersedesMemoryId"]),
          });
          return {
            content: [
              {
                type: "text",
                text: promoted.supersededMemoryId
                  ? `Promoted fact ${factId} to relembra memory ${promoted.memoryId} (superseding ${promoted.supersededMemoryId})`
                  : `Promoted fact ${factId} to relembra memory ${promoted.memoryId}`,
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

      case "kb_doc": {
        const action = asString(args["action"], "action");
        const scope = asOptionalString(args["scope"]);
        const docPath = asOptionalNonEmptyString(args["docPath"], "docPath");
        const artifactId = asOptionalString(args["artifactId"]);
        if (action === "list") {
          const docs = this.hub.listLivingDocuments(principal, {
            scopes: scope ? [scope] : undefined,
            prefix: asOptionalString(args["prefix"]),
            limit: asOptionalNumber(args["limit"]),
          });
          return {
            content: [{ type: "text", text: `Found ${docs.length} living documents` }],
            structuredContent: { documents: docs },
          };
        }
        if (action === "put") {
          const targetScope = asString(args["scope"], "scope");
          const targetPath = asString(args["docPath"], "docPath");
          const text = asString(args["text"], "text");
          const whySaved = asString(args["whySaved"], "whySaved");
          const out = await this.runner.submitAndWait(principal, {
            scope: targetScope,
            opId: asOptionalString(args["opId"]) ?? `mcp_doc_${randomUUID()}`,
            modality: "local_doc",
            docPath: targetPath,
            title: asOptionalString(args["title"]) ?? targetPath,
            text,
            whySaved,
            expectedRevision: asOptionalNonNegInt(args["expectedRevision"], "expectedRevision"),
            taskContext: asOptionalString(args["taskContext"]),
            tags: asOptionalStringArray(args["tags"]),
          });
          return {
            content: [
              {
                type: "text",
                text: out.artifact
                  ? `Saved ${out.artifact.canonicalKey} (${out.artifact.id}) via task ${out.job.taskId}`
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
        if (action === "history") {
          const history = this.hub.listArtifactRevisions(principal, { artifactId, scope, docPath });
          return {
            content: [
              {
                type: "text",
                text: `${history.artifact.canonicalKey}: ${history.revisions.length} revisions`,
              },
            ],
            structuredContent: history,
          };
        }
        if (action === "diff") {
          const diff = this.hub.diffArtifactRevisions(
            principal,
            { artifactId, scope, docPath },
            {
              fromRevision: asOptionalNonNegInt(args["fromRevision"], "fromRevision"),
              toRevision: asOptionalPosInt(args["toRevision"], "toRevision"),
              draftItemId: asOptionalString(args["draftItemId"]),
            },
          );
          return {
            content: [
              {
                type: "text",
                text:
                  diff.unified ||
                  `No changes between v${diff.fromRevision} and v${diff.toRevision}`,
              },
            ],
            structuredContent: { diff },
          };
        }
        if (action === "propose_draft") {
          const proposed = this.hub.proposeDocumentDraft(principal, {
            scope: asString(args["scope"], "scope"),
            docPath: asString(args["docPath"], "docPath"),
            title: asOptionalString(args["title"]),
            text: asString(args["text"], "text"),
            whySaved: asString(args["whySaved"], "whySaved"),
            expectedRevision: asOptionalNonNegInt(args["expectedRevision"], "expectedRevision"),
            taskContext: asOptionalString(args["taskContext"]),
            tags: asOptionalStringArray(args["tags"]),
            opId: asOptionalString(args["opId"]) ?? `mcp_draft_${randomUUID()}`,
          });
          return {
            content: [
              {
                type: "text",
                text: `Proposed draft ${proposed.draft.itemId} for ${proposed.artifact.canonicalKey} (+${proposed.diff.addedLines}/-${proposed.diff.removedLines})`,
              },
            ],
            structuredContent: proposed,
          };
        }
        if (action === "list_drafts") {
          const drafts = this.hub.listDocumentDrafts(principal, {
            scopes: scope ? [scope] : undefined,
            artifactId,
          });
          return {
            content: [{ type: "text", text: `Found ${drafts.length} open drafts` }],
            structuredContent: { drafts },
          };
        }
        if (action === "publish_draft") {
          const published = this.hub.publishDocumentDraft(principal, {
            draftItemId: asString(args["draftItemId"], "draftItemId"),
            expectedRevision: asOptionalNonNegInt(args["expectedRevision"], "expectedRevision"),
            force: args["force"] === true,
            whySaved: asOptionalString(args["whySaved"]),
            opId: asOptionalString(args["opId"]),
          });
          return {
            content: [
              {
                type: "text",
                text: `Published ${published.artifact.canonicalKey} revision v${published.publishedRevision}`,
              },
            ],
            structuredContent: published,
          };
        }
        if (action === "discard_draft") {
          const discarded = this.hub.discardDocumentDraft(
            principal,
            asString(args["draftItemId"], "draftItemId"),
          );
          return {
            content: [{ type: "text", text: `Discarded draft ${discarded.discarded}` }],
            structuredContent: discarded,
          };
        }
        if (action === "rollback") {
          const rolled = this.hub.rollbackArtifactRevision(principal, {
            artifactId,
            scope,
            docPath,
            toRevision: asPosInt(args["toRevision"], "toRevision"),
            whySaved: asString(args["whySaved"], "whySaved"),
            expectedRevision: asOptionalNonNegInt(args["expectedRevision"], "expectedRevision"),
            opId: asOptionalString(args["opId"]),
          });
          return {
            content: [
              {
                type: "text",
                text: `Rolled back ${rolled.artifact.canonicalKey} to v${rolled.restoredFromRevision} as v${rolled.newRevision}`,
              },
            ],
            structuredContent: rolled,
          };
        }
        throw new RangeError(`Unsupported kb_doc action: ${action}`);
      }

      default:
        throw new RangeError(`Unknown tool: ${name}`);
    }
  }
}
