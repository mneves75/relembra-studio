import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve as resolvePath, sep } from "node:path";
import { ScopeDeniedError } from "relembra";
import type { StudioHub } from "../db/hub.js";
import type { JobStep } from "../db/jobs.js";
import { docCanonicalKey, normalizeDocPath } from "../docs/path.js";
import { canonicalizeRef, redactUrlSecrets } from "../security/canonicalize.js";
import {
  ExternalFetchBlockedError,
  LicenseFirewallError,
  requireWritable,
} from "../security/policy.js";
import { sanitizeDiagnosticMessage } from "../security/secrets.js";
import { sha256Hex } from "../text.js";
import type { Artifact, IngestJob, JobState, Modality, StudioPrincipal } from "../types.js";
import { lookAgain } from "./freshness.js";
import { extractGitHubRepo } from "./github.js";
import { buildLocalNotePayload } from "./note.js";
import { extractPdfArtifact, isValidPdfHeader, MAX_PDF_BYTES } from "./pdf.js";
import type {
  ConnectorExtractResult,
  ConnectorRuntimeOptions,
  IngestRequest,
  JobEventNotification,
} from "./types.js";
import { extractVideoArtifact } from "./video.js";
import { extractWebArticle } from "./web.js";

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MIB = 1024 * 1024;

export class IngestRateLimitError extends Error {
  override readonly name = "IngestRateLimitError";
}

const isWithin = (file: string, dir: string) =>
  file === dir || file.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/** The real path of a file to import. It must be in an allowed folder, also behind a link. */
function allowedImportPath(filePath: string, allowedDirs: readonly string[] = []): string {
  let file: string;
  try {
    file = realpathSync(filePath);
  } catch (err) {
    // Whether a file exists anywhere else is not the caller's to know.
    if (allowedDirs.some((dir) => isWithin(resolvePath(filePath), resolvePath(dir)))) throw err;
    throw new ScopeDeniedError("read");
  }
  const isAllowed = allowedDirs.some((dir) => {
    try {
      return isWithin(file, realpathSync(dir));
    } catch {
      return false; // a folder that does not exist
    }
  });
  if (!isAllowed) throw new ScopeDeniedError("read");
  return file;
}

function inferModality(req: IngestRequest): Modality {
  if (req.url && !/^(?:file:\/\/|\/)/.test(req.url)) {
    try {
      // A repository passes its licence checks whatever the caller calls it.
      const { modality } = canonicalizeRef(req.url);
      if (modality === "github_repo" || !req.modality) return modality;
    } catch (err) {
      if (!req.modality) throw err;
    }
  }
  if (req.modality) return req.modality;
  if (req.docPath !== undefined) return "local_doc";
  if (req.text && !req.url && !req.filePath) return "agent_note";
  if (req.filePath) {
    return req.filePath.toLowerCase().endsWith(".pdf") ? "pdf_paper" : "local_doc";
  }
  return req.rawBytesBase64 ? "pdf_paper" : "agent_note";
}

function decodeUpload(base64: string, modality: Modality): Buffer {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_UPLOAD_BYTES) {
    throw new RangeError("uploaded payload must be non-empty and within 4 MiB limit");
  }
  if (modality === "pdf_paper" && !isValidPdfHeader(bytes)) {
    throw new RangeError("invalid PDF payload: missing %PDF- header");
  }
  if (modality === "local_doc" && bytes.includes(0)) {
    throw new RangeError("invalid local_doc upload: binary content rejected");
  }
  return bytes;
}

/** What a request asks for, once its parts are known to fit together. */
function readRequest(req: IngestRequest, runtime: ConnectorRuntimeOptions) {
  const docPath = req.docPath === undefined ? undefined : normalizeDocPath(req.docPath);
  const url = req.url?.trim() ? req.url : undefined;
  if (docPath !== undefined && url) throw new RangeError("docPath cannot be combined with url");
  const { expectedRevision } = req;
  if (
    expectedRevision !== undefined &&
    !(Number.isInteger(expectedRevision) && expectedRevision >= 0)
  ) {
    throw new RangeError("expectedRevision must be a non-negative integer");
  }
  const filePath = req.filePath?.trim()
    ? allowedImportPath(req.filePath.trim(), runtime.allowedImportDirs)
    : undefined;
  const modality = inferModality(req);
  const isText = modality === "agent_note" || modality === "local_doc";
  const hasContent = (req.text ?? req.rawBytesBase64 ?? req.filePath) !== undefined;
  // Such a job would store the text and never fetch the page it names.
  if (url && isText && (modality === "agent_note" || hasContent)) {
    throw new RangeError(`url cannot be combined with the content of a ${modality}`);
  }
  const upload =
    req.rawBytesBase64 === undefined ? undefined : decodeUpload(req.rawBytesBase64, modality);
  return { modality, docPath, url, filePath, upload, isOwnText: isText && !url };
}

type Submission = ReturnType<typeof readRequest>;

/** Tells a retry from another request that reuses its id. Released jobs were saved with it. */
function hashOf(req: IngestRequest, { modality, docPath }: Submission): string {
  // These 13 fields in this order since 0.7.1. What came later counts only where it is used.
  const fields: unknown[] = [
    req.scope,
    modality,
    req.url,
    req.filePath,
    req.rawBytesBase64,
    req.title,
    req.text,
    req.authorOrChannel,
    req.whySaved,
    req.taskContext,
    req.tags,
    req.expectedEtag,
    req.expectedLastModified,
  ];
  if (docPath !== undefined || req.expectedRevision !== undefined) {
    fields.push(docPath, req.expectedRevision);
  }
  return sha256Hex(JSON.stringify(fields));
}

function readTextFile(filePath: string): string {
  const bytes = readFileSync(filePath);
  if (bytes.includes(0)) {
    throw new RangeError("invalid local_doc upload: binary content rejected");
  }
  return bytes.toString("utf8");
}

/** Reads the source with the connector for its kind. */
async function extract(
  req: IngestRequest,
  { modality, docPath, url, filePath, upload, isOwnText }: Submission,
  runtime: ConnectorRuntimeOptions,
): Promise<ConnectorExtractResult> {
  if (filePath) {
    const { size } = statSync(filePath);
    const limit = modality === "pdf_paper" ? MAX_PDF_BYTES : MAX_UPLOAD_BYTES;
    if (size === 0 || size > limit) {
      throw new RangeError(`imported file must be non-empty and within ${limit / MIB} MiB limit`);
    }
  }
  if (isOwnText) {
    return buildLocalNotePayload({
      modality: modality === "local_doc" ? "local_doc" : "agent_note",
      title: req.title ?? docPath ?? `Note ${req.opId}`,
      text: req.text ?? upload?.toString("utf8") ?? (filePath ? readTextFile(filePath) : ""),
      authorOrChannel: req.authorOrChannel,
      canonicalKey: docPath && docCanonicalKey(docPath),
    });
  }
  const options = { titleOverride: req.title, runtime };
  if (modality === "pdf_paper") {
    return extractPdfArtifact({
      ...options,
      filePath,
      rawBytes: upload,
      text: req.text,
      sourceUrl: url,
    });
  }
  if (modality === "video") {
    return extractVideoArtifact({ ...options, rawUrl: url, localVttPath: filePath });
  }
  if (!url) throw new Error(`${modality} ingestion requires url`);
  if (modality === "github_repo") return extractGitHubRepo({ ...options, rawUrl: url });
  return extractWebArticle({
    ...options,
    rawUrl: url,
    modality: modality === "link" ? "link" : "web_article",
    ifNoneMatch: req.expectedEtag,
    ifModifiedSince: req.expectedLastModified,
  });
}

function errorCodeOf(err: unknown): string {
  if (err instanceof LicenseFirewallError) return "license_firewall";
  if (err instanceof ExternalFetchBlockedError) return "external_fetch_blocked";
  return err instanceof Error ? err.name : "ingest_error";
}

export interface IngestOutcome {
  readonly job: IngestJob;
  readonly artifact?: Artifact | undefined;
}

/** Turns requests into captures. Each is a job that the caller can wait for, follow or cancel. */
export class IngestJobRunner {
  private readonly hub: StudioHub;
  private readonly defaultRuntime: ConnectorRuntimeOptions;
  private readonly onEvent: ((event: JobEventNotification) => void) | undefined;
  private readonly maxConcurrentJobs: number;
  private readonly maxConcurrentJobsPerPrincipal: number;
  private readonly refreshPrincipal: (principal: StudioPrincipal) => StudioPrincipal | undefined;
  /** Whoever is using a slot, by slot. */
  private readonly slots = new Map<symbol, string>();
  private readonly running = new Set<Promise<unknown>>();

  constructor(options: {
    readonly hub: StudioHub;
    readonly defaultRuntime?: ConnectorRuntimeOptions | undefined;
    readonly onEvent?: ((event: JobEventNotification) => void) | undefined;
    readonly maxConcurrentJobs?: number | undefined;
    readonly maxConcurrentJobsPerPrincipal?: number | undefined;
    /**
     * Returns the submitter as it stands now, or `undefined` once it may no longer act. Called
     * right before a job commits, because access can be revoked while extraction runs.
     */
    readonly refreshPrincipal?:
      | ((principal: StudioPrincipal) => StudioPrincipal | undefined)
      | undefined;
  }) {
    this.hub = options.hub;
    this.defaultRuntime = options.defaultRuntime ?? {};
    this.onEvent = options.onEvent;
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? 4;
    this.maxConcurrentJobsPerPrincipal = options.maxConcurrentJobsPerPrincipal ?? 2;
    this.refreshPrincipal = options.refreshPrincipal ?? ((principal) => principal);
  }

  /** Waits for every accepted capture. Closing the database earlier would leave them unfinished. */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  async submitAndWait(
    principal: StudioPrincipal,
    req: IngestRequest,
    runtime?: ConnectorRuntimeOptions,
  ): Promise<IngestOutcome> {
    return this.accept(principal, req, runtime).run();
  }

  /** `done` never fails: it tells how the job ended. */
  submitAsync(
    principal: StudioPrincipal,
    req: IngestRequest,
    runtime?: ConnectorRuntimeOptions,
  ): { readonly job: IngestJob; readonly done: Promise<IngestOutcome> } {
    const { job, run } = this.accept(principal, req, runtime);
    const done = new Promise<IngestOutcome>((settle) => {
      setImmediate(() => run().then(settle, () => settle(this.outcomeOf(principal, job))));
    }).finally(() => this.running.delete(done));
    this.running.add(done);
    return { job, done };
  }

  /** Stops a job that has not ended. One that has stays as it is. */
  cancelJob(principal: StudioPrincipal, taskId: string): IngestJob {
    const job = this.hub.getJob(principal, taskId);
    if (!job) throw new Error(`job ${taskId} not found`);
    this.move(job, "cancelled", { stage: "cancelled_by_principal", errorCode: "cancelled" });
    return this.outcomeOf(principal, job).job;
  }

  /** Looks at a source again and notes whether it still says what was saved. */
  async refreshArtifact(
    principal: StudioPrincipal,
    artifactId: string,
    runtime?: ConnectorRuntimeOptions,
  ): Promise<{
    readonly artifactId: string;
    readonly freshnessStatus: string;
    readonly changed: boolean;
    readonly newCommitSha?: string | undefined;
  }> {
    const { artifact, head } = this.hub.readCurrent(principal, { artifactId });
    const { id, scope, canonicalUrl } = artifact;
    requireWritable(principal, scope);
    if (canonicalUrl === null) {
      return { artifactId: id, freshnessStatus: artifact.freshnessStatus, changed: false };
    }
    this.hub.requireFetchAllowed(principal, scope);
    const release = this.takeSlot(principal);
    try {
      const { status, newCommitSha } = await lookAgain(
        { artifact, text: head?.text ?? "" },
        canonicalUrl,
        { ...this.defaultRuntime, ...runtime },
      );
      this.hub.recordCheck(principal, id, status);
      this.onEvent?.({ kind: "refresh_done", scope, id, principalId: principal.id });
      return { artifactId: id, freshnessStatus: status, changed: status === "stale", newCommitSha };
    } finally {
      release();
    }
  }

  private takeSlot(principal: StudioPrincipal): () => void {
    if (this.slots.size >= this.maxConcurrentJobs) {
      throw new IngestRateLimitError(
        `global concurrent ingest limit reached (${this.maxConcurrentJobs})`,
      );
    }
    const own = [...this.slots.values()].filter((id) => id === principal.id).length;
    if (own >= this.maxConcurrentJobsPerPrincipal) {
      throw new IngestRateLimitError(
        `principal concurrent ingest limit reached (${this.maxConcurrentJobsPerPrincipal})`,
      );
    }
    const slot = Symbol(principal.id);
    this.slots.set(slot, principal.id);
    return () => this.slots.delete(slot);
  }

  private announce({ scope, taskId, principalId }: IngestJob): void {
    this.onEvent?.({ kind: "job_upsert", scope, id: taskId, principalId });
  }

  private move(job: IngestJob, to: JobState, step: JobStep): boolean {
    const hasMoved = this.hub.moveJob(job.taskId, to, step);
    if (hasMoved) this.announce(job);
    return hasMoved;
  }

  private outcomeOf(principal: StudioPrincipal, job: IngestJob): IngestOutcome {
    const latest = this.hub.getJob(principal, job.taskId) ?? job;
    return { job: latest, artifact: this.hub.artifactForJob(principal, latest) };
  }

  /** Creates the job for a request, or finds the one an earlier attempt created. */
  private accept(
    principal: StudioPrincipal,
    req: IngestRequest,
    override: ConnectorRuntimeOptions | undefined,
  ): { readonly job: IngestJob; readonly run: () => Promise<IngestOutcome> } {
    requireWritable(principal, req.scope);
    const runtime = { ...this.defaultRuntime, ...override };
    const submission = readRequest(req, runtime);
    const requestHash = hashOf(req, submission);
    const known = this.hub.jobOfRetry(principal, req.opId, requestHash);
    if (known) return { job: known, run: async () => this.outcomeOf(principal, known) };

    const { modality, url } = submission;
    if (url) this.hub.requireFetchAllowed(principal, req.scope);
    const release = this.takeSlot(principal);
    try {
      const { scope, opId } = req;
      const submittedUrl = url ? redactUrlSecrets(url) : null;
      const job = this.hub.createJob(principal, {
        scope,
        opId,
        requestHash,
        submittedUrl,
        modality,
      });
      this.announce(job);
      return {
        job,
        run: () => this.execute(principal, job, req, submission, runtime).finally(release),
      };
    } catch (err) {
      release();
      throw err;
    }
  }

  private async execute(
    principal: StudioPrincipal,
    job: IngestJob,
    req: IngestRequest,
    submission: Submission,
    runtime: ConnectorRuntimeOptions,
  ): Promise<IngestOutcome> {
    try {
      if (this.move(job, "working", { stage: "extracting" })) {
        const found = await extract(req, submission, runtime);
        if (found.kind === "ok") {
          this.store(principal, job, req, submission, found);
        } else if (found.kind === "input_required") {
          const { reason, detail } = found;
          this.move(job, found.kind, { stage: reason, errorCode: reason, errorDetail: detail });
        } else {
          this.move(job, "completed", {
            stage: "not_modified_304",
            extractorUsed: "local_refresh",
            result: { status: 304, notModified: true },
          });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errorDetail = sanitizeDiagnosticMessage(message, 300);
      this.move(job, "failed", { stage: "error", errorCode: errorCodeOf(err), errorDetail });
      // Whoever cancelled it does not need to hear what went wrong afterwards.
      if (this.outcomeOf(principal, job).job.state !== "cancelled") throw err;
    }
    return this.outcomeOf(principal, job);
  }

  /** Saves what was read and completes the job in one transaction. */
  private store(
    principal: StudioPrincipal,
    job: IngestJob,
    req: IngestRequest,
    { url }: Submission,
    { data, extractorUsed }: Extract<ConnectorExtractResult, { readonly kind: "ok" }>,
  ): void {
    // Access and policy can have changed while the source was read.
    const current = this.refreshPrincipal(principal);
    if (!current) throw new ScopeDeniedError("write");
    if (url) this.hub.requireFetchAllowed(current, req.scope);
    const { scope, opId, whySaved, taskContext, tags, expectedRevision } = req;
    const rawSubmittedRef = req.url ?? req.filePath ?? `note:${opId}`;
    const { artifact } = this.hub.ingestExtractedArtifact(
      current,
      { ...data, opId, scope, whySaved, rawSubmittedRef, taskContext, tags, expectedRevision },
      ({ artifact: { id: artifactId, canonicalKey }, spanCount, secretsBlocked }) => {
        const isCurrent = this.hub.moveJob(job.taskId, "completed", {
          stage: "indexed",
          artifactId,
          extractorUsed,
          result: { artifactId, canonicalKey, spanCount, secretsBlocked },
        });
        if (!isCurrent) throw new Error("the job was cancelled");
      },
    );
    this.onEvent?.({ kind: "artifact_upsert", scope, id: artifact.id, principalId: principal.id });
    this.announce(job);
  }
}
