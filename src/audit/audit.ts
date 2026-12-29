import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { documentTerms, ScopeDeniedError } from "relembra";
import type { StudioDatabase } from "../db/database.js";
import type { StudioPrincipal } from "../types.js";

export type AuditFindingKind =
  | "supersession_cycle"
  | "supersession_missing_target"
  | "supersession_retracted_target"
  | "supersession_redacted_target"
  | "stale_summary"
  | "pending_erasure"
  | "overlap_lead"
  | "one_time_note_lead"
  | "stale_memory_reference";

export interface AuditFinding {
  readonly kind: AuditFindingKind;
  readonly severity: "error" | "warn" | "info";
  readonly scope?: string | undefined;
  readonly memoryId?: string | undefined;
  readonly targetId?: string | undefined;
  readonly source?: string | undefined;
  readonly line?: number | undefined;
  readonly classification?: "active_reference" | "historical_reference" | undefined;
  readonly message: string;
}

export type AnchorStatus = "fresh" | "confirmed_stale" | "verification_unavailable";

export interface FileAnchorFinding {
  readonly source: string;
  readonly line: number;
  readonly anchorPath: string;
  readonly hashKind: "sha256" | "git-blob" | "unknown";
  readonly expectedHash: string;
  readonly actualHash?: string | undefined;
  readonly status: AnchorStatus;
  readonly reason?: string | undefined;
}

export interface StudioAuditReport {
  readonly ok: boolean;
  readonly scopes: readonly string[];
  readonly scannedDocs: number;
  readonly findings: readonly AuditFinding[];
  readonly anchors: readonly FileAnchorFinding[];
  readonly summary: {
    readonly totalFindings: number;
    readonly errors: number;
    readonly warnings: number;
    readonly activeStaleRefs: number;
    readonly historicalStaleRefs: number;
    readonly freshAnchors: number;
    readonly confirmedStaleAnchors: number;
    readonly unavailableAnchors: number;
  };
}

const SKIP_DIRS = new Set([".git", "node_modules", ".scratch"]);
const HISTORICAL_RE =
  /\b(?:changelog|history|hist[oó]rico|superseded|substitu[ií]do|deprecated|archive|arquivo|legacy)\b/i;
const ONE_TIME_RE =
  /(?:\b(?:today|yesterday|hoje|ontem|temporar(?:y|io|ia)|wip|todo|fixme)\b|\bpr\s*#\d+\b|\b20\d{2}-\d{2}-\d{2}\b)/i;
const COMMENT_ANCHOR_RE = /<!--\s*anchor:\s*([^\s]+)\s+([A-Za-z0-9_-]+):([0-9a-fA-F]+)\s*-->/g;
const LINK_ANCHOR_RE = /\[[^\]]*\]\(([^)#\s]+)#([A-Za-z0-9_-]+)=([0-9a-fA-F]+)\)/g;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const GIT_BLOB_RE = /^[0-9a-fA-F]{40}$/;
const TOKEN_RE = /[A-Za-z0-9_-]{8,}/g;

function exactTokenSet(text: string): Set<string> {
  const terms = documentTerms(text);
  const out = new Set<string>();
  for (const [token, counts] of terms.exact) {
    if (counts.kept > 0) out.add(token);
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

function resolveScopes(principal: StudioPrincipal, requested?: readonly string[]): string[] {
  if (!requested || requested.length === 0) return [...principal.readable];
  const out: string[] = [];
  for (const s of requested) {
    if (!principal.readable.includes(s)) throw new ScopeDeniedError("read");
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

function collectMarkdownFiles(rootReal: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        files.push(full);
      }
    }
  };
  walk(rootReal);
  return files;
}

function verifyAnchor(
  rootReal: string | undefined,
  source: string,
  line: number,
  rawPath: string,
  rawKind: string,
  rawHash: string,
): FileAnchorFinding {
  const normalizedKind =
    rawKind.toLowerCase() === "sha256"
      ? "sha256"
      : rawKind.toLowerCase() === "git-blob"
        ? "git-blob"
        : "unknown";
  const expectedHash = rawHash.toLowerCase();
  if (normalizedKind === "unknown") {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: "unknown",
      expectedHash,
      status: "verification_unavailable",
      reason: "unsupported_hash_kind",
    };
  }
  if (
    (normalizedKind === "sha256" && !SHA256_RE.test(expectedHash)) ||
    (normalizedKind === "git-blob" && !GIT_BLOB_RE.test(expectedHash))
  ) {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "invalid_hash_format",
    };
  }
  if (!rootReal) {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "no_scan_docs_root",
    };
  }
  if (rawPath.startsWith("/") || rawPath.includes("\0") || rawPath.includes("\\")) {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "invalid_anchor_path",
    };
  }

  const candidate = resolve(rootReal, rawPath);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  if (candidate !== rootReal && !candidate.startsWith(rootPrefix)) {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "symlink_escape",
    };
  }

  let targetReal: string;
  try {
    targetReal = realpathSync(candidate);
  } catch {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "missing_file",
    };
  }
  if (targetReal !== rootReal && !targetReal.startsWith(rootPrefix)) {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "symlink_escape",
    };
  }

  const st = lstatSync(targetReal, { throwIfNoEntry: false });
  if (!st?.isFile()) {
    return {
      source,
      line,
      anchorPath: rawPath,
      hashKind: normalizedKind,
      expectedHash,
      status: "verification_unavailable",
      reason: "not_a_file",
    };
  }

  const buf = readFileSync(targetReal);
  const actualHash =
    normalizedKind === "sha256"
      ? createHash("sha256").update(buf).digest("hex")
      : createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");

  return {
    source,
    line,
    anchorPath: rawPath,
    hashKind: normalizedKind,
    expectedHash,
    actualHash,
    status: actualHash === expectedHash ? "fresh" : "confirmed_stale",
    ...(actualHash === expectedHash ? {} : { reason: "hash_mismatch" }),
  };
}

function scanDocumentText(
  source: string,
  text: string,
  staleById: ReadonlyMap<string, { readonly scope: string; readonly status: string }>,
  rootReal: string | undefined,
  findings: AuditFinding[],
  anchors: FileAnchorFinding[],
): void {
  const lines = text.split(/\r?\n/);
  let currentHeading = "";
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] as string;
    const lineNo = i + 1;
    const headingMatch = /^#{1,6}\s+(.*)$/.exec(lineText);
    if (headingMatch) currentHeading = headingMatch[1] ?? "";

    const seenIds = new Set<string>();
    for (const match of lineText.matchAll(TOKEN_RE)) {
      const token = match[0];
      const stale = staleById.get(token);
      if (!stale || seenIds.has(token)) continue;
      seenIds.add(token);
      const historical = HISTORICAL_RE.test(lineText) || HISTORICAL_RE.test(currentHeading);
      findings.push({
        kind: "stale_memory_reference",
        severity: historical ? "info" : "warn",
        scope: stale.scope,
        memoryId: token,
        source,
        line: lineNo,
        classification: historical ? "historical_reference" : "active_reference",
        message: `${historical ? "Historical" : "Active"} reference to ${stale.status} memory ${token}`,
      });
    }

    for (const m of lineText.matchAll(COMMENT_ANCHOR_RE)) {
      anchors.push(
        verifyAnchor(rootReal, source, lineNo, m[1] as string, m[2] as string, m[3] as string),
      );
    }
    for (const m of lineText.matchAll(LINK_ANCHOR_RE)) {
      anchors.push(
        verifyAnchor(rootReal, source, lineNo, m[1] as string, m[2] as string, m[3] as string),
      );
    }
  }
}

/**
 * Strictly read-only deterministic audit across Layer 3 hygiene, canonical `doc:*` living
 * documents, and an optional local repository's Markdown files + explicit file anchors.
 */
export function runStudioAudit(
  studioDb: StudioDatabase,
  principal: StudioPrincipal,
  options: {
    readonly scopes?: readonly string[] | undefined;
    readonly scanDocsDir?: string | undefined;
  } = {},
): StudioAuditReport {
  const scopes = resolveScopes(principal, options.scopes);
  const findings: AuditFinding[] = [];
  const anchors: FileAnchorFinding[] = [];
  const db = studioDb.db;

  const staleById = new Map<string, { readonly scope: string; readonly status: string }>();

  if (scopes.length > 0) {
    const ph = scopes.map(() => "?").join(", ");
    const memRows = db
      .prepare(
        `SELECT id, scope, status, text, revision_number, superseded_by, sources
         FROM memories WHERE scope IN (${ph}) ORDER BY seq ASC`,
      )
      .all(...scopes) as {
      id: string;
      scope: string;
      status: string;
      text: string;
      revision_number: number;
      superseded_by: string | null;
      sources: string | null;
    }[];

    const byId = new Map(memRows.map((m) => [m.id, m]));
    const liveByScope = new Map<string, { id: string; tokens: Set<string> }[]>();

    for (const m of memRows) {
      if (m.status !== "live") {
        staleById.set(m.id, { scope: m.scope, status: m.status });
      }
      if (m.status === "superseded") {
        if (!m.superseded_by) {
          findings.push({
            kind: "supersession_missing_target",
            severity: "error",
            scope: m.scope,
            memoryId: m.id,
            message: `Superseded memory ${m.id} has no superseded_by target`,
          });
        } else {
          const target = byId.get(m.superseded_by);
          if (!target) {
            findings.push({
              kind: "supersession_missing_target",
              severity: "error",
              scope: m.scope,
              memoryId: m.id,
              targetId: m.superseded_by,
              message: `Superseded memory ${m.id} points to missing target ${m.superseded_by}`,
            });
          } else if (target.status === "retracted") {
            findings.push({
              kind: "supersession_retracted_target",
              severity: "warn",
              scope: m.scope,
              memoryId: m.id,
              targetId: target.id,
              message: `Superseded memory ${m.id} points to retracted memory ${target.id}`,
            });
          } else if (target.status === "redacted") {
            findings.push({
              kind: "supersession_redacted_target",
              severity: "warn",
              scope: m.scope,
              memoryId: m.id,
              targetId: target.id,
              message: `Superseded memory ${m.id} points to redacted memory ${target.id}`,
            });
          }

          const visited = new Set<string>([m.id]);
          let cur: string | null = m.superseded_by;
          while (cur) {
            if (visited.has(cur)) {
              findings.push({
                kind: "supersession_cycle",
                severity: "error",
                scope: m.scope,
                memoryId: m.id,
                targetId: cur,
                message: `Supersession cycle detected involving ${m.id} and ${cur}`,
              });
              break;
            }
            visited.add(cur);
            cur = byId.get(cur)?.superseded_by ?? null;
          }
        }
      }

      if (m.status === "live" && m.sources) {
        try {
          const parsed = JSON.parse(m.sources) as unknown;
          if (Array.isArray(parsed)) {
            for (const src of parsed) {
              if (
                typeof src !== "object" ||
                src === null ||
                Array.isArray(src) ||
                typeof (src as { memoryId?: unknown }).memoryId !== "string" ||
                typeof (src as { revision?: unknown }).revision !== "number"
              ) {
                continue;
              }
              const { memoryId: srcId, revision: expectedRev } = src as {
                memoryId: string;
                revision: number;
              };
              const srcMem = byId.get(srcId);
              if (!srcMem) {
                findings.push({
                  kind: "stale_summary",
                  severity: "warn",
                  scope: m.scope,
                  memoryId: m.id,
                  targetId: srcId,
                  message: `Summary ${m.id} references missing source memory ${srcId}@${expectedRev}`,
                });
              } else if (srcMem.status !== "live") {
                findings.push({
                  kind: "stale_summary",
                  severity: "warn",
                  scope: m.scope,
                  memoryId: m.id,
                  targetId: srcId,
                  message: `Summary ${m.id} references ${srcMem.status} source memory ${srcId}@${expectedRev}`,
                });
              } else if (srcMem.revision_number !== expectedRev) {
                findings.push({
                  kind: "stale_summary",
                  severity: "warn",
                  scope: m.scope,
                  memoryId: m.id,
                  targetId: srcId,
                  message: `Summary ${m.id} references revision ${expectedRev} of ${srcId} (current revision ${srcMem.revision_number})`,
                });
              }
            }
          }
        } catch {
          // Malformed JSON sources are skipped by read-only audit.
        }
      }

      if (m.status === "live" && !m.sources) {
        if (ONE_TIME_RE.test(m.text)) {
          findings.push({
            kind: "one_time_note_lead",
            severity: "info",
            scope: m.scope,
            memoryId: m.id,
            message: `Memory ${m.id} contains time-bound or temporary phrasing`,
          });
        }
        const tokens = exactTokenSet(m.text);
        const list = liveByScope.get(m.scope) ?? [];
        for (const prev of list) {
          const score = jaccard(tokens, prev.tokens);
          if (score >= 0.6) {
            findings.push({
              kind: "overlap_lead",
              severity: "info",
              scope: m.scope,
              memoryId: m.id,
              targetId: prev.id,
              message: `High lexical overlap (${score.toFixed(2)}) between live memories ${prev.id} and ${m.id}`,
            });
          }
        }
        list.push({ id: m.id, tokens });
        liveByScope.set(m.scope, list);
      }
    }
  }

  const scrub = db.prepare("SELECT redacted, scrubbed FROM wal_scrub WHERE id = 1").get() as
    | { redacted: number; scrubbed: number }
    | undefined;
  if (scrub && scrub.redacted > scrub.scrubbed) {
    findings.push({
      kind: "pending_erasure",
      severity: "error",
      message: `Pending WAL erasure scrub: redacted=${scrub.redacted} scrubbed=${scrub.scrubbed}`,
    });
  }

  let rootReal: string | undefined;
  if (options.scanDocsDir) {
    rootReal = realpathSync(options.scanDocsDir);
  }

  let scannedDocs = 0;
  if (scopes.length > 0) {
    const ph = scopes.map(() => "?").join(", ");
    const docRows = db
      .prepare(
        `SELECT a.canonical_key, s.text
         FROM artifact a
         JOIN item i ON i.artifact_id = a.id AND i.scope = a.scope
         JOIN span s ON s.item_id = i.id AND s.scope = a.scope
         WHERE a.scope IN (${ph})
           AND a.canonical_key LIKE 'doc:%'
           AND a.deleted_at IS NULL
           AND i.deleted_at IS NULL
           AND i.branch_status = 'canonical'
         ORDER BY a.canonical_key ASC, s.ordinal ASC`,
      )
      .all(...scopes) as { canonical_key: string; text: string }[];

    const byKey = new Map<string, string[]>();
    for (const row of docRows) {
      const chunks = byKey.get(row.canonical_key) ?? [];
      chunks.push(row.text);
      byKey.set(row.canonical_key, chunks);
    }
    for (const [key, chunks] of byKey) {
      scannedDocs += 1;
      scanDocumentText(key, chunks.join("\n"), staleById, rootReal, findings, anchors);
    }
  }

  if (rootReal) {
    const mdFiles = collectMarkdownFiles(rootReal);
    for (const filePath of mdFiles) {
      scannedDocs += 1;
      const rel = relative(rootReal, filePath).split(sep).join("/");
      const content = readFileSync(filePath, "utf8");
      scanDocumentText(rel, content, staleById, rootReal, findings, anchors);
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const activeStaleRefs = findings.filter(
    (f) => f.kind === "stale_memory_reference" && f.classification === "active_reference",
  ).length;
  const historicalStaleRefs = findings.filter(
    (f) => f.kind === "stale_memory_reference" && f.classification === "historical_reference",
  ).length;
  const freshAnchors = anchors.filter((a) => a.status === "fresh").length;
  const confirmedStaleAnchors = anchors.filter((a) => a.status === "confirmed_stale").length;
  const unavailableAnchors = anchors.filter((a) => a.status === "verification_unavailable").length;

  return {
    ok: errors === 0 && confirmedStaleAnchors === 0,
    scopes,
    scannedDocs,
    findings,
    anchors,
    summary: {
      totalFindings: findings.length,
      errors,
      warnings,
      activeStaleRefs,
      historicalStaleRefs,
      freshAnchors,
      confirmedStaleAnchors,
      unavailableAnchors,
    },
  };
}

export function formatStudioAuditMarkdown(report: StudioAuditReport): string {
  const lines: string[] = [
    "# Relembra Studio Audit",
    "",
    `- Status: ${report.ok ? "ok" : "issues_found"}`,
    `- Scopes: ${report.scopes.join(", ") || "(none)"}`,
    `- Scanned documents: ${report.scannedDocs}`,
    `- Findings: ${report.summary.totalFindings} (${report.summary.errors} errors, ${report.summary.warnings} warnings)`,
    `- Stale memory refs: ${report.summary.activeStaleRefs} active, ${report.summary.historicalStaleRefs} historical`,
    `- File anchors: ${report.summary.freshAnchors} fresh, ${report.summary.confirmedStaleAnchors} confirmed_stale, ${report.summary.unavailableAnchors} verification_unavailable`,
    "",
    "## Findings",
    "",
  ];
  if (report.findings.length === 0) {
    lines.push("None.");
  } else {
    for (const f of report.findings) {
      const loc = f.source ? ` (${f.source}${f.line ? `:${f.line}` : ""})` : "";
      lines.push(`- [${f.severity}] \`${f.kind}\`${loc}: ${f.message}`);
    }
  }
  lines.push("", "## File Anchors", "");
  if (report.anchors.length === 0) {
    lines.push("None.");
  } else {
    for (const a of report.anchors) {
      const detail = a.reason ? ` (${a.reason})` : "";
      lines.push(
        `- [${a.status}] ${a.source}:${a.line} -> \`${a.anchorPath}\` (${a.hashKind})${detail}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Writes the audit Markdown report refusing symlinks and enforcing mode 0600. */
export function writeAuditMarkdownFile(filePath: string, content: string): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  const fd = openSync(filePath, flags, 0o600);
  try {
    writeSync(fd, content, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
}
