import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** Below this size compression makes an answer larger. */
const MIN_COMPRESSED_BYTES = 256;

const JSON_ENCODERS = {
  br: (raw: Buffer) => brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
  gzip: (raw: Buffer) => gzipSync(raw),
  identity: (raw: Buffer) => raw,
};

/** The best encoding a client takes, or `null` when it takes none. */
export function encodingFor(accept = ""): keyof typeof JSON_ENCODERS | null {
  const weights = new Map<string, number>();
  for (const item of accept.toLowerCase().split(",")) {
    const [name, parameter] = item.split(";").map((part) => part.trim());
    if (!name) continue;
    const weight = parameter?.match(/^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/)?.[1] ?? 0;
    weights.set(name, parameter === undefined ? 1 : Number(weight));
  }
  const any = weights.get("*");
  const br = weights.get("br") ?? any ?? 0;
  const gzip = weights.get("gzip") ?? any ?? 0;
  const identity = weights.get("identity") ?? 0;
  if (br > 0 && br >= gzip && br >= identity) return "br";
  if (gzip > 0 && gzip >= identity) return "gzip";
  return (weights.get("identity") ?? any) === 0 ? null : "identity";
}

export function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
}

export function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: OutgoingHttpHeaders = {},
): void {
  applySecurityHeaders(res);
  const common = { "Cache-Control": "no-store", Vary: "Accept-Encoding", ...headers };
  const accept = req.headers["accept-encoding"];
  const coding = encodingFor(accept);
  if (!coding) {
    res.writeHead(406, common).end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(body));
  const mustEncode = encodingFor(`${accept}, br;q=0, gzip;q=0`) === null;
  const packed =
    mustEncode || raw.length >= MIN_COMPRESSED_BYTES ? JSON_ENCODERS[coding](raw) : raw;
  const wire = mustEncode || packed.length < raw.length ? packed : raw;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": wire.length,
    ...(wire === raw ? {} : { "Content-Encoding": coding }),
    ...common,
  });
  res.end(wire);
}

/** A refusal with a status of its own. */
export class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body exceeds 4 MiB limit");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  try {
    const body: unknown = raw === "" ? {} : JSON.parse(raw);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    // Refused below, like any other body that is not an object.
  }
  throw new HttpError(400, "Malformed JSON request body");
}
