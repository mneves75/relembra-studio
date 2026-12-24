import { chmodSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioHub } from "../db/hub.js";
import { readableScopes } from "../security/policy.js";
import { sha256Hex } from "../text.js";
import type { MarkdownExportResult, StudioPrincipal } from "../types.js";
import { STUDIO_VERSION } from "../version.js";

interface PlannedFile {
  readonly path: string;
  readonly content: string;
}

/** Equal for names that some disks take for one: other capitals, or accents written differently. */
const nameOnDisk = (path: string) =>
  path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");

function fileName(raw: string, needsHash: boolean): string {
  const name = raw.normalize("NFC");
  if (!needsHash && /^[\w.-]+$/.test(name) && !/^\.\.?$|--/.test(name)) return name;
  const readable = name.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${readable || "item"}--${sha256Hex(raw).slice(0, 8)}`;
}

/** A name for each value. Those that would share one on some disk get a hash. */
function fileNames(values: readonly string[]): (raw: string) => string {
  const groups = Map.groupBy(new Set(values), (raw) => nameOnDisk(fileName(raw, false)));
  const names = new Map<string, string>();
  for (const group of groups.values()) {
    for (const raw of group) names.set(raw, fileName(raw, group.length > 1));
  }
  return (raw) => names.get(raw) ?? fileName(raw, true);
}

/** Refuses files that would replace each other, or stand where another needs a folder. */
function assertNoCollisions(files: readonly PlannedFile[]): void {
  const taken = new Map<string, string>();
  for (const { path } of files) {
    const name = nameOnDisk(path);
    const other = taken.get(name);
    if (other) throw new RangeError(`"${other}" and "${path}" can be the same file on some disks`);
    taken.set(name, path);
  }
  for (const { path } of files) {
    const parts = nameOnDisk(path).split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const file = taken.get(parts.slice(0, depth).join("/"));
      if (file) throw new RangeError(`"${file}" is a file, and "${path}" needs a folder there`);
    }
  }
}

/** Refuses a link, a folder where the file goes, or a file where a folder goes. */
function assertWritesInside(root: string, path: string): void {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const part = parts.slice(0, depth).join("/");
    const stat = lstatSync(join(root, part), { throwIfNoEntry: false });
    if (stat && !(depth < parts.length ? stat.isDirectory() : stat.isFile())) {
      throw new RangeError(`refusing to export "${path}": "${part}" is a link or not what it needs`);
    }
  }
}

function writePrivately(root: string, { path, content }: PlannedFile): void {
  assertWritesInside(root, path); // again, for whatever changed since the whole plan was checked
  const parts = path.split("/");
  for (let depth = 1; depth < parts.length; depth++) {
    const folder = join(root, ...parts.slice(0, depth));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
  }
  writeFileSync(join(root, path), content, { mode: 0o600 });
  chmodSync(join(root, path), 0o600);
}

export function assertExportFolder(outDir: string): void {
  const stat = lstatSync(outDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new RangeError("export output path must be a real directory");
  }
}

/**
 * Writes the documents, dossiers and live memories of these scopes as Markdown files with a
 * manifest, readable only by this user. Only the command line offers this.
 */
export function exportWorkspaceMarkdown(
  hub: StudioHub,
  principal: StudioPrincipal,
  options: { readonly outDir: string; readonly scopes?: readonly string[] | undefined },
): MarkdownExportResult {
  const { outDir } = options;
  assertExportFolder(outDir);
  const scopes = readableScopes(principal, options.scopes);
  const folderOf = fileNames(scopes);
  const files: PlannedFile[] = [];
  const plan = (path: string, content: string) => {
    files.push({ path, content });
    return path;
  };

  const documents = [];
  for (let offset = 0, hasMore = true; hasMore; ) {
    const page = hub.listLivingDocumentsPage(principal, { scopes, limit: 500, offset });
    for (const { path, scope, artifactId, freshnessStatus } of page.documents) {
      const { head } = hub.readCurrent(principal, { artifactId });
      if (!head) continue; // so far it has drafts only
      const { revision, text, textHash } = head;
      const file = plan(`docs/${folderOf(scope)}/${path}`, text);
      documents.push({ path, scope, artifactId, revision, textHash, freshnessStatus, file });
    }
    offset = page.nextOffset;
    hasMore = page.hasMore;
  }

  const dossiers = [];
  const memories = [];
  for (const scope of scopes) {
    const saved = hub.listDossiers(principal, [scope]);
    const nameOf = fileNames(saved.map(({ slug }) => slug));
    for (const { id, slug, status, title, bodyMarkdown } of saved) {
      const file = plan(
        `dossiers/${folderOf(scope)}/${nameOf(slug)}.md`,
        `# ${title}\n\n<!-- scope: ${scope} | slug: ${slug} | status: ${status} -->\n\n${bodyMarkdown}\n`,
      );
      dossiers.push({ id, scope, slug, status, file });
    }

    const lines = hub
      .listMemories(principal, [scope])
      .map(
        ({ id, text, pinned, trust }) =>
          `- ${pinned ? "[fixada] " : ""}${text} (\`${id}\`, trust: ${trust})`,
      );
    if (lines.length === 0) continue;
    const page = [`# Memórias — ${scope}`, "", ...lines, ""].join("\n");
    memories.push({
      scope,
      count: lines.length,
      file: plan(`memories/${folderOf(scope)}.md`, page),
    });
  }

  const exportedAt = new Date().toISOString();
  const manifest = { studioVersion: STUDIO_VERSION, exportedAt, scopes };
  const contents = JSON.stringify({ ...manifest, documents, dossiers, memories }, null, 2);
  const manifestFile = plan("manifest.json", `${contents}\n`);

  assertNoCollisions(files);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const root = realpathSync(outDir);
  for (const { path } of files) assertWritesInside(root, path);
  if (root !== "/" && root !== realpathSync(tmpdir())) chmodSync(root, 0o700);

  // Recorded before the first file, so that an export that fails halfway leaves a trace.
  const audits = (scopes.length > 0 ? scopes : ["global"]).map((scope) => {
    const ofScope = (row: { readonly scope: string }) => row.scope === scope;
    const docCount = documents.filter(ofScope).length;
    const dossierCount = dossiers.filter(ofScope).length;
    const memoryCount = memories.find(ofScope)?.count ?? 0;
    const counts = `docs=${docCount} dossiers=${dossierCount} memories=${memoryCount}`;
    const id = hub.recordAudit({
      actor: principal.id,
      action: "export",
      scope,
      resultCount: docCount + dossierCount + memoryCount,
      detail: `status=in_progress ${counts}`,
    });
    return { id, counts };
  });
  let written = 0;
  try {
    for (const file of files) {
      writePrivately(root, file);
      written += 1;
    }
  } catch (err) {
    const status = `status=partial_error written=${written}/${files.length}`;
    for (const { id, counts } of audits) hub.updateAudit(id, `${status} ${counts}`);
    throw err;
  }
  for (const { id, counts } of audits) hub.updateAudit(id, counts);

  return {
    outDir: root,
    exportedAt,
    scopes,
    documentsExported: documents.length,
    dossiersExported: dossiers.length,
    memoriesExported: memories.reduce((sum, { count }) => sum + count, 0),
    manifestPath: join(root, manifestFile),
  };
}
