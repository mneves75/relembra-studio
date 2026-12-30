import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { ScopeDeniedError } from "relembra";
import type { IngestJobRunner } from "../connectors/runner.js";
import { sha256Hex } from "../db/chunker.js";
import { cachedStmt } from "../db/database.js";
import { assertValidWhySaved, type StudioHub } from "../db/hub.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import type { DirectoryImportResult, MarkdownExportResult, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";
import { extractDocumentDateMs } from "./date.js";
import { docCanonicalKey, normalizeDocPath } from "./path.js";

const MAX_IMPORT_FILE_BYTES = 4 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules", ".scratch"]);

const PLAIN_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function isPlainSegment(raw: string): boolean {
  return PLAIN_SEGMENT_RE.test(raw) && raw !== "." && raw !== ".." && !raw.includes("--");
}

function encodeSegment(raw: string, fallback: string, forceHash = false): string {
  const norm = raw.normalize("NFC");
  if (!forceHash && isPlainSegment(norm)) return norm;
  const cleaned = norm.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || fallback;
  return `${cleaned}--${sha256Hex(raw).slice(0, 8)}`;
}

function foldPath(raw: string): string {
  return raw.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

function buildCollisionSafeSegmentMap(
  values: readonly string[],
  fallback: string,
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const raw of values) {
    const fold = foldPath(encodeSegment(raw, fallback));
    counts.set(fold, (counts.get(fold) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  const used = new Set<string>();
  for (const raw of values) {
    const base = encodeSegment(raw, fallback);
    const fold = foldPath(base);
    let candidate = (counts.get(fold) ?? 0) > 1 ? encodeSegment(raw, fallback, true) : base;
    if (used.has(foldPath(candidate))) {
      candidate = `${candidate.split("--")[0] || fallback}--${sha256Hex(raw).slice(0, 12)}`;
    }
    used.add(foldPath(candidate));
    map.set(raw, candidate);
  }
  return map;
}

function assertNoPlannedPathCollisions(planned: readonly { readonly rel: string }[]): void {
  const filesByFold = new Map<string, string>();
  const dirPrefixes = new Map<string, string>();
  for (const { rel } of planned) {
    const fold = foldPath(rel);
    const existingFile = filesByFold.get(fold);
    if (existingFile !== undefined) {
      throw new RangeError(`export path collision between "${existingFile}" and "${rel}"`);
    }
    const existingDir = dirPrefixes.get(fold);
    if (existingDir !== undefined) {
      throw new RangeError(`export file/directory conflict between "${rel}" and "${existingDir}"`);
    }
    const parts = fold.split("/");
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix ? `${prefix}/${parts[i]}` : (parts[i] as string);
      const conflictFile = filesByFold.get(prefix);
      if (conflictFile !== undefined) {
        throw new RangeError(
          `export file/directory conflict between "${conflictFile}" and "${rel}"`,
        );
      }
      if (!dirPrefixes.has(prefix)) dirPrefixes.set(prefix, rel);
    }
    filesByFold.set(fold, rel);
  }
}

function assertNoSymlinkSegments(rootReal: string, relPosix: string): string {
  const parts = relPosix.split("/").filter(Boolean);
  let cur = rootReal;
  for (const part of parts) {
    if (part === "." || part === "..") {
      throw new RangeError("export path traversal rejected");
    }
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new RangeError(`refusing symlink path segment during export: ${relPosix}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  if (cur !== rootReal && !cur.startsWith(prefix)) {
    throw new RangeError("export target escaped output directory");
  }
  return cur;
}

function assertExportTargetsWritable(
  rootReal: string,
  planned: readonly { readonly rel: string }[],
): void {
  for (const { rel } of planned) {
    const target = assertNoSymlinkSegments(rootReal, rel);
    const parts = rel.split("/").filter(Boolean);
    let cur = rootReal;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = join(cur, parts[i] as string);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (st && (st.isSymbolicLink() || !st.isDirectory())) {
        throw new RangeError(`refusing non-directory segment during export: ${rel}`);
      }
    }
    const leafStat = lstatSync(target, { throwIfNoEntry: false });
    if (leafStat && (leafStat.isSymbolicLink() || !leafStat.isFile())) {
      throw new RangeError(`refusing non-file target during export: ${rel}`);
    }
  }
}

function ensurePrivateParentDirs(rootReal: string, relPosix: string): string {
  const target = assertNoSymlinkSegments(rootReal, relPosix);
  const parts = relPosix.split("/").filter(Boolean);
  let cur = rootReal;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] as string;
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(cur, { mode: 0o700 });
      chmodSync(cur, 0o700);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new RangeError(`refusing non-directory segment during export: ${relPosix}`);
    } else {
      chmodSync(cur, 0o700);
    }
  }
  const parentReal = realpathSync(dirname(target));
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  if (parentReal !== rootReal && !parentReal.startsWith(prefix)) {
    throw new RangeError("export parent escaped output directory");
  }
  return target;
}

function safeWriteUnderOut(rootReal: string, relPosix: string, content: string): void {
  const target = ensurePrivateParentDirs(rootReal, relPosix);
  writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(target, 0o600);
}

/**
 * Exports living documents, dossiers, and live Layer-3 memories in the caller's
 * authorized scopes to a portable plain-Markdown directory tree with a manifest.
 * Strictly CLI-only (never exposed over HTTP) and refuses symlinks/path traversal.
 */
export function exportWorkspaceMarkdown(
  hub: StudioHub,
  principal: StudioPrincipal,
  options: {
    readonly outDir: string;
    readonly scopes?: readonly string[] | undefined;
    readonly includeMemories?: boolean | undefined;
    readonly includeDossiers?: boolean | undefined;
  },
): MarkdownExportResult {
  const scopes =
    options.scopes && options.scopes.length > 0
      ? options.scopes.map((s) => {
          if (!principal.readable.includes(s)) throw new ScopeDeniedError("read");
          return s;
        })
      : [...principal.readable];
  const uniqueScopes = [...new Set(scopes)];
  const preStat = lstatSync(options.outDir, { throwIfNoEntry: false });
  if (preStat && (preStat.isSymbolicLink() || !preStat.isDirectory())) {
    throw new RangeError("export output path must be a real directory");
  }

  const exportedAt = new Date().toISOString();
  const scopeDirMap = buildCollisionSafeSegmentMap(uniqueScopes, "scope");
  const docs = [];
  let offset = 0;
  for (;;) {
    const page = hub.listLivingDocumentsPage(principal, {
      scopes: uniqueScopes,
      limit: 500,
      offset,
    });
    docs.push(...page.documents);
    if (!page.hasMore) break;
    offset = page.nextOffset;
  }

  const plannedWrites: { rel: string; content: string }[] = [];
  const exportedDocs: {
    path: string;
    scope: string;
    artifactId: string;
    revision: number;
    textHash: string;
    freshnessStatus: string;
    file: string;
  }[] = [];

  // The list above holds only documents whose current text this principal may read.
  const readHead = cachedStmt(
    hub.db,
    `SELECT i.revision, i.text, i.text_hash AS textHash
     FROM artifact a JOIN item i ON i.id = a.current_item_id
     WHERE a.id = ? AND i.deleted_at IS NULL AND i.branch_status = 'canonical'`,
  );
  for (const doc of docs) {
    if (doc.currentRevision === 0) continue;
    const head = readHead.get(doc.artifactId) as
      | { revision: number; text: string | null; textHash: string }
      | undefined;
    if (typeof head?.text !== "string") continue;
    const normPath = normalizeDocPath(doc.path);
    const relOut = `docs/${scopeDirMap.get(doc.scope) as string}/${normPath}`;
    plannedWrites.push({ rel: relOut, content: head.text });
    exportedDocs.push({
      path: normPath,
      scope: doc.scope,
      artifactId: doc.artifactId,
      revision: head.revision,
      textHash: head.textHash,
      freshnessStatus: doc.freshnessStatus,
      file: relOut,
    });
  }

  const exportedDossiers: {
    id: string;
    scope: string;
    slug: string;
    status: string;
    file: string;
  }[] = [];
  if (options.includeDossiers !== false) {
    const dossiers = hub.listDossiers(principal, uniqueScopes);
    const dossiersByScope = new Map<string, typeof dossiers>();
    for (const d of dossiers) {
      const list = dossiersByScope.get(d.scope) ?? [];
      list.push(d);
      dossiersByScope.set(d.scope, list);
    }
    for (const [scope, list] of dossiersByScope) {
      const slugMap = buildCollisionSafeSegmentMap(
        list.map((d) => d.slug),
        "item",
      );
      const scopeDir = scopeDirMap.get(scope) ?? encodeSegment(scope, "scope", true);
      for (const d of list) {
        const relOut = `dossiers/${scopeDir}/${slugMap.get(d.slug) as string}.md`;
        const body = [
          `# ${d.title}`,
          "",
          `<!-- scope: ${d.scope} | slug: ${d.slug} | status: ${d.status} -->`,
          "",
          d.bodyMarkdown,
          "",
        ].join("\n");
        plannedWrites.push({ rel: relOut, content: body });
        exportedDossiers.push({
          id: d.id,
          scope: d.scope,
          slug: d.slug,
          status: d.status,
          file: relOut,
        });
      }
    }
  }

  let memoriesExported = 0;
  const memoryFiles: { scope: string; count: number; file: string }[] = [];
  if (options.includeMemories !== false && uniqueScopes.length > 0) {
    const memRows = hub.db
      .prepare(
        `SELECT id, scope, text, pinned, noted_at, provenance
         FROM memories
         WHERE status = 'live' AND scope IN (${uniqueScopes.map(() => "?").join(", ")})
         ORDER BY scope ASC, pinned DESC, noted_at DESC`,
      )
      .all(...uniqueScopes) as {
      id: string;
      scope: string;
      text: string;
      pinned: number;
      noted_at: number;
      provenance: string;
    }[];
    const byScope = new Map<string, typeof memRows>();
    for (const row of memRows) {
      const list = byScope.get(row.scope) ?? [];
      list.push(row);
      byScope.set(row.scope, list);
    }
    for (const [scope, list] of byScope) {
      const scopeDir = scopeDirMap.get(scope) ?? encodeSegment(scope, "scope", true);
      const relOut = `memories/${scopeDir}.md`;
      const lines = [
        `# Memórias — ${scope}`,
        "",
        ...list.map((m) => {
          let trust = "unknown";
          try {
            const p = JSON.parse(m.provenance) as { trust?: string };
            if (typeof p.trust === "string") trust = p.trust;
          } catch {
            // keep unknown
          }
          return `- ${m.pinned ? "[fixada] " : ""}${m.text} (\`${m.id}\`, trust: ${trust})`;
        }),
        "",
      ];
      plannedWrites.push({ rel: relOut, content: lines.join("\n") });
      memoriesExported += list.length;
      memoryFiles.push({ scope, count: list.length, file: relOut });
    }
  }

  const manifest = {
    studioVersion: STUDIO_VERSION,
    exportedAt,
    scopes: uniqueScopes,
    documents: exportedDocs,
    dossiers: exportedDossiers,
    memories: memoryFiles,
  };
  plannedWrites.push({ rel: "manifest.json", content: `${JSON.stringify(manifest, null, 2)}\n` });
  assertNoPlannedPathCollisions(plannedWrites);

  if (!preStat) {
    mkdirSync(options.outDir, { recursive: true, mode: 0o700 });
  }
  const outStat = lstatSync(options.outDir);
  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new RangeError("export output path must be a real directory");
  }
  const rootReal = realpathSync(options.outDir);
  assertExportTargetsWritable(rootReal, plannedWrites);
  const tmpReal = realpathSync(tmpdir());
  if (rootReal !== "/" && rootReal !== tmpReal) {
    chmodSync(rootReal, 0o700);
  }

  const scopeAudits: { scope: string; total: number; summary: string; auditId: string }[] = [];
  if (uniqueScopes.length > 0) {
    const docCounts = new Map<string, number>();
    for (const d of exportedDocs) {
      docCounts.set(d.scope, (docCounts.get(d.scope) ?? 0) + 1);
    }
    const dossierCounts = new Map<string, number>();
    for (const d of exportedDossiers) {
      dossierCounts.set(d.scope, (dossierCounts.get(d.scope) ?? 0) + 1);
    }
    const memCounts = new Map<string, number>();
    for (const m of memoryFiles) {
      memCounts.set(m.scope, (memCounts.get(m.scope) ?? 0) + m.count);
    }
    for (const scope of uniqueScopes) {
      const docCount = docCounts.get(scope) ?? 0;
      const dossierCount = dossierCounts.get(scope) ?? 0;
      const memCount = memCounts.get(scope) ?? 0;
      const total = docCount + dossierCount + memCount;
      const summary = `docs=${docCount} dossiers=${dossierCount} memories=${memCount}`;
      const auditId = hub.recordAudit({
        actor: principal.id,
        action: "export",
        scope,
        resultCount: total,
        egress: false,
        detail: `status=in_progress ${summary}`,
      });
      scopeAudits.push({ scope, total, summary, auditId });
    }
  } else {
    const summary = "docs=0 dossiers=0 memories=0";
    const auditId = hub.recordAudit({
      actor: principal.id,
      action: "export",
      scope: "global",
      resultCount: 0,
      egress: false,
      detail: `status=in_progress ${summary}`,
    });
    scopeAudits.push({ scope: "global", total: 0, summary, auditId });
  }

  const updateAuditDetail = hub.db.prepare("UPDATE audit_read SET detail = ? WHERE id = ?");
  let filesWritten = 0;
  try {
    for (const write of plannedWrites) {
      safeWriteUnderOut(rootReal, write.rel, write.content);
      filesWritten += 1;
    }
  } catch (err) {
    for (const entry of scopeAudits) {
      updateAuditDetail.run(
        `status=partial_error written=${filesWritten}/${plannedWrites.length} ${entry.summary}`,
        entry.auditId,
      );
    }
    throw err;
  }
  const manifestPath = assertNoSymlinkSegments(rootReal, "manifest.json");
  for (const entry of scopeAudits) {
    updateAuditDetail.run(entry.summary, entry.auditId);
  }

  return {
    outDir: rootReal,
    exportedAt,
    scopes: uniqueScopes,
    documentsExported: exportedDocs.length,
    dossiersExported: exportedDossiers.length,
    memoriesExported,
    manifestPath,
  };
}

function walkImportFiles(
  rootReal: string,
  currentDir: string,
  skipped: { path: string; status: "skipped"; reason: string }[],
  files: string[],
): void {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) {
      skipped.push({
        path: relative(rootReal, join(currentDir, entry.name)).split(sep).join("/"),
        status: "skipped",
        reason: "ignored_dir_or_dotfile",
      });
      continue;
    }
    const full = join(currentDir, entry.name);
    const st = lstatSync(full);
    const rel = relative(rootReal, full).split(sep).join("/");
    if (st.isSymbolicLink()) {
      skipped.push({ path: rel, status: "skipped", reason: "symlink_refused" });
      continue;
    }
    if (st.isDirectory()) {
      walkImportFiles(rootReal, full, skipped, files);
      continue;
    }
    if (!st.isFile()) {
      skipped.push({ path: rel, status: "skipped", reason: "not_regular_file" });
      continue;
    }
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith(".md") && !lower.endsWith(".txt")) {
      skipped.push({ path: rel, status: "skipped", reason: "unsupported_extension" });
      continue;
    }
    if (st.size === 0 || st.size > MAX_IMPORT_FILE_BYTES) {
      skipped.push({ path: rel, status: "skipped", reason: "empty_or_too_large" });
      continue;
    }
    files.push(full);
  }
}

/**
 * Idempotently imports a local folder of `.md` and `.txt` files into a scope as
 * living documents (`doc:<relativePath>`). Unchanged files (by post-redaction SHA-256)
 * are skipped without creating spurious revisions. Symlinks and dot-dirs are skipped.
 */
export async function importDirectoryToStudio(
  hub: StudioHub,
  runner: IngestJobRunner,
  principal: StudioPrincipal,
  options: {
    readonly dir: string;
    readonly scope: string;
    readonly whySaved: string;
    readonly prefix?: string | undefined;
    readonly dryRun?: boolean | undefined;
  },
): Promise<DirectoryImportResult> {
  if (!principal.writable.includes(options.scope)) {
    throw new ScopeDeniedError("write");
  }
  const whySaved = assertValidWhySaved(options.whySaved);
  const rootStat = lstatSync(options.dir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RangeError("import source must be a real directory");
  }
  const rootReal = realpathSync(options.dir);
  const normPrefix =
    options.prefix && options.prefix.trim() !== ""
      ? normalizeDocPath(options.prefix.replace(/\/+$/, ""))
      : undefined;

  const skipped: { path: string; status: "skipped"; reason: string }[] = [];
  const candidates: string[] = [];
  walkImportFiles(rootReal, rootReal, skipped, candidates);

  const results: {
    path: string;
    status: "imported" | "updated" | "unchanged" | "skipped";
    reason?: string | undefined;
    revision?: number | undefined;
  }[] = [...skipped];

  let imported = 0;
  let updated = 0;
  let unchanged = 0;

  // Checked before any write: the second file would replace the first as a new revision.
  const sources = new Map<string, string>();
  for (const full of candidates) {
    const rel = relative(rootReal, full).split(sep).join("/");
    let docPath: string;
    try {
      docPath = normalizeDocPath(normPrefix ? `${normPrefix}/${rel}` : rel);
    } catch (err) {
      results.push({
        path: rel,
        status: "skipped",
        reason: err instanceof Error ? err.message : "invalid_path",
      });
      continue;
    }
    const other = sources.get(docPath);
    if (other !== undefined) {
      throw new RangeError(
        `"${relative(rootReal, other)}" and "${rel}" both import as "${docPath}"`,
      );
    }
    sources.set(docPath, full);
  }

  const readHead = (canonicalKey: string) =>
    cachedStmt(
      hub.db,
      `SELECT i.revision, i.text_hash
       FROM artifact a
       JOIN item i ON i.id = a.current_item_id
       WHERE a.scope = ? AND a.canonical_key = ? AND a.deleted_at IS NULL
         AND i.deleted_at IS NULL AND i.branch_status = 'canonical'`,
    ).get(options.scope, canonicalKey) as { revision: number; text_hash: string } | undefined;

  for (const [docPath, full] of sources) {
    const rawBuf = readFileSync(full);
    if (rawBuf.includes(0)) {
      results.push({ path: docPath, status: "skipped", reason: "binary_content" });
      continue;
    }
    const text = rawBuf.toString("utf8").trim();
    if (text === "") {
      results.push({ path: docPath, status: "skipped", reason: "empty_text" });
      continue;
    }

    const redactedHash = sha256Hex(scanAndRedactSecrets(text).redactedText);
    const canonicalKey = docCanonicalKey(docPath);
    const liveRow = readHead(canonicalKey);

    if (liveRow && liveRow.text_hash === redactedHash) {
      unchanged += 1;
      results.push({ path: docPath, status: "unchanged", revision: liveRow.revision });
      continue;
    }

    if (options.dryRun) {
      const revision = hub.nextRevision(`${options.scope}::${canonicalKey}::project_doc`);
      if (liveRow) {
        updated += 1;
        results.push({ path: docPath, status: "updated", revision });
      } else {
        imported += 1;
        results.push({ path: docPath, status: "imported", revision });
      }
      continue;
    }

    const expectedRev = liveRow?.revision ?? 0;
    const publishedAt = extractDocumentDateMs(text, docPath);
    const opId = `import_${randomUUID()}`;
    const submitted = await runner.submitAndWait(principal, {
      scope: options.scope,
      opId,
      modality: "local_doc",
      docPath,
      expectedRevision: expectedRev,
      title: docPath,
      text,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
      whySaved,
    });
    if (submitted.job.state !== "completed") {
      throw new Error(
        `import failed for ${docPath}: job ended in state ${submitted.job.state}${submitted.job.errorDetail ? ` (${submitted.job.errorDetail})` : ""}`,
      );
    }
    const nextRow = readHead(canonicalKey);
    if (!nextRow || nextRow.text_hash !== redactedHash || nextRow.revision <= expectedRev) {
      throw new Error(
        `import verification failed for ${docPath}: head did not advance as expected`,
      );
    }
    if (liveRow) {
      updated += 1;
      results.push({ path: docPath, status: "updated", revision: nextRow.revision });
    } else {
      imported += 1;
      results.push({ path: docPath, status: "imported", revision: nextRow.revision });
    }
  }

  return {
    scope: options.scope,
    dryRun: Boolean(options.dryRun),
    imported,
    updated,
    unchanged,
    skipped: results.filter((r) => r.status === "skipped").length,
    files: results,
  };
}
