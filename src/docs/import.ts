import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { MemoryNotFoundError } from "relembra";
import type { IngestJobRunner } from "../connectors/runner.js";
import type { StudioHub } from "../db/hub.js";
import { assertValidWhySaved } from "../db/store.js";
import { requireWritable } from "../security/policy.js";
import { scanAndRedactSecrets } from "../security/secrets.js";
import { sha256Hex } from "../text.js";
import type { DirectoryImportResult, StudioPrincipal } from "../types.js";
import { normalizeDocPath } from "./path.js";

const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Every file of a folder, with the reason why one is left out. */
function* findFiles(
  root: string,
  folder = "",
): Generator<{ readonly path: string; readonly reason?: string }> {
  const entries = readdirSync(join(root, folder), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    const { size } = lstatSync(join(root, path));
    if (entry.name.startsWith(".") || entry.name === "node_modules") {
      yield { path, reason: "ignored_dir_or_dotfile" };
    } else if (entry.isSymbolicLink()) {
      yield { path, reason: "symlink_refused" };
    } else if (entry.isDirectory()) {
      yield* findFiles(root, path);
    } else if (!entry.isFile()) {
      yield { path, reason: "not_regular_file" };
    } else if (!/\.(?:md|txt)$/i.test(path)) {
      yield { path, reason: "unsupported_extension" };
    } else if (size === 0 || size > MAX_FILE_BYTES) {
      yield { path, reason: "empty_or_too_large" };
    } else {
      yield { path };
    }
  }
}

export function assertImportFolder(dir: string): void {
  if (!lstatSync(dir).isDirectory()) {
    throw new RangeError("import source must be a real directory");
  }
}

/** The folder that documents are imported into, as a prefix of their paths. */
export function importPrefix(raw: string | undefined): string {
  return raw?.trim() ? `${normalizeDocPath(raw.replace(/\/+$/, ""))}/` : "";
}

/**
 * Saves the `.md` and `.txt` files of a folder as documents with the same paths. A file whose text
 * the library already has stays as it is, so the same folder can be imported again and again.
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
  const { scope, dryRun = false } = options;
  requireWritable(principal, scope);
  const whySaved = assertValidWhySaved(options.whySaved);
  assertImportFolder(options.dir);
  const root = realpathSync(options.dir);
  const prefix = importPrefix(options.prefix);

  type Outcome = DirectoryImportResult["files"][number];
  const files: Outcome[] = [];
  const skip = (path: string, reason: string) => files.push({ path, status: "skipped", reason });

  // Checked before any write: the second file would replace the first as a new revision.
  const sources = new Map<string, string>();
  for (const { path: file, reason } of findFiles(root)) {
    if (reason) {
      skip(file, reason);
      continue;
    }
    let path: string;
    try {
      path = normalizeDocPath(prefix + file);
    } catch (err) {
      skip(file, (err as RangeError).message);
      continue;
    }
    const other = sources.get(path);
    if (other) throw new RangeError(`"${other}" and "${file}" both import as "${path}"`);
    sources.set(path, file);
  }

  const current = (docPath: string) => {
    try {
      return hub.readCurrent(principal, { scope, docPath });
    } catch (err) {
      if (err instanceof MemoryNotFoundError) return { head: undefined, nextRevision: 1 };
      throw err;
    }
  };
  for (const [path, file] of sources) {
    const bytes = readFileSync(join(root, file));
    const text = bytes.toString("utf8").trim();
    if (bytes.includes(0) || text === "") {
      skip(path, text === "" ? "empty_text" : "binary_content");
      continue;
    }
    const { head, nextRevision } = current(path);
    if (head?.textHash === sha256Hex(scanAndRedactSecrets(text).redactedText)) {
      files.push({ path, status: "unchanged", revision: head.revision });
      continue;
    }
    const status = head ? "updated" : "imported";
    if (dryRun) {
      files.push({ path, status, revision: nextRevision });
      continue;
    }
    const { job } = await runner.submitAndWait(principal, {
      scope,
      opId: `import_${randomUUID()}`,
      modality: "local_doc",
      docPath: path,
      expectedRevision: head?.revision ?? 0,
      title: path,
      text,
      whySaved,
    });
    if (job.state !== "completed") {
      throw new Error(`import failed for ${path}: ${job.state} (${job.errorDetail ?? job.stage})`);
    }
    files.push({ path, status, revision: current(path).head?.revision });
  }

  const count = (status: Outcome["status"]) => files.filter((f) => f.status === status).length;
  return {
    scope,
    dryRun,
    imported: count("imported"),
    updated: count("updated"),
    unchanged: count("unchanged"),
    skipped: count("skipped"),
    files,
  };
}
