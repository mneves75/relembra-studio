import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { ScopeDeniedError } from "relembra";
import type {
  CleanRoomMode,
  CleanRoomTier,
  ItemKind,
  Modality,
  StudioPrincipal,
} from "../types.js";

const CLEAN_ROOM_MODES: readonly CleanRoomMode[] = ["strict_mit", "standard", "unrestricted"];

export function strictestCleanRoomMode(modes: readonly CleanRoomMode[]): CleanRoomMode {
  return CLEAN_ROOM_MODES.find((mode) => modes.includes(mode)) ?? "strict_mit";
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
export const MAX_SPDX_EXPRESSION_LENGTH = 256;
const MAX_SPDX_TOKENS = 64;
const MAX_SPDX_PAREN_DEPTH = 16;

interface SpdxEval {
  readonly rank: number;
  readonly tier: CleanRoomTier;
}

function isSingleCharWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v" ||
    /\s/.test(ch)
  );
}

function tokenizeSpdx(exprUpper: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < exprUpper.length) {
    const ch = exprUpper[i] as string;
    if (isSingleCharWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      if (tokens.length > MAX_SPDX_TOKENS) return null;
      i += 1;
      continue;
    }
    const start = i;
    while (i < exprUpper.length) {
      const c = exprUpper[i] as string;
      if (c === "(" || c === ")" || isSingleCharWhitespace(c)) break;
      i += 1;
    }
    tokens.push(exprUpper.slice(start, i));
    if (tokens.length > MAX_SPDX_TOKENS) return null;
  }
  return tokens;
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

function evalSpdxAtom(atomUpper: string): SpdxEval {
  if (UNLICENSED_TOKENS.has(atomUpper)) {
    return {
      rank: 3,
      tier:
        atomUpper === "PROPRIETARY" || atomUpper === "COMMERCIAL" ? "proprietary" : "unlicensed",
    };
  }
  if (PROPRIETARY_RE.test(atomUpper) || LICENSE_REF_RE.test(atomUpper)) {
    return { rank: 3, tier: "proprietary" };
  }
  if (STRONG_COPYLEFT_RE.test(atomUpper)) return { rank: 2, tier: "strong_copyleft" };
  if (WEAK_COPYLEFT_RE.test(atomUpper)) return { rank: 1, tier: "weak_copyleft" };
  if (PERMISSIVE_SPDX_ALLOWLIST.has(atomUpper)) return { rank: 0, tier: "permissive" };
  return { rank: 3, tier: "unknown" };
}

function parseSpdxExpression(expr: string): SpdxEval | null {
  if (expr.length > MAX_SPDX_EXPRESSION_LENGTH) return null;
  const trimmedUpper = expr.trim().toUpperCase();
  if (trimmedUpper === "") return null;
  if (UNLICENSED_TOKENS.has(trimmedUpper)) {
    return {
      rank: 3,
      tier:
        trimmedUpper === "PROPRIETARY" || trimmedUpper === "COMMERCIAL"
          ? "proprietary"
          : "unlicensed",
    };
  }

  const tokens = tokenizeSpdx(trimmedUpper);
  if (!tokens || tokens.length === 0) return null;

  let pos = 0;
  let depth = 0;

  const parsePrimary = (): SpdxEval | null => {
    const tok = tokens[pos];
    if (!tok) return null;
    if (tok === "(") {
      depth += 1;
      if (depth > MAX_SPDX_PAREN_DEPTH) return null;
      pos += 1;
      const inner = parseOr();
      if (inner === null || tokens[pos] !== ")") return null;
      pos += 1;
      depth -= 1;
      return inner;
    }
    if (tok === ")" || SPDX_KEYWORDS.has(tok)) return null;
    pos += 1;

    if (tokens[pos] === "WITH") {
      pos += 1;
      const exc = tokens[pos];
      if (!exc || exc === "(" || exc === ")" || !SPDX_ATOM_RE.test(exc) || SPDX_KEYWORDS.has(exc)) {
        return null;
      }
      pos += 1;
      if (tokens[pos] === "WITH") return null;
      if (!SPDX_ATOM_RE.test(tok) || !isRecognizedSpdxAtom(tok)) return null;
      const baseEval = evalSpdxAtom(tok);
      if (PERMISSIVE_SPDX_ALLOWLIST.has(tok) && !SAFE_WITH_EXCEPTIONS.has(exc)) {
        return null;
      }
      if (baseEval.tier === "strong_copyleft" || baseEval.tier === "weak_copyleft") {
        return baseEval;
      }
      if (baseEval.tier === "permissive" && SAFE_WITH_EXCEPTIONS.has(exc)) {
        return baseEval;
      }
      return { rank: 3, tier: "unknown" };
    }

    if (!isRecognizedSpdxAtom(tok)) return null;
    return evalSpdxAtom(tok);
  };

  const parseAnd = (): SpdxEval | null => {
    const first = parsePrimary();
    if (first === null) return null;
    let worst = first;
    while (tokens[pos] === "AND") {
      pos += 1;
      const right = parsePrimary();
      if (right === null) return null;
      if (right.rank > worst.rank) worst = right;
    }
    return worst;
  };

  const parseOr = (): SpdxEval | null => {
    const first = parseAnd();
    if (first === null) return null;
    let best = first;
    while (tokens[pos] === "OR") {
      pos += 1;
      const right = parseAnd();
      if (right === null) return null;
      if (right.rank < best.rank) best = right;
    }
    return best;
  };

  const result = parseOr();
  if (result === null || pos !== tokens.length || depth !== 0) return null;
  return result;
}

function minRankForSpdx(expr: string): SpdxEval {
  return parseSpdxExpression(expr) ?? { rank: 3, tier: "unknown" };
}

export class LicenseFirewallError extends Error {
  override readonly name = "LicenseFirewallError";
}

export class ExternalFetchBlockedError extends Error {
  override readonly name = "ExternalFetchBlockedError";
}

export function resolveSpdxAndTier(
  rawSpdx: string | null | undefined,
  declaredTier?: CleanRoomTier | undefined,
): { readonly licenseSpdx: string | null; readonly cleanRoomTier: CleanRoomTier } {
  if (rawSpdx !== undefined && rawSpdx !== null && rawSpdx.length > MAX_SPDX_EXPRESSION_LENGTH) {
    if (declaredTier !== undefined && CLEAN_ROOM_TIER_RANK[declaredTier] < 3) {
      throw new LicenseFirewallError(
        `oversized SPDX expression cannot claim tier "${declaredTier}"`,
      );
    }
    return { licenseSpdx: null, cleanRoomTier: declaredTier ?? "unknown" };
  }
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

/** Whether a licence lets this text be shown. Only repositories and local documents are limited. */
export function isCleanRoomVisible(
  mode: CleanRoomMode,
  tier: CleanRoomTier,
  itemKind: ItemKind,
  modality: Modality,
): boolean {
  if (mode === "unrestricted") return true;
  if (modality !== "github_repo" && modality !== "local_doc") return true;
  if (tier === "permissive" || tier === "owner_authored") return true;
  if (tier !== "weak_copyleft" && tier !== "strong_copyleft") return false;
  // Facts about a release may be read anywhere; the code of a copyleft project may not.
  return mode === "standard" || itemKind === "github_release";
}

/** The same rule as an SQL condition on `artifact a` and `item i`. */
export function cleanRoomFilter(mode: CleanRoomMode): string {
  const visible = (kind: ItemKind) =>
    (Object.keys(CLEAN_ROOM_TIER_RANK) as CleanRoomTier[])
      .filter((tier) => isCleanRoomVisible(mode, tier, kind, "github_repo"))
      .map((tier) => `'${tier}'`)
      .join(", ");
  return `(a.modality NOT IN ('github_repo', 'local_doc')
    OR i.clean_room_tier IN (${visible("github_doc")})
    OR (i.kind = 'github_release' AND i.clean_room_tier IN (${visible("github_release")})))`;
}

/** The scopes to read: those asked for, or every one the principal may read. */
export function readableScopes(
  principal: StudioPrincipal,
  requested: readonly string[] = [],
): string[] {
  if (requested.some((scope) => !principal.readable.includes(scope))) {
    throw new ScopeDeniedError("read");
  }
  return [...new Set(requested.length > 0 ? requested : principal.readable)];
}

export function requireWritable(principal: StudioPrincipal, scope: string): void {
  if (!principal.writable.includes(scope)) throw new ScopeDeniedError("write");
}

export function requireOwned(principal: StudioPrincipal, scope: string): void {
  if (!principal.owned.includes(scope)) throw new ScopeDeniedError("own");
}

/** Check this before looking anything up: whether an id exists is not everyone's to know. */
export function requireOwner(principal: StudioPrincipal): void {
  if (!isStudioOwner(principal) || principal.owned.length === 0) throw new ScopeDeniedError("own");
}

/** The person who runs this Studio, as opposed to an agent or a directory member. */
export function isStudioOwner(principal: StudioPrincipal): boolean {
  return principal.actorKind === "human" && principal.trustCeiling === "owner";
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

export const ORG_TOKEN_PREFIX = "rsm";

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
    if (normalized.startsWith(`${ORG_TOKEN_PREFIX}_`)) {
      throw new Error(`${ORG_TOKEN_PREFIX}_ is reserved for member tokens`);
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
