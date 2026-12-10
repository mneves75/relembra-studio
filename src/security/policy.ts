import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { CleanRoomMode, CleanRoomTier, ItemKind, StudioPrincipal } from "../types.js";

const CLEAN_ROOM_RANK: Readonly<Record<CleanRoomMode, number>> = {
  strict_mit: 0,
  standard: 1,
  unrestricted: 2,
};

export function strictestCleanRoomMode(modes: readonly CleanRoomMode[]): CleanRoomMode {
  if (modes.length === 0) return "strict_mit";
  let best = modes[0] as CleanRoomMode;
  for (let i = 1; i < modes.length; i++) {
    const m = modes[i] as CleanRoomMode;
    if (CLEAN_ROOM_RANK[m] < CLEAN_ROOM_RANK[best]) best = m;
  }
  return best;
}

const STRONG_COPYLEFT_RE = /^(?:AGPL|GPL|SSPL|OSL|EUPL|CAL|CC-BY-SA)(?:[-v.\d]|$)/i;
const WEAK_COPYLEFT_RE = /^(?:LGPL|MPL|EPL|CDDL|CPL)(?:[-v.\d]|$)/i;
const PERMISSIVE_SPDX_ALLOWLIST = new Set([
  "MIT",
  "MIT-0",
  "APACHE-2.0",
  "ISC",
  "BSD-2-CLAUSE",
  "BSD-3-CLAUSE",
  "BSD-3-CLAUSE-CLEAR",
  "0BSD",
  "UNLICENSE",
  "CC0-1.0",
  "ZLIB",
  "BSL-1.0",
  "WTFPL",
  "POSTGRESQL",
  "NCSA",
  "PYTHON-2.0",
  "BLUEOAK-1.0.0",
  "ARTISTIC-2.0",
]);
const PROPRIETARY_RE = /^(?:PROPRIETARY|COMMERCIAL|BUSL(?:[-v.\d]|$)|ELASTIC(?:[-v.\d]|$))/i;
const UNKNOWN_TOKENS = new Set(["NOASSERTION", "NONE", "UNKNOWN", ""]);
const UNLICENSED_TOKENS = new Set([
  "UNLICENSED",
  "PROPRIETARY",
  "COMMERCIAL",
  "ALL RIGHTS RESERVED",
]);

export const CLEAN_ROOM_TIER_RANK: Readonly<Record<CleanRoomTier, number>> = {
  owner_authored: 0,
  permissive: 0,
  weak_copyleft: 1,
  strong_copyleft: 2,
  proprietary: 3,
  unlicensed: 3,
  unknown: 3,
};

const SPDX_ATOM_RE = /^[A-Z0-9.+-]+$/;
const LICENSE_REF_RE = /^LICENSEREF-[A-Z0-9.-]+$/;
const SPDX_KEYWORDS = new Set(["AND", "OR", "WITH"]);
const SAFE_WITH_EXCEPTIONS = new Set(["LLVM-EXCEPTION"]);

function hasBalancedParens(expr: string): boolean {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

function stripOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < current.length; i++) {
      const ch = current[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      if ((depth === 0 && i < current.length - 1) || depth < 0) {
        wraps = false;
        break;
      }
    }
    if (!wraps || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function splitTopLevelSpdx(expr: string, op: "OR" | "AND"): string[] | null {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  const upper = expr.toUpperCase();
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === "(") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0 && /\s/.test(ch as string)) {
      const m = new RegExp(`^\\s+${op}\\s+`).exec(upper.slice(i));
      if (m) {
        parts.push(expr.slice(start, i).trim());
        i += m[0].length;
        start = i;
        continue;
      }
    }
    i += 1;
  }
  parts.push(expr.slice(start).trim());
  if (parts.length <= 1) return parts;
  if (parts.some((p) => p === "")) return null;
  return parts;
}

function isRecognizedSpdxAtom(atomUpper: string): boolean {
  if (UNLICENSED_TOKENS.has(atomUpper)) return true;
  if (!SPDX_ATOM_RE.test(atomUpper)) return false;
  if (SPDX_KEYWORDS.has(atomUpper) || UNKNOWN_TOKENS.has(atomUpper)) return false;
  return (
    PERMISSIVE_SPDX_ALLOWLIST.has(atomUpper) ||
    WEAK_COPYLEFT_RE.test(atomUpper) ||
    STRONG_COPYLEFT_RE.test(atomUpper) ||
    PROPRIETARY_RE.test(atomUpper) ||
    LICENSE_REF_RE.test(atomUpper)
  );
}

export function validateSpdxExpression(expr: string): boolean {
  if (!hasBalancedParens(expr)) return false;
  const stripped = stripOuterParens(expr);
  if (stripped === "") return false;

  const orParts = splitTopLevelSpdx(stripped, "OR");
  if (orParts === null) return false;
  if (orParts.length > 1) {
    return orParts.every((part) => validateSpdxExpression(part));
  }

  const andParts = splitTopLevelSpdx(stripped, "AND");
  if (andParts === null) return false;
  if (andParts.length > 1) {
    return andParts.every((part) => validateSpdxExpression(part));
  }

  const withParts = stripped.split(/\s+WITH\s+/i);
  if (withParts.length > 2) return false;
  if (withParts.length === 2) {
    const basePart = (withParts[0] ?? "").trim().toUpperCase();
    const excPart = (withParts[1] ?? "").trim().toUpperCase();
    if (
      !SPDX_ATOM_RE.test(basePart) ||
      !SPDX_ATOM_RE.test(excPart) ||
      SPDX_KEYWORDS.has(basePart) ||
      SPDX_KEYWORDS.has(excPart) ||
      !isRecognizedSpdxAtom(basePart)
    ) {
      return false;
    }
    if (PERMISSIVE_SPDX_ALLOWLIST.has(basePart) && !SAFE_WITH_EXCEPTIONS.has(excPart)) {
      return false;
    }
    return true;
  }

  return isRecognizedSpdxAtom(stripped.toUpperCase());
}

function minRankForSpdx(expr: string): { readonly rank: number; readonly tier: CleanRoomTier } {
  if (!validateSpdxExpression(expr)) return { rank: 3, tier: "unknown" };
  const stripped = stripOuterParens(expr);

  const orParts = splitTopLevelSpdx(stripped, "OR");
  if (orParts && orParts.length > 1) {
    let best = { rank: 3, tier: "unknown" as CleanRoomTier };
    for (const part of orParts) {
      const res = minRankForSpdx(part);
      if (res.rank < best.rank) best = res;
    }
    return best;
  }

  const andParts = splitTopLevelSpdx(stripped, "AND");
  if (andParts && andParts.length > 1) {
    let worst = { rank: 0, tier: "permissive" as CleanRoomTier };
    for (const part of andParts) {
      const res = minRankForSpdx(part);
      if (res.rank > worst.rank) worst = res;
    }
    return worst;
  }

  const withParts = stripped.split(/\s+WITH\s+/i);
  if (withParts.length === 2) {
    const basePart = (withParts[0] ?? "").trim().toUpperCase();
    const excPart = (withParts[1] ?? "").trim().toUpperCase();
    const baseEval = minRankForSpdx(basePart);
    if (baseEval.tier === "strong_copyleft" || baseEval.tier === "weak_copyleft") {
      return baseEval;
    }
    if (baseEval.tier === "permissive" && SAFE_WITH_EXCEPTIONS.has(excPart)) {
      return baseEval;
    }
    return { rank: 3, tier: "unknown" };
  }

  const atom = stripped.toUpperCase();
  if (UNLICENSED_TOKENS.has(atom)) {
    return {
      rank: 3,
      tier: atom === "PROPRIETARY" || atom === "COMMERCIAL" ? "proprietary" : "unlicensed",
    };
  }
  if (PROPRIETARY_RE.test(atom) || LICENSE_REF_RE.test(atom)) {
    return { rank: 3, tier: "proprietary" };
  }
  if (STRONG_COPYLEFT_RE.test(atom)) return { rank: 2, tier: "strong_copyleft" };
  if (WEAK_COPYLEFT_RE.test(atom)) return { rank: 1, tier: "weak_copyleft" };
  if (PERMISSIVE_SPDX_ALLOWLIST.has(atom)) return { rank: 0, tier: "permissive" };
  return { rank: 3, tier: "unknown" };
}

export class LicenseFirewallError extends Error {
  override readonly name = "LicenseFirewallError";
}

export function resolveSpdxAndTier(
  rawSpdx: string | null | undefined,
  declaredTier?: CleanRoomTier | undefined,
): { readonly licenseSpdx: string | null; readonly cleanRoomTier: CleanRoomTier } {
  const spdx =
    rawSpdx === undefined || rawSpdx === null || rawSpdx.trim() === "" ? null : rawSpdx.trim();
  if (spdx === null) {
    if (
      declaredTier === "permissive" ||
      declaredTier === "weak_copyleft" ||
      declaredTier === "strong_copyleft"
    ) {
      throw new LicenseFirewallError(
        `open-source tier "${declaredTier}" requires an explicit SPDX license`,
      );
    }
    return { licenseSpdx: null, cleanRoomTier: declaredTier ?? "unknown" };
  }

  const derived = minRankForSpdx(spdx);
  if (declaredTier !== undefined && CLEAN_ROOM_TIER_RANK[declaredTier] < derived.rank) {
    throw new LicenseFirewallError(`SPDX "${spdx}" cannot claim tier "${declaredTier}"`);
  }
  return {
    licenseSpdx: spdx,
    cleanRoomTier: declaredTier ?? derived.tier,
  };
}

export function isCleanRoomVisible(
  mode: CleanRoomMode,
  tier: CleanRoomTier,
  itemKind: ItemKind,
  isRepoLike: boolean,
): boolean {
  if (mode === "unrestricted") return true;
  if (!isRepoLike) return true;
  if (mode === "standard") {
    return (
      tier === "permissive" ||
      tier === "owner_authored" ||
      tier === "weak_copyleft" ||
      tier === "strong_copyleft"
    );
  }
  // strict_mit:
  if (tier === "permissive" || tier === "owner_authored") return true;
  if (tier === "unlicensed" || tier === "proprietary" || tier === "unknown") return false;
  return itemKind === "github_release";
}

export function canPrincipalViewJob(
  principal: StudioPrincipal,
  scope: string,
  authorPrincipalId: string,
): boolean {
  if (
    !principal.readable.includes(scope) &&
    !principal.writable.includes(scope) &&
    !principal.owned.includes(scope)
  ) {
    return false;
  }
  const isOwner = principal.actorKind === "human" && principal.owned.includes(scope);
  return isOwner || authorPrincipalId === principal.id;
}

export function generateCsprngToken(prefix = "rst"): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export function hashBearerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function formatTokenHint(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 12) return "***";
  return `${trimmed.slice(0, 8)}...`;
}

const SAFE_SUBPROCESS_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "SYSTEMROOT",
] as const;

const SAFE_PROXY_ENV_KEYS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

/**
 * Constructs a minimal allowlist environment for child connectors (`git`, `yt-dlp`, `pdftotext`,
 * `mlx_whisper`) so host credentials, Studio tokens, TLS overrides, and linker vars never leak.
 */
export function buildMinimalSubprocessEnv(
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_SUBPROCESS_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  if (!env["PATH"]) {
    env["PATH"] = "/usr/local/bin:/usr/bin:/bin";
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (val !== undefined && SAFE_PROXY_ENV_KEYS.has(key)) {
        env[key] = val;
      }
    }
  }
  return env;
}

export class TokenPolicyStore {
  private readonly entries = new Map<
    string,
    { readonly hashBuf: Buffer; readonly principal: StudioPrincipal }
  >();

  register(token: string, principal: StudioPrincipal): void {
    const normalized = token.trim();
    if (normalized === "") {
      throw new Error("Bearer token must be non-empty");
    }
    const hashHex = hashBearerToken(normalized);
    this.entries.set(hashHex, {
      hashBuf: Buffer.from(hashHex, "hex"),
      principal,
    });
  }

  authenticate(authorizationHeader: string | undefined): StudioPrincipal | undefined {
    if (!authorizationHeader?.startsWith("Bearer ")) return undefined;
    const token = authorizationHeader.slice("Bearer ".length).trim();
    if (token === "") return undefined;
    const candidateBuf = Buffer.from(hashBearerToken(token), "hex");
    for (const entry of this.entries.values()) {
      if (
        candidateBuf.length === entry.hashBuf.length &&
        timingSafeEqual(candidateBuf, entry.hashBuf)
      ) {
        return entry.principal;
      }
    }
    return undefined;
  }
}

/**
 * Mitigates CVE-2025-66414 DNS rebinding / CSRF against local HTTP/MCP servers by enforcing
 * an explicit Host allowlist and rejecting untrusted browser Origin headers.
 */
export function validateHostAndOrigin(
  headers: IncomingHttpHeaders,
  allowedHosts: ReadonlySet<string>,
  allowedOrigins: ReadonlySet<string>,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const rawHost = headers["host"];
  if (typeof rawHost !== "string" || rawHost.trim() === "") {
    return { ok: false, reason: "missing Host header" };
  }
  const hostNormalized = rawHost.trim().toLowerCase();
  if (!allowedHosts.has(hostNormalized)) {
    return { ok: false, reason: `disallowed Host header: ${hostNormalized}` };
  }

  const rawOrigin = headers["origin"];
  if (typeof rawOrigin === "string" && rawOrigin.trim() !== "") {
    const originNormalized = rawOrigin.trim().toLowerCase();
    if (!allowedOrigins.has(originNormalized)) {
      return { ok: false, reason: `disallowed Origin header: ${originNormalized}` };
    }
  }
  return { ok: true };
}
