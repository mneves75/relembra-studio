import { chunkStructuredMarkdown, sha256Hex } from "../db/chunker.js";
import type { UnresolvedLinkInput } from "../db/hub.js";
import { canonicalizeRef, redactUrlForError } from "../security/canonicalize.js";
import { LicenseFirewallError } from "../security/policy.js";
import { resolveAndPinFetch } from "../security/ssrf.js";
import type { ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

const ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&([a-zA-Z]+);/g, (full, name: string) => ENTITY_MAP[name.toLowerCase()] ?? full);
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/[ \t\f\v]+/g, " ")
    .trim();
}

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

export function extractMetadataFromHtml(html: string): {
  readonly title: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
} {
  const titleMatch =
    /<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    ) ?? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1] ? stripTags(titleMatch[1]) : null;

  const authorMatch =
    /<meta[^>]+(?:name|property)=["'](?:author|article:author)["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    );
  const author = authorMatch?.[1] ? decodeHtmlEntities(authorMatch[1].trim()) : null;

  const pubMatch =
    /<meta[^>]+(?:property|name)=["'](?:article:published_time|datePublished|publish-date)["'][^>]+content=["']([^"']+)["']/i.exec(
      html,
    ) ?? /<time[^>]+datetime=["']([^"']+)["']/i.exec(html);
  let publishedAt: number | null = null;
  if (pubMatch?.[1]) {
    const parsed = Date.parse(pubMatch[1].trim());
    if (Number.isFinite(parsed)) publishedAt = parsed;
  }

  return { title, author, publishedAt };
}

export function htmlToStructuredMarkdown(
  rawHtml: string,
  baseUrl: string,
): {
  readonly markdown: string;
  readonly unresolvedLinks: UnresolvedLinkInput[];
} {
  const unresolvedLinks: UnresolvedLinkInput[] = [];
  const seenTargets = new Set<string>();

  const cleaned = rawHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "\n")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "\n")
    .replace(/<!--[\s\S]*?-->/g, "");

  const mainMatch =
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned) ??
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(cleaned) ??
    /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
  let body = mainMatch?.[1] ?? cleaned;

  body = body.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => {
      const label = stripTags(inner) || href.trim();
      try {
        const resolved = new URL(href.trim(), baseUrl).toString();
        if (resolved.startsWith("http://") || resolved.startsWith("https://")) {
          const canon = canonicalizeRef(resolved);
          if (!seenTargets.has(canon.canonicalKey)) {
            seenTargets.add(canon.canonicalKey);
            unresolvedLinks.push({
              rawTarget: resolved,
              targetKind:
                canon.modality === "github_repo"
                  ? "github_repo"
                  : canon.canonicalKey.startsWith("arxiv:")
                    ? "arxiv"
                    : "url",
              canonicalTargetKey: canon.canonicalKey,
            });
          }
          return `[${label}](${canon.canonicalUrl ?? resolved})`;
        }
      } catch {
        // ignore relative malformed links or javascript:/data:
      }
      return label;
    },
  );

  body = body
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, code: string) => {
      return `\n\n\`\`\`\n${decodeHtmlEntities(code.replace(/<[^>]+>/g, "")).trim()}\n\`\`\`\n\n`;
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
      const hashes = "#".repeat(Number.parseInt(lvl, 10));
      return `\n\n${hashes} ${stripTags(inner)}\n\n`;
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => `\n- ${stripTags(inner)}`)
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const txt = stripTags(inner);
      return txt ? `\n> ${txt}\n` : "";
    })
    .replace(/<(?:p|div|section|br|tr)\b[^>]*\/?>/gi, "\n");

  const plain = decodeHtmlEntities(body.replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { markdown: plain, unresolvedLinks };
}

export async function extractWebArticle(input: {
  readonly rawUrl: string;
  readonly modality?: "web_article" | "link" | undefined;
  readonly titleOverride?: string | undefined;
  readonly ifNoneMatch?: string | undefined;
  readonly ifModifiedSince?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  const canon = canonicalizeRef(input.rawUrl);
  if (canon.modality === "github_repo") {
    throw new LicenseFirewallError(
      `GitHub repository URL ${canon.canonicalKey} must use github_repo connector for clean-room SPDX checks`,
    );
  }
  const targetUrl = canon.canonicalUrl ?? input.rawUrl;
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`web connector only accepts http/https URLs (got ${parsed.protocol})`);
  }

  const reqHeaders: Record<string, string> = {
    Accept: "text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9",
  };
  if (input.ifNoneMatch) reqHeaders["If-None-Match"] = input.ifNoneMatch;
  if (input.ifModifiedSince) reqHeaders["If-Modified-Since"] = input.ifModifiedSince;

  const res = await resolveAndPinFetch(targetUrl, {
    allowLoopbackForTests: input.runtime?.allowLoopbackForTests,
    allowedPorts: input.runtime?.allowedPortsForTests,
    customFetcher: input.runtime?.customFetcher,
    headers: reqHeaders,
  });

  let finalCanonModality: string | undefined;
  try {
    finalCanonModality = canonicalizeRef(res.finalUrl).modality;
  } catch {
    finalCanonModality = undefined;
  }
  if (finalCanonModality === "github_repo") {
    throw new LicenseFirewallError(
      `redirect target ${redactUrlForError(res.finalUrl)} resolves to a GitHub repository and cannot use web connector`,
    );
  }

  if (res.status === 304) {
    return {
      kind: "not_modified",
      httpStatus: 304,
      httpEtag: res.headers["etag"],
      httpLastModified: res.headers["last-modified"],
      ssrfPolicyOk: true,
    };
  }

  const html = res.body.toString("utf8");
  const challenge = detectAntiBotChallenge(res.status, html);
  if (challenge) {
    return {
      kind: "input_required",
      reason: "human_capture_required",
      detail: `Human verification required (${challenge}); automatic bypass is disabled.`,
      canonicalKey: canon.canonicalKey,
      canonicalUrl: canon.canonicalUrl ?? targetUrl,
      ssrfPolicyOk: true,
    };
  }

  if (res.status >= 400) {
    throw new Error(`HTTP ${res.status} fetching ${redactUrlForError(targetUrl)}`);
  }

  const contentType = (res.headers["content-type"] ?? "").toLowerCase();
  const isHtml = contentType.includes("html") || /^\s*</.test(html);
  const meta = isHtml
    ? extractMetadataFromHtml(html)
    : { title: null, author: null, publishedAt: null };
  const extracted = isHtml
    ? htmlToStructuredMarkdown(html, res.finalUrl)
    : { markdown: html.trim(), unresolvedLinks: [] as UnresolvedLinkInput[] };

  const title = input.titleOverride ?? meta.title ?? canon.canonicalKey;
  const textBody = extracted.markdown || title;
  const spans = chunkStructuredMarkdown({ title, text: textBody });
  const fallbackSpanText = textBody.slice(0, 1200);
  const finalSpans =
    spans.length > 0
      ? spans
      : [
          {
            ordinal: 0,
            startOffset: 0,
            endOffset: fallbackSpanText.length,
            text: fallbackSpanText,
            contextHeader: title,
            textHash: sha256Hex(fallbackSpanText),
            sectionPath: title,
            timeStartMs: null,
            timeEndMs: null,
            pageNumber: null,
            filePath: null,
            symbolName: null,
            keyframeAttachmentId: null,
          },
        ];

  return {
    kind: "ok",
    extractorUsed: "local_readability",
    ssrfPolicyOk: true,
    data: {
      modality: input.modality ?? (canon.modality === "link" ? "link" : "web_article"),
      canonicalKey: canon.canonicalKey,
      canonicalUrl: res.finalUrl,
      title,
      ...(meta.author ? { authorOrChannel: meta.author } : {}),
      ...(meta.publishedAt !== null ? { publishedAt: meta.publishedAt } : {}),
      httpStatus: res.status,
      httpEtag: res.headers["etag"] ?? null,
      httpLastModified: res.headers["last-modified"] ?? null,
      snapshotContent: res.body,
      snapshotFormat: isHtml ? "singlefile_html" : "markdown",
      ...(canon.doiOrArxiv ? { doiOrArxiv: canon.doiOrArxiv } : {}),
      items: [
        {
          itemKind: "web_article",
          text: textBody,
          contextHeader: title,
          spans: finalSpans,
          parserVersion: "local_readability",
        },
      ],
      unresolvedLinks: extracted.unresolvedLinks,
      metadata: { finalUrl: res.finalUrl, contentType },
    },
  };
}
