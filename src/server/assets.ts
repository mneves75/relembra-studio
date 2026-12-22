import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export function encodingFor(accept = "") {
  const weights = new Map<string, number>();
  for (const item of accept.toLowerCase().split(",")) {
    const [name, parameter] = item.split(";").map((part) => part.trim());
    if (name)
      weights.set(
        name,
        parameter === undefined
          ? 1
          : Number(parameter.match(/^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/)?.[1] ?? 0),
      );
  }
  const any = weights.get("*");
  const br = weights.get("br") ?? any ?? 0;
  const gzip = weights.get("gzip") ?? any ?? 0;
  const identity = weights.get("identity") ?? 0;
  if (br > 0 && br >= gzip && br >= identity) return "br";
  if (gzip > 0 && gzip >= identity) return "gzip";
  return (weights.get("identity") ?? any) === 0 ? null : "identity";
}

/**
 * The build inlines each page's CSS and JS. Only those exact bytes run, matched by hash; there is
 * no `unsafe-inline`, so an injected script or style still does nothing.
 */
export function contentSecurityPolicy(html = ""): string {
  const hashes = (tag: "script" | "style") =>
    [...html.matchAll(new RegExp(`<${tag}(?![^>]* src=)[^>]*>([\\s\\S]*?)</${tag}>`, "g"))]
      .map(([, text = ""]) => ` 'sha256-${createHash("sha256").update(text).digest("base64")}'`)
      .join("");
  return [
    "default-src 'self'",
    `script-src 'self'${hashes("script")}`,
    `style-src 'self'${hashes("style")}`,
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

interface Asset {
  identity: Buffer;
  policy: string;
  br?: Buffer;
  gzip?: Buffer;
  tag: string;
}

// Each server owns one snapshot of the fixed UI allowlist. Build a variant only on first use.
export function createAssetSender(dir: string) {
  const assets = new Map<string, Asset>();
  return (req: IncomingMessage, res: ServerResponse, path: string, mime: string): boolean => {
    let asset = assets.get(path);
    if (!asset) {
      const file = join(dir, path.slice(1));
      if (!existsSync(file)) return false;
      const identity = readFileSync(file);
      const tag = `"${createHash("sha256").update(identity).digest("base64url")}"`;
      const policy = contentSecurityPolicy(path.endsWith(".html") ? identity.toString() : "");
      asset = { identity, policy, tag };
      assets.set(path, asset);
    }
    res.setHeader("Content-Security-Policy", asset.policy);
    res.setHeader("Vary", "Accept-Encoding");
    const coding = encodingFor(req.headers["accept-encoding"]);
    if (!coding) {
      res.writeHead(406).end();
      return true;
    }
    // Weak validation compares decoded content across all three wire encodings.
    res.setHeader("Cache-Control", "private, no-cache");
    res.setHeader("ETag", `W/${asset.tag}`);
    const validators = req.headers["if-none-match"]
      ?.split(",")
      .map((part) => part.trim().replace(/^W\//, ""));
    if (validators?.includes("*") || validators?.includes(asset.tag)) {
      res.writeHead(304).end();
      return true;
    }
    let body = asset[coding];
    if (!body) {
      body =
        coding === "br"
          ? brotliCompressSync(asset.identity, {
              params: {
                [constants.BROTLI_PARAM_QUALITY]: 11,
                [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
              },
            })
          : gzipSync(asset.identity, { level: 9 });
      asset[coding] = body;
    }
    if (coding !== "identity") res.setHeader("Content-Encoding", coding);
    res.writeHead(200, { "Content-Type": mime, "Content-Length": body.length });
    res.end(body);
    return true;
  };
}
