import { isIP } from "node:net";
import type { Modality } from "../types.js";
import { normalizeIdnaHost } from "./ssrf.js";

export interface CanonicalArtifactRef {
  readonly canonicalKey: string;
  readonly canonicalUrl: string;
  readonly modality: Modality;
  readonly repoFullName?: string | undefined;
  readonly doiOrArxiv?: string | undefined;
}

const TRACKING_QUERY_EXACT = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "mc_cid",
  "mc_eid",
  "si",
  "feature",
  "yclid",
  "igshid",
  "ref_src",
  "ref_url",
  "_hsenc",
  "_hsmi",
]);

export const SENSITIVE_QUERY_EXACT = new Set([
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "apikey",
  "api_key",
  "key",
  "secret",
  "password",
  "passwd",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "session",
  "cookie",
  "jwt",
  "client_secret",
]);

const SENSITIVE_FRAGMENT_RE = /(?:token|secret|key|auth|sig|password)=/i;

/**
 * Strips userinfo, sensitive query parameters, and token-bearing URL fragments before persisting rawSubmittedRef.
 */
export function redactUrlSecrets(rawRef: string): string {
  const trimmed = rawRef.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
    return rawRef;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return rawRef;
  }
  let changed = false;
  if (parsed.username !== "" || parsed.password !== "") {
    parsed.username = "";
    parsed.password = "";
    changed = true;
  }
  let searchChanged = false;
  const updatedParams = new URLSearchParams();
  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_EXACT.has(k.toLowerCase())) {
      updatedParams.append(k, "[REDACTED]");
      searchChanged = true;
      changed = true;
    } else {
      updatedParams.append(k, v);
    }
  }
  if (searchChanged) {
    parsed.search = updatedParams.toString();
  }
  if (parsed.hash && SENSITIVE_FRAGMENT_RE.test(parsed.hash)) {
    parsed.hash = "";
    changed = true;
  }
  return changed ? parsed.toString() : rawRef;
}

/**
 * Strips userinfo, ALL query parameters, and URL fragments before embedding URLs inside diagnostics.
 */
export function redactUrlForError(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return redactUrlSecrets(trimmed);
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return redactUrlSecrets(trimmed);
  }
}

export function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (match) => redactUrlForError(match));
}

const GITHUB_RESERVED_OWNERS = new Set([
  "about",
  "apps",
  "codespaces",
  "collections",
  "contact",
  "customer-stories",
  "enterprise",
  "events",
  "explore",
  "features",
  "issues",
  "join",
  "login",
  "marketplace",
  "new",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "pulls",
  "search",
  "security",
  "settings",
  "site",
  "solutions",
  "sponsors",
  "team",
  "topics",
  "trending",
  "users",
]);

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ARXIV_ID_RE = /^([0-9]{4}\.[0-9]{4,5}|[a-z-]+(?:\.[a-z-]+)?\/[0-9]{7})(?:v\d+)?$/i;

export function canonicalizeRef(rawUrl: string): CanonicalArtifactRef {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`cannot canonicalize URL: ${rawUrl}`);
  }

  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if ((scheme !== "http" && scheme !== "https") || parsed.hostname === "") {
    throw new Error(`cannot canonicalize URL: ${rawUrl}`);
  }

  const host = normalizeIdnaHost(parsed.hostname);
  const defaultPort = scheme === "https" ? 443 : 80;
  const port = parsed.port === "" ? defaultPort : Number(parsed.port);
  const hostFmt = isIP(host) === 6 ? `[${host}]` : host;
  const netloc = port === defaultPort ? hostFmt : `${hostFmt}:${port}`;

  // 1. YouTube
  if (
    host === "youtu.be" ||
    host === "www.youtube.com" ||
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com" ||
    host === "www.youtube-nocookie.com"
  ) {
    let vid: string | undefined;
    const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (host === "youtu.be") {
      vid = segments[0];
    } else {
      if (cleanPath === "/watch") {
        const vParam = parsed.searchParams.get("v");
        if (vParam !== null && vParam !== "") vid = vParam;
      }
      if (
        vid === undefined &&
        segments.length >= 2 &&
        (segments[0] === "shorts" ||
          segments[0] === "embed" ||
          segments[0] === "live" ||
          segments[0] === "v")
      ) {
        vid = segments[1];
      }
    }
    if (vid !== undefined && YOUTUBE_ID_RE.test(vid)) {
      return {
        canonicalKey: `yt:${vid}`,
        canonicalUrl: `https://www.youtube.com/watch?v=${vid}`,
        modality: "video",
      };
    }
  }

  // 2. arXiv
  if (host === "arxiv.org" || host === "www.arxiv.org" || host === "export.arxiv.org") {
    const seg = parsed.pathname.split("/").filter(Boolean);
    if (seg.length >= 2 && (seg[0] === "abs" || seg[0] === "pdf" || seg[0] === "html")) {
      let candidate = seg.slice(1).join("/");
      if (candidate.toLowerCase().endsWith(".pdf")) {
        candidate = candidate.slice(0, -4);
      }
      const match = ARXIV_ID_RE.exec(candidate);
      if (match) {
        const baseId = (match[1] as string).toLowerCase();
        return {
          canonicalKey: `arxiv:${baseId}`,
          canonicalUrl: `https://arxiv.org/abs/${baseId}`,
          modality: "pdf_paper",
          doiOrArxiv: baseId,
        };
      }
    }
  }

  // 3. GitHub (including raw.githubusercontent.com repo raw paths)
  if (host === "raw.githubusercontent.com") {
    const seg = parsed.pathname.split("/").filter(Boolean);
    const first = seg[0]?.toLowerCase();
    const second = seg[1]?.toLowerCase();
    if (first && second && !GITHUB_RESERVED_OWNERS.has(first)) {
      const repo = second.endsWith(".git") ? second.slice(0, -4) : second;
      const repoFullName = `${first}/${repo}`;
      return {
        canonicalKey: `gh:${repoFullName}`,
        canonicalUrl: `https://github.com/${repoFullName}`,
        modality: "github_repo",
        repoFullName,
      };
    }
  }
  if (host === "github.com" || host === "www.github.com") {
    const seg = parsed.pathname.split("/").filter(Boolean);
    const first = seg[0]?.toLowerCase();
    if (seg.length >= 2 && first !== undefined && !GITHUB_RESERVED_OWNERS.has(first)) {
      const owner = first;
      let repo = (seg[1] as string).toLowerCase();
      if (repo.endsWith(".git")) repo = repo.slice(0, -4);
      const repoFullName = `${owner}/${repo}`;

      if (seg.length >= 4 && seg[2] === "issues" && /^\d+$/.test(seg[3] as string)) {
        return {
          canonicalKey: `gh:${repoFullName}#issue:${seg[3]}`,
          canonicalUrl: `https://github.com/${repoFullName}/issues/${seg[3]}`,
          modality: "link",
          repoFullName,
        };
      }
      if (seg.length >= 4 && seg[2] === "pull" && /^\d+$/.test(seg[3] as string)) {
        return {
          canonicalKey: `gh:${repoFullName}#pr:${seg[3]}`,
          canonicalUrl: `https://github.com/${repoFullName}/pull/${seg[3]}`,
          modality: "link",
          repoFullName,
        };
      }
      if (seg.length >= 4 && seg[2] === "discussions" && /^\d+$/.test(seg[3] as string)) {
        return {
          canonicalKey: `gh:${repoFullName}#discussion:${seg[3]}`,
          canonicalUrl: `https://github.com/${repoFullName}/discussions/${seg[3]}`,
          modality: "link",
          repoFullName,
        };
      }
      if (seg.length >= 4 && seg[2] === "commit" && seg[3] !== undefined) {
        const sha = seg[3].toLowerCase();
        return {
          canonicalKey: `gh:${repoFullName}#commit:${sha}`,
          canonicalUrl: `https://github.com/${repoFullName}/commit/${sha}`,
          modality: "link",
          repoFullName,
        };
      }
      if (seg.length >= 5 && seg[2] === "releases" && seg[3] === "tag") {
        const tag = seg.slice(4).join("/");
        return {
          canonicalKey: `gh:${repoFullName}#release:${tag}`,
          canonicalUrl: `https://github.com/${repoFullName}/releases/tag/${tag}`,
          modality: "link",
          repoFullName,
        };
      }
      return {
        canonicalKey: `gh:${repoFullName}`,
        canonicalUrl: `https://github.com/${repoFullName}`,
        modality: "github_repo",
        repoFullName,
      };
    }
  }

  // 4. Generic URL (IDNA host, preserve path case, strip tracking & sensitive params, sort keys stably)
  const kept: [string, string][] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const kl = k.toLowerCase();
    if (kl.startsWith("utm_") || TRACKING_QUERY_EXACT.has(kl) || SENSITIVE_QUERY_EXACT.has(kl)) {
      continue;
    }
    kept.push([k, v]);
  }
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const query = new URLSearchParams(kept).toString();
  let path = parsed.pathname || "/";
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }
  const canonUrl = `${scheme}://${netloc}${path}${query === "" ? "" : `?${query}`}`;
  const modality: Modality = path.toLowerCase().endsWith(".pdf") ? "pdf_paper" : "web_article";
  return {
    canonicalKey: `url:${canonUrl}`,
    canonicalUrl: canonUrl,
    modality,
  };
}
