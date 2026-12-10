import { execFile } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ScopeDeniedError } from "relembra";
import {
  chunkRepoSymbols,
  chunkStructuredMarkdown,
  type RepoSymbolInput,
  sha256Hex,
} from "../db/chunker.js";
import type { StudioHub, SubItemInput } from "../db/hub.js";
import { canonicalizeRef } from "../security/canonicalize.js";
import {
  buildMinimalSubprocessEnv,
  CLEAN_ROOM_TIER_RANK,
  isCleanRoomVisible,
  LicenseFirewallError,
  MAX_SPDX_EXPRESSION_LENGTH,
  resolveSpdxAndTier,
} from "../security/policy.js";
import { resolveAndPin, resolveAndPinFetch, startSsrfPinningProxy } from "../security/ssrf.js";
import type { CleanRoomMode, CleanRoomTier, StudioPrincipal } from "../types.js";
import type { CliRunner, ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_REPO_FILE_BYTES = 1_048_576; // 1 MiB cap per sparse file
const MAX_REPO_FILES = 2_000;
const MAX_REPO_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB checked-out file cap
const MAX_LICENSE_SCAN_ENTRIES = 25_000;
const MAX_LICENSE_FILES = 128;
const MAX_LICENSE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB max single license/COPYING notice
const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "yarn.lock",
  "pnpm-lock.yaml",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
]);
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".next"]);

export const ISOLATED_GIT_CONFIG_ARGS = [
  "-c",
  "credential.helper=",
  "-c",
  "core.askPass=",
  "-c",
  "http.extraHeader=",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.bigFileThreshold=1m",
  "-c",
  "advice.detachedHead=false",
] as const;

export function buildIsolatedGitEnv(
  extraEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return {
    ...buildMinimalSubprocessEnv(extraEnv),
    HOME: "/nonexistent",
    XDG_CONFIG_HOME: "/nonexistent",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_SSH_COMMAND: "false",
  };
}

export function buildGitProxyEnv(proxyUrl: string): Record<string, string> {
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: "",
    no_proxy: "",
  };
}

export function buildGitSubcommandArgs(
  subcommandArgs: readonly string[],
  proxyUrl?: string,
): string[] {
  return [
    ...ISOLATED_GIT_CONFIG_ARGS,
    ...(proxyUrl ? ["-c", `http.proxy=${proxyUrl}`] : []),
    ...subcommandArgs,
  ];
}

const defaultGitRunner: CliRunner = async (cmd, args, options) => {
  try {
    const out = await execFileAsync(cmd, [...args], {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: buildIsolatedGitEnv(options?.env),
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
};

function directoryPriorityBucket(relPath: string): number {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  if (/^(?:src|lib|packages|crates|app)\//.test(norm)) return 0;
  if (/^(?:bench|benchmark|benchmarks|example|examples|fixture|fixtures|tests?)\//.test(norm)) {
    return 2;
  }
  return 1;
}

function isSourceCodeFile(relPath: string): boolean {
  return /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|swift)$/i.test(relPath);
}

function isDocFile(relPath: string): boolean {
  const base = relPath.split("/").pop()?.toLowerCase() ?? "";
  if (base.startsWith("readme") || base === "agents.md" || base === "architecture.md") return true;
  if (relPath.toLowerCase().startsWith("docs/") && /\.mdx?$/i.test(base)) return true;
  return false;
}

interface GitLsTreeEntry {
  readonly relPath: string;
  readonly size: number;
}

interface ParsedLsTreePlan {
  readonly licensePaths: readonly string[];
  readonly licenseEvidenceComplete: boolean;
  readonly candidateFiles: readonly GitLsTreeEntry[];
}

function parseGitLsTreeOutput(raw: string): ParsedLsTreePlan {
  const records = raw.split("\0");
  const licensePaths: string[] = [];
  const candidateFiles: GitLsTreeEntry[] = [];
  let licenseEvidenceComplete = true;
  let totalEntries = 0;

  for (const rec of records) {
    if (!rec) continue;
    totalEntries += 1;
    if (totalEntries > MAX_LICENSE_SCAN_ENTRIES) {
      licenseEvidenceComplete = false;
      break;
    }
    const tabIdx = rec.indexOf("\t");
    if (tabIdx === -1) continue;
    const metaParts = rec.slice(0, tabIdx).trim().split(/\s+/);
    const mode = metaParts[0] ?? "";
    const objType = metaParts[1] ?? "";
    const sizeRaw = metaParts[3] ?? "";
    const relPath = rec.slice(tabIdx + 1).replace(/\\/g, "/");
    if (relPath === "" || relPath.startsWith(".git/") || objType !== "blob") {
      continue;
    }

    const baseName = relPath.split("/").pop() ?? "";
    const size = Number.parseInt(sizeRaw, 10);
    const isSymlink = mode === "120000";

    if (LICENSE_FILENAME_RE.test(baseName)) {
      if (isSymlink || !Number.isFinite(size) || size <= 0 || size > MAX_LICENSE_FILE_BYTES) {
        licenseEvidenceComplete = false;
      } else if (licensePaths.length >= MAX_LICENSE_FILES) {
        licenseEvidenceComplete = false;
      } else {
        licensePaths.push(relPath);
      }
    }

    if (isSymlink) continue;
    const segments = relPath.split("/");
    if (segments.slice(0, -1).some((seg) => IGNORED_DIRS.has(seg))) continue;
    if (LOCKFILE_NAMES.has(baseName.toLowerCase())) continue;
    if (!Number.isFinite(size) || size <= 0 || size > MAX_REPO_FILE_BYTES) continue;
    candidateFiles.push({ relPath, size });
  }

  candidateFiles.sort((a, b) => {
    const ba = directoryPriorityBucket(a.relPath);
    const bb = directoryPriorityBucket(b.relPath);
    if (ba !== bb) return ba - bb;
    return a.relPath.localeCompare(b.relPath);
  });

  return { licensePaths, licenseEvidenceComplete, candidateFiles };
}

export function extractSymbolsFromSource(relPath: string, content: string): RepoSymbolInput[] {
  const symbols: RepoSymbolInput[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    const mTs =
      /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
        trimmed,
      );
    if (mTs?.[1]) {
      symbols.push({
        filePath: relPath,
        symbolName: mTs[1],
        signature: trimmed.slice(0, 140),
        kind: "symbol",
        lineNumber: i + 1,
      });
      continue;
    }
    const mConstFn =
      /^(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:async\s*)?(?:\(|[A-Za-z_]+\s*=>)/.exec(
        trimmed,
      );
    if (mConstFn?.[1]) {
      symbols.push({
        filePath: relPath,
        symbolName: mConstFn[1],
        signature: trimmed.slice(0, 140),
        kind: "function",
        lineNumber: i + 1,
      });
      continue;
    }
    const mRustGoPy =
      /^(?:pub\s+(?:async\s+)?(?:fn|struct|enum|trait)|func|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
        trimmed,
      );
    if (mRustGoPy?.[1]) {
      symbols.push({
        filePath: relPath,
        symbolName: mRustGoPy[1],
        signature: trimmed.slice(0, 140),
        kind: "symbol",
        lineNumber: i + 1,
      });
    }
  }
  return symbols;
}

const LICENSE_FILENAME_RE =
  /^(?:licen[cs]e|copying|unlicense)(?:[-_.][a-z0-9]+)?(?:\.(?:md|txt|rst|adoc|html?))?$/i;

function detectSpdxFromText(txt: string): string | null {
  const upper = txt.toUpperCase();
  // Fail closed: inspect strong/weak copyleft and source-available/proprietary terms BEFORE permissive notices.
  if (upper.includes("AFFERO GENERAL PUBLIC LICENSE")) return "AGPL-3.0-only";
  if (upper.includes("SERVER SIDE PUBLIC LICENSE") || /\bSSPL\b/.test(upper)) return "SSPL-1.0";
  if (upper.includes("BUSINESS SOURCE LICENSE") || /\bBUSL\b/.test(upper)) return "BUSL-1.1";
  if (upper.includes("ELASTIC LICENSE")) return "Elastic-2.0";
  if (upper.includes("COMMONS CLAUSE")) return "Proprietary";
  if (upper.includes("CREATIVE COMMONS ATTRIBUTION-SHAREALIKE")) return "CC-BY-SA-4.0";
  if (
    upper.includes("GNU GENERAL PUBLIC LICENSE") &&
    (upper.includes("VERSION 3") || upper.includes("GPLV3") || upper.includes("GPL-3"))
  ) {
    return "GPL-3.0-only";
  }
  if (
    upper.includes("GNU GENERAL PUBLIC LICENSE") &&
    (upper.includes("VERSION 2") || upper.includes("GPLV2") || upper.includes("GPL-2"))
  ) {
    return "GPL-2.0-only";
  }
  if (upper.includes("GNU GENERAL PUBLIC LICENSE")) return "GPL-3.0-only";
  if (upper.includes("GNU LESSER GENERAL PUBLIC LICENSE")) return "LGPL-3.0-or-later";
  if (upper.includes("MOZILLA PUBLIC LICENSE") && upper.includes("VERSION 2.0")) return "MPL-2.0";

  if (upper.includes("PERMISSION IS HEREBY GRANTED, FREE OF CHARGE") && upper.includes("MIT")) {
    return "MIT";
  }
  if (upper.includes("APACHE LICENSE") && upper.includes("VERSION 2.0")) return "Apache-2.0";
  if (
    upper.includes("BSD 3-CLAUSE") ||
    upper.includes("REDISTRIBUTION AND USE IN SOURCE AND BINARY FORMS")
  ) {
    return "BSD-3-Clause";
  }
  if (upper.includes("ISC LICENSE")) return "ISC";
  if (upper.includes("ALL RIGHTS RESERVED")) return "Proprietary";
  return null;
}

const SPDX_MARKER_LOWER = "spdx-license-identifier:";
const SPDX_COMMENT_CLOSERS = ["*/", "-->", "--]]", "*)"] as const;

function isWhitespaceChar(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === "\f" ||
    ch === "\v" ||
    /\s/.test(ch)
  );
}

function stripTrailingSpdxCloser(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && isWhitespaceChar(raw[start] as string)) start += 1;
  while (end > start && isWhitespaceChar(raw[end - 1] as string)) end -= 1;
  for (const closer of SPDX_COMMENT_CLOSERS) {
    if (end - start >= closer.length && raw.slice(end - closer.length, end) === closer) {
      end -= closer.length;
      while (end > start && isWhitespaceChar(raw[end - 1] as string)) end -= 1;
      break;
    }
  }
  return raw.slice(start, end);
}

export function extractInlineSpdxIdentifiers(content: string): string[] {
  const out: string[] = [];
  let lineStart = 0;
  while (lineStart <= content.length) {
    const nl = content.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? content.length : nl;
    const line = content.slice(lineStart, lineEnd);
    lineStart = nl === -1 ? content.length + 1 : nl + 1;

    const markerIdx = line.toLowerCase().indexOf(SPDX_MARKER_LOWER);
    if (markerIdx === -1) continue;
    const raw = line.slice(markerIdx + SPDX_MARKER_LOWER.length);
    const cleaned = stripTrailingSpdxCloser(raw);
    if (cleaned === "") continue;
    // Fail closed when inline header exceeds expression bound instead of skipping obfuscated payloads.
    out.push(cleaned.length > MAX_SPDX_EXPRESSION_LENGTH ? "__SPDX_OVERSIZED__" : cleaned);
  }
  return out;
}

type LicenseFileResult =
  | { readonly status: "ok"; readonly spdx: string }
  | { readonly status: "missing_root" | "unrecognized" };

function classifyLicenseFiles(repoDir: string, relFiles: readonly string[]): LicenseFileResult {
  const licenseFiles = relFiles
    .filter((f) => {
      const base = f.split("/").pop() ?? "";
      return LICENSE_FILENAME_RE.test(base);
    })
    .sort((a, b) => a.localeCompare(b));
  // Fail closed when root repository has no recognized license/copying file.
  if (!licenseFiles.some((f) => !f.includes("/"))) {
    return { status: "missing_root" };
  }

  let strictestSpdx: string | null = null;
  let strictestRank = -1;
  for (const licensePath of licenseFiles) {
    const full = join(repoDir, licensePath);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.size === 0 || st.size > MAX_LICENSE_FILE_BYTES) {
        return { status: "unrecognized" };
      }
    } catch {
      return { status: "unrecognized" };
    }
    const spdx = detectSpdxFromText(readFileSync(full, "utf8"));
    if (spdx === null) {
      return { status: "unrecognized" };
    }
    const tier = resolveSpdxAndTier(spdx).cleanRoomTier;
    const rank = CLEAN_ROOM_TIER_RANK[tier];
    if (rank > strictestRank) {
      strictestRank = rank;
      strictestSpdx = spdx;
    }
  }
  return strictestSpdx ? { status: "ok", spdx: strictestSpdx } : { status: "unrecognized" };
}

export function detectSpdxLicenseFromFiles(
  repoDir: string,
  relFiles: readonly string[],
): string | null {
  const res = classifyLicenseFiles(repoDir, relFiles);
  return res.status === "ok" ? res.spdx : null;
}

export async function extractGitHubRepo(input: {
  readonly rawUrl: string;
  readonly cleanRoomMode?: CleanRoomMode | undefined;
  readonly titleOverride?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  const isLocalFile =
    input.runtime?.allowLocalRepoForTests === true &&
    (input.rawUrl.startsWith("file://") || input.rawUrl.startsWith("/"));

  let canonicalKey: string;
  let canonicalUrl: string | null;
  let repoFullName: string;
  let cloneTarget: string;

  if (isLocalFile) {
    const repoPath = input.rawUrl.startsWith("file://")
      ? new URL(input.rawUrl).pathname
      : input.rawUrl;
    const baseName = repoPath
      .replace(/\.git$/, "")
      .split("/")
      .filter(Boolean)
      .slice(-2)
      .join("/");
    repoFullName = baseName || "local/repo";
    canonicalKey = `gh:${repoFullName.toLowerCase()}`;
    canonicalUrl = `https://github.com/${repoFullName.toLowerCase()}`;
    cloneTarget = input.rawUrl.startsWith("file://") ? input.rawUrl : `file://${repoPath}`;
  } else {
    const canon = canonicalizeRef(input.rawUrl);
    if (canon.modality !== "github_repo" || !canon.repoFullName || !canon.canonicalUrl) {
      throw new Error(`github connector expects a GitHub repo URL (got ${input.rawUrl})`);
    }
    await resolveAndPin(canon.canonicalUrl, {
      allowLoopbackForTests: input.runtime?.allowLoopbackForTests,
      allowedPorts: input.runtime?.allowedPortsForTests,
    });
    repoFullName = canon.repoFullName;
    canonicalKey = canon.canonicalKey;
    canonicalUrl = canon.canonicalUrl;
    cloneTarget = `${canon.canonicalUrl}.git`;
  }

  // Pre-clone SPDX firewall when caller/metadata declares an unapproved license under strict_mit
  if (input.runtime?.expectedLicenseSpdx !== undefined) {
    const preCheck = resolveSpdxAndTier(
      input.runtime.expectedLicenseSpdx,
      input.runtime.declaredCleanRoomTier,
    );
    if (
      input.cleanRoomMode === "strict_mit" &&
      !isCleanRoomVisible("strict_mit", preCheck.cleanRoomTier, "github_ast_map", true)
    ) {
      throw new LicenseFirewallError(
        `pre-clone clean-room firewall blocked ${repoFullName} (${preCheck.licenseSpdx ?? preCheck.cleanRoomTier}) under strict_mit`,
      );
    }
  }

  if (cloneTarget.startsWith("-")) {
    throw new Error("invalid git remote URL starting with '-'");
  }

  const tmpParent = mkdtempSync(join(tmpdir(), "rst-gh-"));
  const cloneDir = join(tmpParent, "repo");
  const cli = input.runtime?.cliRunner ?? defaultGitRunner;
  const proxy =
    !isLocalFile && !input.runtime?.cliRunner
      ? await startSsrfPinningProxy({
          allowLoopbackForTests: input.runtime?.allowLoopbackForTests,
          allowedPorts: input.runtime?.allowedPortsForTests,
        })
      : null;
  const proxyEnv = proxy ? buildGitProxyEnv(proxy.url) : undefined;
  const gitEnv = buildIsolatedGitEnv(proxyEnv);
  try {
    const cloneRes = await cli(
      "git",
      buildGitSubcommandArgs(
        [
          "clone",
          "--depth",
          "1",
          "--filter=blob:none",
          "--no-recurse-submodules",
          "--no-checkout",
          "--",
          cloneTarget,
          cloneDir,
        ],
        proxy?.url,
      ),
      { timeoutMs: 60_000, env: gitEnv },
    );
    if (cloneRes.code !== 0) {
      throw new Error(`git sparse clone failed: ${cloneRes.stderr || cloneRes.stdout}`);
    }

    // Enumerate tree metadata BEFORE checking out blobs so license files across the whole tree
    // and bounded checkout byte/file limits are known upfront.
    const lsTreeRes = await cli(
      "git",
      buildGitSubcommandArgs(
        ["-C", cloneDir, "ls-tree", "-r", "-l", "--full-tree", "-z", "HEAD"],
        proxy?.url,
      ),
      { timeoutMs: 15_000, env: gitEnv },
    );
    if (lsTreeRes.code !== 0) {
      throw new Error(`git ls-tree failed: ${lsTreeRes.stderr || lsTreeRes.stdout}`);
    }

    const plan = parseGitLsTreeOutput(lsTreeRes.stdout);
    const docFiles: string[] = [];
    const codeFiles: string[] = [];
    let selectedBytes = 0;
    for (const entry of plan.candidateFiles) {
      if (docFiles.length < 20 && isDocFile(entry.relPath)) {
        if (selectedBytes + entry.size <= MAX_REPO_TOTAL_BYTES) {
          docFiles.push(entry.relPath);
          selectedBytes += entry.size;
        }
        continue;
      }
      if (codeFiles.length < 60 && isSourceCodeFile(entry.relPath)) {
        if (selectedBytes + entry.size <= MAX_REPO_TOTAL_BYTES) {
          codeFiles.push(entry.relPath);
          selectedBytes += entry.size;
        }
      }
    }

    const pathsToCheckout = [...new Set([...plan.licensePaths, ...docFiles, ...codeFiles])];
    for (let i = 0; i < pathsToCheckout.length; i += 100) {
      const chunk = pathsToCheckout.slice(i, i + 100);
      const checkoutRes = await cli(
        "git",
        [
          "--literal-pathspecs",
          ...buildGitSubcommandArgs(
            ["-C", cloneDir, "checkout", "HEAD", "--", ...chunk],
            proxy?.url,
          ),
        ],
        { timeoutMs: 30_000, env: gitEnv },
      );
      if (checkoutRes.code !== 0) {
        throw new Error(`git bounded checkout failed: ${checkoutRes.stderr || checkoutRes.stdout}`);
      }
    }

    const headRes = await cli(
      "git",
      buildGitSubcommandArgs(["-C", cloneDir, "rev-parse", "HEAD"]),
      { timeoutMs: 10_000, env: gitEnv },
    );
    const commitSha = headRes.stdout.trim() || "0000000";

    const branchRes = await cli(
      "git",
      buildGitSubcommandArgs(["-C", cloneDir, "rev-parse", "--abbrev-ref", "HEAD"]),
      { timeoutMs: 10_000, env: gitEnv },
    );
    const defaultBranch =
      branchRes.stdout.trim() && branchRes.stdout.trim() !== "HEAD"
        ? branchRes.stdout.trim()
        : "main";

    const files = plan.candidateFiles.slice(0, MAX_REPO_FILES).map((c) => c.relPath);
    const docContents = new Map<string, string>();
    const codeContents = new Map<string, string>();
    const inlineSpdxCandidates: string[] = [];

    for (const df of docFiles) {
      const full = join(cloneDir, df);
      const st = lstatSync(full);
      if (!st.isFile() || st.size > MAX_REPO_FILE_BYTES) continue;
      const content = readFileSync(full, "utf8");
      docContents.set(df, content);
      inlineSpdxCandidates.push(...extractInlineSpdxIdentifiers(content));
    }
    for (const cf of codeFiles) {
      const full = join(cloneDir, cf);
      const st = lstatSync(full);
      if (!st.isFile() || st.size > MAX_REPO_FILE_BYTES) continue;
      const content = readFileSync(full, "utf8");
      codeContents.set(cf, content);
      inlineSpdxCandidates.push(...extractInlineSpdxIdentifiers(content));
    }

    let combinedSpdx: string | null = null;
    let fallbackTier: CleanRoomTier = "unlicensed";
    if (!plan.licenseEvidenceComplete) {
      fallbackTier = "unknown";
    } else {
      const fileDetection = classifyLicenseFiles(cloneDir, plan.licensePaths);
      if (fileDetection.status === "ok") {
        combinedSpdx = fileDetection.spdx;
      } else if (fileDetection.status === "missing_root") {
        fallbackTier = "unlicensed";
      } else {
        fallbackTier = "unknown";
      }
    }

    if (combinedSpdx !== null) {
      let strictestRank = CLEAN_ROOM_TIER_RANK[resolveSpdxAndTier(combinedSpdx).cleanRoomTier];
      for (const inlineExpr of inlineSpdxCandidates) {
        try {
          const tier = resolveSpdxAndTier(inlineExpr).cleanRoomTier;
          const rank = CLEAN_ROOM_TIER_RANK[tier];
          if (tier === "unknown" || tier === "unlicensed" || tier === "proprietary") {
            combinedSpdx = null;
            fallbackTier = "unknown";
            break;
          }
          if (rank > strictestRank) {
            strictestRank = rank;
            combinedSpdx = inlineExpr;
          }
        } catch {
          combinedSpdx = null;
          fallbackTier = "unknown";
          break;
        }
      }
    }

    const detectedSpdx = input.runtime?.expectedLicenseSpdx ?? combinedSpdx ?? "NOASSERTION";
    const resolvedLicense = resolveSpdxAndTier(
      detectedSpdx === "NOASSERTION" ? null : detectedSpdx,
      input.runtime?.declaredCleanRoomTier ??
        (detectedSpdx === "NOASSERTION" ? fallbackTier : undefined),
    );

    const items: SubItemInput[] = [];
    const title = input.titleOverride ?? repoFullName;

    // Layer 1: github_doc (README / docs / ARCHITECTURE / AGENTS.md)
    if (docFiles.length > 0) {
      const combinedDocs = docFiles
        .map((f) => `# ${f}\n\n${(docContents.get(f) ?? "").trim()}`)
        .join("\n\n");
      const docSpans = chunkStructuredMarkdown({
        title: `${repoFullName} docs`,
        text: combinedDocs,
      });
      if (docSpans.length > 0) {
        items.push({
          itemKind: "github_doc",
          text: combinedDocs,
          contextHeader: `${repoFullName} docs`,
          spans: docSpans,
          parserVersion: "git_sparse",
        });
      }
    }

    // Layer 2: github_ast_map (prioritizing src/, lib/, packages/, crates/, app/ before bench/)
    const symbols: RepoSymbolInput[] = [];
    for (const cf of codeFiles) {
      const content = codeContents.get(cf) ?? "";
      symbols.push(...extractSymbolsFromSource(cf, content));
    }
    if (symbols.length > 0) {
      const astSpans = chunkRepoSymbols({
        repoFullName,
        commitSha,
        symbols,
      });
      const astSummary = astSpans.map((s) => `${s.contextHeader}\n${s.text}`).join("\n\n");
      items.push({
        itemKind: "github_ast_map",
        text: astSummary,
        contextHeader: `${repoFullName}@${commitSha.slice(0, 7)} AST map`,
        spans: astSpans,
        parserVersion: "tree_sitter",
      });
    }

    // Layer 3: github_release (ONLY genuine annotated git tags — NEVER synthesize fake releases!)
    const tagRes = await cli(
      "git",
      buildGitSubcommandArgs([
        "-C",
        cloneDir,
        "for-each-ref",
        "refs/tags",
        "--sort=-creatordate",
        "--format=%(refname:short)\t%(objecttype)\t%(contents:subject)",
      ]),
      { timeoutMs: 10_000, env: gitEnv },
    );
    const realReleases = tagRes.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [tagName, objType, subject] = line.split("\t");
        return { tagName: tagName ?? "", objType: objType ?? "", subject: subject ?? "" };
      })
      .filter((t) => t.objType === "tag" && t.tagName !== "" && t.subject !== "");

    if (realReleases.length > 0) {
      const relMarkdown = realReleases
        .slice(0, 10)
        .map((r) => `## Release ${r.tagName}\n\n${r.subject}`)
        .join("\n\n");
      const relSpans = chunkStructuredMarkdown({
        title: `${repoFullName} releases`,
        text: relMarkdown,
      });
      items.push({
        itemKind: "github_release",
        text: relMarkdown,
        contextHeader: `${repoFullName} releases`,
        spans: relSpans,
        parserVersion: "git_sparse",
      });
    }

    // Ensure at least one github_doc summary item when a repo has neither doc nor parsed symbols
    if (items.length === 0) {
      const listing = files.slice(0, 50).join("\n") || "(empty repository)";
      const fallbackText = `# ${repoFullName}\n\nFiles:\n${listing}`;
      items.push({
        itemKind: "github_doc",
        text: fallbackText,
        contextHeader: `${repoFullName} summary`,
        spans: chunkStructuredMarkdown({ title: `${repoFullName} summary`, text: fallbackText }),
        parserVersion: "git_sparse",
      });
    }

    return {
      kind: "ok",
      extractorUsed: "git_sparse",
      ssrfPolicyOk: true,
      data: {
        modality: "github_repo",
        canonicalKey,
        canonicalUrl,
        title,
        ...(repoFullName.split("/")[0] ? { authorOrChannel: repoFullName.split("/")[0] } : {}),
        repoFullName,
        repoDefaultBranch: defaultBranch,
        repoCommitSha: commitSha,
        repoArchived: false,
        licenseSpdx: resolvedLicense.licenseSpdx ?? detectedSpdx,
        declaredCleanRoomTier: resolvedLicense.cleanRoomTier,
        snapshotContent: Buffer.from(items.map((i) => i.text).join("\n\n---\n\n"), "utf8"),
        snapshotFormat: "markdown",
        items,
        metadata: {
          filesScanned: files.length,
          symbolsExtracted: symbols.length,
          releasesFound: realReleases.length,
          cloneTarget: isLocalFile ? "[local-test-repo]" : cloneTarget,
        },
      },
    };
  } finally {
    if (proxy) await proxy.close();
    rmSync(tmpParent, { recursive: true, force: true });
  }
}

export async function checkArtifactFreshness(
  hub: StudioHub,
  principal: StudioPrincipal,
  artifactId: string,
  runtime?: ConnectorRuntimeOptions | undefined,
): Promise<{
  readonly artifactId: string;
  readonly freshnessStatus: string;
  readonly changed: boolean;
  readonly newCommitSha?: string | undefined;
}> {
  const zoom = hub.zoomArtifactOrSpan(principal, { artifactId });
  const art = zoom.artifact;
  if (!principal.writable.includes(art.scope)) {
    throw new ScopeDeniedError("write");
  }
  const policy = hub.getScopePolicy(principal, art.scope);
  if ((art.scope.startsWith("client/") || !policy.allowExternalFetch) && art.canonicalUrl) {
    throw new Error(`external refresh is disabled for scope "${art.scope}"`);
  }
  const db = hub.db;
  const now = Date.now();

  if (art.modality === "github_repo") {
    const lsRemoteUrl =
      runtime?.allowLocalRepoForTests &&
      art.metadata &&
      typeof art.metadata["localRepoPath"] === "string"
        ? (art.metadata["localRepoPath"] as string)
        : art.canonicalUrl
          ? `${art.canonicalUrl}.git`
          : null;
    if (!lsRemoteUrl) {
      throw new Error(`artifact ${artifactId} lacks remote URL for git ls-remote`);
    }
    if (lsRemoteUrl.startsWith("-")) {
      throw new Error("invalid git remote URL starting with '-'");
    }
    const isLocalPath = lsRemoteUrl.startsWith("file://") || lsRemoteUrl.startsWith("/");
    if (!isLocalPath) {
      await resolveAndPin(lsRemoteUrl, {
        allowLoopbackForTests: runtime?.allowLoopbackForTests,
        allowedPorts: runtime?.allowedPortsForTests,
      });
    }
    const cli = runtime?.cliRunner ?? defaultGitRunner;
    const proxy =
      !isLocalPath && !runtime?.cliRunner
        ? await startSsrfPinningProxy({
            allowLoopbackForTests: runtime?.allowLoopbackForTests,
            allowedPorts: runtime?.allowedPortsForTests,
          })
        : null;
    const lsProxyEnv = proxy ? buildGitProxyEnv(proxy.url) : undefined;
    const lsGitEnv = buildIsolatedGitEnv(lsProxyEnv);
    const res = await cli(
      "git",
      buildGitSubcommandArgs(["ls-remote", "--", lsRemoteUrl, "HEAD"], proxy?.url),
      { timeoutMs: 20_000, env: lsGitEnv },
    ).finally(() => (proxy ? proxy.close() : Promise.resolve()));
    if (res.code !== 0) {
      db.prepare(
        "UPDATE artifact SET last_checked_at = ?, freshness_status = 'unreachable' WHERE id = ?",
      ).run(now, art.id);
      return { artifactId: art.id, freshnessStatus: "unreachable", changed: false };
    }
    const headSha = res.stdout.trim().split(/\s+/)[0] ?? "";
    const changed = Boolean(headSha && art.repoCommitSha && headSha !== art.repoCommitSha);
    const nextStatus = changed ? "stale" : "fresh";
    db.prepare("UPDATE artifact SET last_checked_at = ?, freshness_status = ? WHERE id = ?").run(
      now,
      nextStatus,
      art.id,
    );
    return {
      artifactId: art.id,
      freshnessStatus: nextStatus,
      changed,
      ...(headSha ? { newCommitSha: headSha } : {}),
    };
  }

  if (art.canonicalUrl) {
    const reqHeaders: Record<string, string> = {};
    if (art.httpEtag) reqHeaders["If-None-Match"] = art.httpEtag;
    if (art.httpLastModified) reqHeaders["If-Modified-Since"] = art.httpLastModified;
    try {
      const res = await resolveAndPinFetch(art.canonicalUrl, {
        allowLoopbackForTests: runtime?.allowLoopbackForTests,
        allowedPorts: runtime?.allowedPortsForTests,
        customFetcher: runtime?.customFetcher,
        headers: reqHeaders,
      });
      if (res.status === 304) {
        db.prepare(
          "UPDATE artifact SET last_checked_at = ?, freshness_status = 'fresh' WHERE id = ?",
        ).run(now, art.id);
        return { artifactId: art.id, freshnessStatus: "fresh", changed: false };
      }
      if (res.status === 404 || res.status === 410) {
        db.prepare(
          "UPDATE artifact SET last_checked_at = ?, http_status = ?, freshness_status = 'unreachable' WHERE id = ?",
        ).run(now, res.status, art.id);
        return { artifactId: art.id, freshnessStatus: "unreachable", changed: true };
      }
      const nextSha = sha256Hex(res.body);
      const changed = art.snapshotSha256 !== null ? nextSha !== art.snapshotSha256 : true;
      const nextStatus = changed ? "stale" : "fresh";
      db.prepare(
        "UPDATE artifact SET last_checked_at = ?, http_status = ?, freshness_status = ? WHERE id = ?",
      ).run(now, res.status, nextStatus, art.id);
      return { artifactId: art.id, freshnessStatus: nextStatus, changed };
    } catch {
      db.prepare(
        "UPDATE artifact SET last_checked_at = ?, freshness_status = 'unreachable' WHERE id = ?",
      ).run(now, art.id);
      return { artifactId: art.id, freshnessStatus: "unreachable", changed: false };
    }
  }

  db.prepare("UPDATE artifact SET last_checked_at = ? WHERE id = ?").run(now, art.id);
  return { artifactId: art.id, freshnessStatus: art.freshnessStatus, changed: false };
}
