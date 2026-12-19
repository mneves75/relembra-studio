export type SiteLang = "pt-BR" | "en";
export type ThemeScheme = "light" | "dark";
export type StoredTheme = ThemeScheme | null;
export type Principal = "owner" | "agent";
export type RecordStatus = "live" | "draft" | "purged";

export const PERMISSIVE_SPDX = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD-3-Clause-Clear",
  "ISC",
  "0BSD",
  "UNLICENSE",
  "CC0-1.0",
  "Zlib",
  "BSL-1.0",
  "MIT-Modern-Variant",
  "BlueOak-1.0.0",
  "MPL-2.0-no-copyleft-exception",
  "Unicode-3.0",
  "PSF-2.0",
  "NCSA",
]);

export interface PrefState {
  storedTheme: StoredTheme;
  systemTheme: ThemeScheme;
  lang: SiteLang;
}

export function normalizeLang(raw: string | null | undefined): SiteLang | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  if (v === "en" || v === "en-us" || v.startsWith("en-")) return "en";
  if (v === "pt" || v === "pt-br" || v.startsWith("pt-")) return "pt-BR";
  return null;
}

export function detectBrowserLang(
  languages: readonly string[] | undefined,
  fallback: string | undefined,
): SiteLang {
  const candidates = languages && languages.length > 0 ? languages : fallback ? [fallback] : [];
  for (const tag of candidates) {
    if (/^pt\b/i.test(tag)) return "pt-BR";
    if (/^en\b/i.test(tag)) return "en";
  }
  return "en";
}

export function resolveInitialLang(input: {
  queryLang: string | null | undefined;
  storedLang: string | null | undefined;
  browserLanguages?: readonly string[] | undefined;
  browserLanguage?: string | undefined;
}): SiteLang {
  return (
    normalizeLang(input.queryLang) ??
    normalizeLang(input.storedLang) ??
    detectBrowserLang(input.browserLanguages, input.browserLanguage)
  );
}

export function effectiveTheme(stored: StoredTheme, system: ThemeScheme): ThemeScheme {
  return stored ?? system;
}

// Divergence is checked strictly at toggle time; OS shifts never clear an explicit pin.
export function toggleTheme(
  stored: StoredTheme,
  system: ThemeScheme,
): { storedTheme: StoredTheme; metaContent: "light dark" | ThemeScheme } {
  const target: ThemeScheme = effectiveTheme(stored, system) === "dark" ? "light" : "dark";
  const nextStored: StoredTheme = target === system ? null : target;
  return { storedTheme: nextStored, metaContent: nextStored ?? "light dark" };
}

export function isBlockedIpv4(host: string): string | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return "invalid_ip";
  const [a = -1, b = -1] = nums;
  if (a === 127) return "loopback 127.0.0.0/8";
  if (a === 10) return "RFC1918 10.0.0.0/8";
  if (a === 172 && b >= 16 && b <= 31) return "RFC1918 172.16.0.0/12";
  if (a === 192 && b === 168) return "RFC1918 192.168.0.0/16";
  if (a === 100 && b >= 64 && b <= 127) return "Tailscale CGNAT 100.64.0.0/10";
  if (a === 169 && b === 254) return "link-local 169.254.0.0/16";
  if (a === 0) return "unspecified 0.0.0.0/8";
  return null;
}

export function checkUrlSsrf(raw: string): {
  code: "invalid_url" | "scheme" | "userinfo" | "internal_host" | "ipv6" | "ip";
  detail: string;
} | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { code: "invalid_url", detail: raw };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { code: "scheme", detail: parsed.protocol };
  }
  if (parsed.username || parsed.password) {
    return { code: "userinfo", detail: "@" };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".ts.net")) {
    return { code: "internal_host", detail: host };
  }
  if (host.startsWith("[") || host.includes(":")) {
    return { code: "ipv6", detail: host };
  }
  const ipReason = isBlockedIpv4(host);
  return ipReason ? { code: "ip", detail: ipReason } : null;
}

export function checkDocPath(
  raw: string,
): "empty_or_long" | "slashes" | "chars" | "segment" | null {
  const cleaned = raw.startsWith("doc:") ? raw.slice(4) : raw;
  if (!cleaned || cleaned.length > 240) return "empty_or_long";
  if (cleaned.startsWith("/") || cleaned.endsWith("/") || cleaned.includes("//")) return "slashes";
  if (cleaned.includes("\\") || cleaned.includes(":")) return "chars";
  if (cleaned.split("/").some((s) => !s || s === "." || s === ".." || s === ".git")) {
    return "segment";
  }
  return null;
}

export interface SimRecord {
  id: string;
  kind: "web" | "repo" | "video" | "doc";
  title: string;
  titleEn: string;
  source: string;
  scope: string;
  license: string;
  tier: string;
  revision: number;
  status: RecordStatus;
  spans: number;
  why: string;
  excerpt: string;
  excerptEn: string;
  promoted: boolean;
}

export interface CaptureInput {
  kind: SimRecord["kind"];
  source: string;
  license: string;
  scope: string;
  why: string;
  asDraft: boolean;
}

export type CaptureResult =
  | { ok: true; state: "ok" | "draft"; record: SimRecord }
  | {
      ok: false;
      reason: "why_short" | "draft_requires_doc" | "doc_path" | "ssrf" | "spdx";
      detail: string;
    };

export function evaluateCapture(input: CaptureInput, nextSeq: number): CaptureResult {
  const source = input.source.trim();
  const why = input.why.trim();
  if (why.length < 12) return { ok: false, reason: "why_short", detail: String(why.length) };
  if (input.asDraft && input.kind !== "doc") {
    return { ok: false, reason: "draft_requires_doc", detail: input.kind };
  }
  if (input.kind === "doc") {
    const err = checkDocPath(source);
    if (err) return { ok: false, reason: "doc_path", detail: err };
  } else {
    const err = checkUrlSsrf(source);
    if (err) return { ok: false, reason: "ssrf", detail: `${err.code}:${err.detail}` };
  }
  if (!PERMISSIVE_SPDX.has(input.license)) {
    const tier = input.license === "unknown" ? "unknown" : "strong_copyleft";
    return { ok: false, reason: "spdx", detail: `${input.license}:${tier}` };
  }
  const docPath = source.startsWith("doc:") ? source : `doc:${source}`;
  const title = input.kind === "doc" ? docPath : source.replace(/^https?:\/\//, "");
  return {
    ok: true,
    state: input.asDraft ? "draft" : "ok",
    record: {
      id: `art_sim_${nextSeq}`,
      kind: input.kind,
      title,
      titleEn: title,
      source: input.kind === "doc" ? docPath : source,
      scope: input.scope,
      license: input.license,
      tier: "strict_mit",
      revision: 1,
      status: input.asDraft ? "draft" : "live",
      spans: input.asDraft ? 0 : 2,
      why,
      excerpt: why,
      excerptEn: why,
      promoted: false,
    },
  };
}

export function visibleSimRecords(
  records: readonly SimRecord[],
  principal: Principal,
  rawQuery: string,
  lang: SiteLang,
): SimRecord[] {
  const query = rawQuery.trim().toLowerCase();
  return records.filter((rec) => {
    if (rec.status === "purged") return false;
    if (principal === "agent" && rec.scope !== "research/ia") return false;
    if (!query) return true;
    if (rec.status === "draft") return false;
    const title = lang === "en" ? rec.titleEn : rec.title;
    const excerpt = lang === "en" ? rec.excerptEn : rec.excerpt;
    return `${title} ${rec.source} ${rec.scope} ${excerpt} ${rec.why}`
      .toLowerCase()
      .includes(query);
  });
}

export function applyOwnerAction(
  record: SimRecord,
  action: "publish" | "promote" | "purge",
  principal: Principal,
): "ok" | "denied" | "invalid_state" {
  if (principal !== "owner") return "denied";
  if (record.status === "purged") return "invalid_state";
  if (action === "publish") {
    if (record.status !== "draft") return "invalid_state";
    record.status = "live";
    record.revision += 1;
    record.spans = 3;
    return "ok";
  }
  if (action === "promote") {
    if (record.status !== "live" || record.promoted) return "invalid_state";
    record.promoted = true;
    return "ok";
  }
  record.status = "purged";
  record.spans = 0;
  return "ok";
}

export function hexReceipt(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(16).padStart(8, "0")}${(Math.imul(h, 2654435761) >>> 0).toString(16).padStart(8, "0")}`;
}
