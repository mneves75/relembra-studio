import { canonicalizeRef, redactUrlForError } from "../security/canonicalize.js";
import { LicenseFirewallError } from "../security/policy.js";
import { resolveAndPinFetch } from "../security/ssrf.js";
import { decodeEntities, readHtml } from "./html.js";
import type { ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

function detectAntiBotChallenge(status: number, html: string): string | null {
  const lower = html.toLowerCase();
  if (
    lower.includes("cf-turnstile") ||
    lower.includes("/cdn-cgi/challenge-platform") ||
    lower.includes("g-recaptcha") ||
    lower.includes("hcaptcha") ||
    lower.includes("just a moment...") ||
    lower.includes("verify you are human") ||
    lower.includes("attention required! | cloudflare")
  ) {
    return "anti_bot_or_captcha_challenge";
  }
  if ((status === 401 || status === 403 || status === 429) && lower.includes("captcha")) {
    return `http_${status}_captcha_required`;
  }
  if (status === 403 && lower.includes("cloudflare")) {
    return "cloudflare_403_human_verification";
  }
  return null;
}

/** Fetches a public address. A redirect must not lead around the licence checks on GitHub. */
export async function fetchPage(
  url: string,
  runtime: ConnectorRuntimeOptions | undefined,
  headers?: Readonly<Record<string, string>> | undefined,
) {
  const page = await resolveAndPinFetch(url, {
    allowLoopback: runtime?.allowLoopback,
    allowedPorts: runtime?.allowedPorts,
    resolver: runtime?.resolver,
    customFetcher: runtime?.customFetcher,
    headers,
  });
  if (page.finalUrl !== url && canonicalizeRef(page.finalUrl).modality === "github_repo") {
    throw new LicenseFirewallError(
      `redirect target ${redactUrlForError(page.finalUrl)} resolves to a GitHub repository and cannot use web connector`,
    );
  }
  return page;
}

/** Reads the page in the encoding it declares. Older pages in Portuguese are often not UTF-8. */
function decodePage(body: Buffer, contentType: string): string {
  const mark = body.subarray(0, 2).toString("hex");
  if (mark === "fffe") return new TextDecoder("utf-16le").decode(body);
  if (mark === "feff") return new TextDecoder("utf-16be" as "utf-16le").decode(body);
  const declared =
    /charset\s*=\s*["']?([\w:-]+)/i.exec(contentType) ??
    /<meta[^>]+charset\s*=\s*["']?([\w:-]+)/i.exec(body.subarray(0, 1024).toString("latin1"));
  type Label = ConstructorParameters<typeof TextDecoder>[0];
  try {
    return new TextDecoder((declared?.[1] ?? "utf-8") as Label).decode(body);
  } catch {
    return body.toString("utf8");
  }
}

export async function extractWebArticle(input: {
  readonly rawUrl: string;
  readonly modality?: "web_article" | "link" | undefined;
  readonly titleOverride?: string | undefined;
  readonly ifNoneMatch?: string | undefined;
  readonly ifModifiedSince?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  const { canonicalKey, canonicalUrl, modality, doiOrArxiv } = canonicalizeRef(input.rawUrl);
  if (modality === "github_repo") {
    throw new LicenseFirewallError(
      `GitHub repository URL ${canonicalKey} must use github_repo connector for clean-room SPDX checks`,
    );
  }

  const headers: Record<string, string> = {
    Accept: "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9",
  };
  if (input.ifNoneMatch) headers["If-None-Match"] = input.ifNoneMatch;
  if (input.ifModifiedSince) headers["If-Modified-Since"] = input.ifModifiedSince;
  const res = await fetchPage(canonicalUrl, input.runtime, headers);
  if (res.status === 304) return { kind: "not_modified" };

  const contentType = (res.headers["content-type"] ?? "").toLowerCase();
  const content = decodePage(res.body, contentType);
  const challenge = detectAntiBotChallenge(res.status, content);
  if (challenge) {
    return {
      kind: "input_required",
      reason: "human_capture_required",
      detail: `Human verification required (${challenge}); automatic bypass is disabled.`,
    };
  }
  if (res.status >= 400) {
    throw new Error(`HTTP ${res.status} fetching ${redactUrlForError(canonicalUrl)}`);
  }
  // Secrets are found by their characters, which other bytes in between would hide.
  if (content.includes("\0")) {
    throw new Error(`${redactUrlForError(canonicalUrl)} did not answer with readable text`);
  }

  // A redirect can lead to an address with a token in it.
  const address = canonicalizeRef(res.finalUrl).canonicalUrl;
  const isHtml = contentType.includes("html") || /^\s*</.test(content);
  const page = isHtml ? readHtml(content, address) : undefined;
  const title = input.titleOverride ?? page?.title ?? canonicalKey;
  return {
    kind: "ok",
    extractorUsed: "local_readability",
    data: {
      modality: input.modality ?? (modality === "link" ? "link" : "web_article"),
      canonicalKey,
      canonicalUrl: address,
      title,
      authorOrChannel: page?.author,
      publishedAt: page?.publishedAt,
      httpEtag: res.headers["etag"] ?? null,
      httpLastModified: res.headers["last-modified"] ?? null,
      doiOrArxiv,
      original: page && {
        // The mark says how it is encoded now, whatever the page declares.
        content: `\ufeff${content}`,
        shows: (file) => {
          const source = file.toString();
          return `${readHtml(source, address).everything}\n${decodeEntities(source)}`;
        },
      },
      items: [{ itemKind: "web_article", text: (page?.markdown ?? content.trim()) || title }],
    },
  };
}
