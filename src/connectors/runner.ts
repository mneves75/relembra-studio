import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { OpConflictError, ScopeDeniedError } from "relembra";
import { sha256Hex } from "../db/chunker.js";
import { cachedStmt } from "../db/database.js";
import { type StudioHub, toIngestJob } from "../db/hub.js";
import { extractDocumentDateMs, parseStrictIsoDateToMs } from "../docs/date.js";
import { docCanonicalKey, normalizeDocPath } from "../docs/path.js";
import { canonicalizeRef, redactUrlSecrets } from "../security/canonicalize.js";
import {
  canPrincipalViewJob,
  LicenseFirewallError,
  strictestCleanRoomMode,
} from "../security/policy.js";
import { sanitizeDiagnosticMessage } from "../security/secrets.js";
import type { Artifact, IngestJob, JobState, Modality, StudioPrincipal } from "../types.js";
import { checkArtifactFreshness, extractGitHubRepo } from "./github.js";
import { buildLocalNotePayload } from "./note.js";
import { extractPdfArtifact, isValidPdfHeader } from "./pdf.js";
import type {
  ConnectorExtractResult,
  ConnectorRuntimeOptions,
  IngestRequest,
  JobEventNotification,
} from "./types.js";
import { extractVideoArtifact } from "./video.js";
import { extractWebArticle } from "./web.js";

const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_JOBS = 4;
const DEFAULT_MAX_CONCURRENT_JOBS_PER_PRINCIPAL = 2;

export class ExternalFetchBlockedError extends Error {
  override readonly name = "ExternalFetchBlockedError";
}

export class IngestRateLimitError extends Error {
  override readonly name = "IngestRateLimitError";
}

function sanitizeErrorDetail(raw: string): string {
  return sanitizeDiagnosticMessage(raw, 300);
}

function assertAllowedImportPath(
  filePath: string,
  allowedDirs: readonly string[] | undefined,
): string {
  if (!allowedDirs || allowedDirs.length === 0) {
    throw new ScopeDeniedError("read");
  }
  const realFile = realpathSync(filePath);
  for (const dir of allowedDirs) {
    try {
      const realDir = realpathSync(dir);
      if (
        realFile === realDir ||
        realFile.startsWith(realDir.endsWith(sep) ? realDir : `${realDir}${sep}`)
      ) {
        return realFile;
      }
    } catch {
      // skip nonexistent allowedDir
    }
  }
  throw new ScopeDeniedError("read");
}

function resolveOccurredAtMs(req: IngestRequest): number | undefined {
  let fromOccurred: number | undefined;
  if (req.occurredAt !== undefined) {
    fromOccurred = parseStrictIsoDateToMs(req.occurredAt);
  }
  let fromPublished: number | undefined;
  if (req.publishedAt !== undefined) {
    if (
      typeof req.publishedAt !== "number" ||
      !Number.isSafeInteger(req.publishedAt) ||
      !Number.isFinite(new Date(req.publishedAt).getTime())
    ) {
      throw new RangeError("publishedAt must be a valid epoch timestamp in ms");
    }
    fromPublished = req.publishedAt;
  }
  if (fromOccurred !== undefined && fromPublished !== undefined && fromOccurred !== fromPublished) {
    throw new RangeError("occurredAt and publishedAt disagree");
  }
  return fromOccurred ?? fromPublished;
}

function inferModality(req: IngestRequest): Modality {
  if (req.url && !req.url.startsWith("file://") && !req.url.startsWith("/")) {
    try {
      const canon = canonicalizeRef(req.url);
      if (canon.modality === "github_repo") {
        // Never allow explicit web_article/link/etc. overrides to bypass SPDX firewall on GitHub repos.
        return "github_repo";
      }
      if (!req.modality) return canon.modality;
    } catch {
      if (!req.modality) return canonicalizeRef(req.url).modality;
    }
  }
  if (req.modality) return req.modality;
  if (req.docPath !== undefined) return "local_doc";
  if (req.text && !req.url && !req.filePath) return "agent_note";
  if (req.filePath) {
    return req.filePath.toLowerCase().endsWith(".pdf") ? "pdf_paper" : "local_doc";
  }
  if (req.rawBytesBase64) return "pdf_paper";
  if (req.url && (req.url.startsWith("file://") || req.url.startsWith("/"))) return "github_repo";
  return "agent_note";
}

export class IngestJobRunner {
  private readonly hub: StudioHub;
  private readonly defaultRuntime: ConnectorRuntimeOptions;
  private readonly onEvent?: ((ev: JobEventNotification) => void) | undefined;
  private readonly maxConcurrentJobs: number;
  private readonly maxConcurrentJobsPerPrincipal: number;
  private readonly refreshPrincipal:
    | ((principal: StudioPrincipal) => StudioPrincipal | undefined)
    | undefined;
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly reservedSlots = new Map<string, string>();
  private activeJobsTotal = 0;
  private readonly activeJobsByPrincipal = new Map<string, number>();
  private readonly running = new Set<Promise<unknown>>();

  constructor(options: {
    readonly hub: StudioHub;
    readonly defaultRuntime?: ConnectorRuntimeOptions | undefined;
    readonly onEvent?: ((ev: JobEventNotification) => void) | undefined;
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
    this.refreshPrincipal = options.refreshPrincipal;
    this.hub = options.hub;
    this.defaultRuntime = options.defaultRuntime ?? {};
    this.onEvent = options.onEvent;
    this.maxConcurrentJobs = options.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
    this.maxConcurrentJobsPerPrincipal =
      options.maxConcurrentJobsPerPrincipal ?? DEFAULT_MAX_CONCURRENT_JOBS_PER_PRINCIPAL;
  }

  /** Waits for every accepted capture. Closing the database earlier would leave them unfinished. */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  private announceJob(scope: string, id: string, principalId: string): void {
    this.onEvent?.({ kind: "job_upsert", scope, id, principalId });
  }

  private reserveJobSlot(taskId: string, principalId: string): void {
    const byPrincipal = this.activeJobsByPrincipal.get(principalId) ?? 0;
    if (this.activeJobsTotal >= this.maxConcurrentJobs) {
      throw new IngestRateLimitError(
        `global concurrent ingest limit reached (${this.maxConcurrentJobs})`,
      );
    }
    if (byPrincipal >= this.maxConcurrentJobsPerPrincipal) {
      throw new IngestRateLimitError(
        `principal concurrent ingest limit reached (${this.maxConcurrentJobsPerPrincipal})`,
      );
    }
    this.activeJobsTotal += 1;
    this.activeJobsByPrincipal.set(principalId, byPrincipal + 1);
    this.reservedSlots.set(taskId, principalId);
  }

  private releaseJobSlot(taskId: string): void {
    const principalId = this.reservedSlots.get(taskId);
    if (!principalId) return;
    this.reservedSlots.delete(taskId);
    this.activeJobsTotal = Math.max(0, this.activeJobsTotal - 1);
    const next = Math.max(0, (this.activeJobsByPrincipal.get(principalId) ?? 0) - 1);
    if (next === 0) this.activeJobsByPrincipal.delete(principalId);
    else this.activeJobsByPrincipal.set(principalId, next);
  }

  getJob(principal: StudioPrincipal, taskId: string): IngestJob | undefined {
    const row = cachedStmt(this.hub.db, "SELECT * FROM ingest_job WHERE task_id = ?").get(taskId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    const scope = row["scope"] as string;
    const authorId = row["principal_id"] as string;
    if (!canPrincipalViewJob(principal, scope, authorId)) {
      return undefined;
    }
    return toIngestJob(row);
  }

  cancelJob(principal: StudioPrincipal, taskId: string): IngestJob {
    const existing = this.getJob(principal, taskId);
    if (!existing) throw new Error(`job ${taskId} not found`);
    if (existing.principalId !== principal.id && !principal.owned.includes(existing.scope)) {
      throw new ScopeDeniedError("write");
    }
    if (
      existing.state === "completed" ||
      existing.state === "failed" ||
      existing.state === "cancelled"
    ) {
      return existing;
    }
    this.activeControllers.get(taskId)?.abort();
    if (!this.activeControllers.has(taskId)) {
      this.releaseJobSlot(taskId);
    }
    const now = Date.now();
    const cancelled = cachedStmt(
      this.hub.db,
      `UPDATE ingest_job
       SET state = 'cancelled', stage = 'cancelled_by_principal', error_code = 'cancelled', updated_at = ?
       WHERE task_id = ? AND state IN ('queued', 'working', 'input_required')`,
    ).run(now, taskId);
    if (cancelled.changes === 1) {
      this.announceJob(existing.scope, taskId, existing.principalId);
    }
    return this.getJob(principal, taskId) as IngestJob;
  }

  async submitAndWait(
    principal: StudioPrincipal,
    req: IngestRequest,
    runtimeOverride?: ConnectorRuntimeOptions | undefined,
  ): Promise<{
    readonly job: IngestJob;
    readonly artifact?: Artifact | undefined;
  }> {
    const runtime = { ...this.defaultRuntime, ...runtimeOverride };
    const queued = this.enqueueJob(principal, req, runtime);
    if (queued.alreadyExisted) {
      const art = this.hub.artifactForJob(principal, queued.job);
      return { job: queued.job, ...(art ? { artifact: art } : {}) };
    }
    return this.executeJob(principal, queued.job.taskId, req, runtimeOverride);
  }

  submitAsync(
    principal: StudioPrincipal,
    req: IngestRequest,
    runtimeOverride?: ConnectorRuntimeOptions | undefined,
  ): {
    readonly job: IngestJob;
    readonly done: Promise<{ readonly job: IngestJob; readonly artifact?: Artifact | undefined }>;
  } {
    const runtime = { ...this.defaultRuntime, ...runtimeOverride };
    const queued = this.enqueueJob(principal, req, runtime);
    if (queued.alreadyExisted) {
      const art = this.hub.artifactForJob(principal, queued.job);
      return {
        job: queued.job,
        done: Promise.resolve({ job: queued.job, ...(art ? { artifact: art } : {}) }),
      };
    }

    const done = new Promise<{ readonly job: IngestJob; readonly artifact?: Artifact | undefined }>(
      (resolve) => {
        setImmediate(() => {
          this.executeJob(principal, queued.job.taskId, req, runtimeOverride).then(resolve, () => {
            const latest = this.getJob(principal, queued.job.taskId);
            resolve({ job: latest ?? queued.job });
          });
        });
      },
    ).finally(() => this.running.delete(done));
    this.running.add(done);

    return { job: queued.job, done };
  }

  private enqueueJob(
    principal: StudioPrincipal,
    req: IngestRequest,
    runtime: ConnectorRuntimeOptions,
  ): { readonly job: IngestJob; readonly alreadyExisted: boolean } {
    if (!principal.writable.includes(req.scope)) {
      throw new ScopeDeniedError("write");
    }
    const normalizedDocPath = req.docPath !== undefined ? normalizeDocPath(req.docPath) : undefined;
    if (normalizedDocPath !== undefined && req.url !== undefined && req.url.trim() !== "") {
      throw new RangeError("docPath cannot be combined with url");
    }
    if (
      req.expectedRevision !== undefined &&
      (!Number.isInteger(req.expectedRevision) || req.expectedRevision < 0)
    ) {
      throw new RangeError("expectedRevision must be a non-negative integer");
    }
    const normalizedPublishedAt = resolveOccurredAtMs(req);
    if (typeof req.filePath === "string" && req.filePath.trim() !== "") {
      assertAllowedImportPath(req.filePath.trim(), runtime.allowedImportDirs);
    }
    const modality = inferModality(req);
    const hasExternalUrl = typeof req.url === "string" && req.url.trim() !== "";
    // Such a job would store the text and never fetch the page it names.
    if (
      hasExternalUrl &&
      (modality === "agent_note" ||
        (modality === "local_doc" &&
          (req.text ?? req.rawBytesBase64 ?? req.filePath) !== undefined))
    ) {
      throw new RangeError(`url cannot be combined with the content of a ${modality}`);
    }
    if (req.rawBytesBase64 !== undefined) {
      const decoded = Buffer.from(req.rawBytesBase64, "base64");
      if (decoded.length === 0 || decoded.length > MAX_UPLOAD_BYTES) {
        throw new RangeError("uploaded payload must be non-empty and within 4 MiB limit");
      }
      if (modality === "pdf_paper" && !isValidPdfHeader(decoded)) {
        throw new RangeError("invalid PDF payload: missing %PDF- header");
      }
      if (modality === "local_doc" && decoded.includes(0)) {
        throw new RangeError("invalid local_doc upload: binary content rejected");
      }
    }

    // Keep request identity independent of property order and implicit modality.
    // Preserve the exact v0.7.1 13-element hash when living-doc fields are absent.
    const requestHashFields: (string | number | readonly string[] | undefined)[] = [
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
    if (normalizedDocPath !== undefined || req.expectedRevision !== undefined) {
      requestHashFields.push(normalizedDocPath, req.expectedRevision);
    }
    if (normalizedPublishedAt !== undefined) {
      requestHashFields.push(`publishedAt:${normalizedPublishedAt}`);
    }
    const requestHash = sha256Hex(JSON.stringify(requestHashFields));
    const existingOpJob = cachedStmt(
      this.hub.db,
      "SELECT * FROM ingest_job WHERE principal_id = ? AND op_id = ?",
    ).get(principal.id, req.opId) as Record<string, unknown> | undefined;
    if (existingOpJob) {
      // Older jobs lack the input needed to establish that a retry is identical.
      if (existingOpJob["request_hash"] !== requestHash) throw new OpConflictError();
      return { job: toIngestJob(existingOpJob), alreadyExisted: true };
    }
    // Drafts and rollbacks use the same ids without a job. Answering with their record would
    // report this capture as saved.
    if (
      cachedStmt(
        this.hub.db,
        "SELECT 1 FROM capture_event WHERE principal_id = ? AND op_id = ?",
      ).get(principal.id, req.opId)
    ) {
      throw new OpConflictError();
    }

    const scopePolicy = this.hub.getScopePolicy(principal, req.scope);
    if (hasExternalUrl && (req.scope.startsWith("client/") || !scopePolicy.allowExternalFetch)) {
      throw new ExternalFetchBlockedError(
        `external fetch is blocked in scope "${req.scope}" (client/* or allow_external_fetch=0)`,
      );
    }

    const taskId = `tsk_${randomUUID()}`;
    this.reserveJobSlot(taskId, principal.id);
    const now = Date.now();
    const submittedUrlForRow =
      req.scope.startsWith("client/") || !scopePolicy.allowExternalFetch
        ? null
        : req.url
          ? redactUrlSecrets(req.url)
          : null;

    try {
      this.hub.db
        .prepare(
          `INSERT INTO ingest_job(
             task_id, scope, principal_id, op_id, request_hash, submitted_url, modality, state,
             progress_pct, stage, retriable, attempts, max_attempts, ssrf_policy_ok,
             created_at, updated_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 5, 'accepted', 1, 1, 3, 0, ?, ?, ?)`,
        )
        .run(
          taskId,
          req.scope,
          principal.id,
          req.opId,
          requestHash,
          submittedUrlForRow,
          modality,
          now,
          now,
          now + JOB_TTL_MS,
        );
    } catch (err) {
      this.releaseJobSlot(taskId);
      throw err;
    }
    this.announceJob(req.scope, taskId, principal.id);
    return { job: this.getJob(principal, taskId) as IngestJob, alreadyExisted: false };
  }

  private async executeJob(
    principal: StudioPrincipal,
    taskId: string,
    req: IngestRequest,
    runtimeOverride?: ConnectorRuntimeOptions | undefined,
  ): Promise<{
    readonly job: IngestJob;
    readonly artifact?: Artifact | undefined;
  }> {
    try {
      const existing = this.getJob(principal, taskId);
      if (!existing) throw new Error(`job ${taskId} missing`);
      if (existing.state === "cancelled" || existing.state === "completed") {
        return { job: existing };
      }

      const modality = inferModality(req);
      const scopePolicy = this.hub.getScopePolicy(principal, req.scope);
      const runtime = { ...this.defaultRuntime, ...runtimeOverride };
      const controller = new AbortController();
      this.activeControllers.set(taskId, controller);

      try {
        if (
          !this.updateProgress(taskId, "working", 25, "extracting") ||
          controller.signal.aborted
        ) {
          return { job: this.getJob(principal, taskId) as IngestJob };
        }
        this.announceJob(req.scope, taskId, principal.id);

        const effectiveCleanRoom = strictestCleanRoomMode([
          principal.cleanRoomMode,
          scopePolicy.cleanRoomMode,
        ]);

        const effectiveFilePath =
          typeof req.filePath === "string" && req.filePath.trim() !== ""
            ? assertAllowedImportPath(req.filePath.trim(), runtime.allowedImportDirs)
            : runtime.filePath
              ? assertAllowedImportPath(runtime.filePath, runtime.allowedImportDirs)
              : undefined;
        if (effectiveFilePath && (modality === "local_doc" || modality === "pdf_paper")) {
          const st = statSync(effectiveFilePath);
          if (st.size === 0 || st.size > MAX_UPLOAD_BYTES) {
            throw new RangeError("imported file must be non-empty and within 4 MiB limit");
          }
        }
        const uploadedBytes =
          typeof req.rawBytesBase64 === "string" && req.rawBytesBase64.length > 0
            ? Buffer.from(req.rawBytesBase64, "base64")
            : undefined;

        const normalizedDocPath =
          req.docPath !== undefined ? normalizeDocPath(req.docPath) : undefined;
        const normalizedPublishedAt = resolveOccurredAtMs(req);
        let extracted: ConnectorExtractResult;
        if (
          modality === "agent_note" ||
          (modality === "local_doc" &&
            (req.text !== undefined ||
              uploadedBytes !== undefined ||
              effectiveFilePath !== undefined))
        ) {
          let docText: string;
          if (req.text !== undefined) {
            docText = req.text;
          } else if (uploadedBytes !== undefined) {
            docText = uploadedBytes.toString("utf8");
          } else {
            const fileBuf = readFileSync(effectiveFilePath as string);
            if (fileBuf.includes(0)) {
              throw new RangeError("invalid local_doc upload: binary content rejected");
            }
            docText = fileBuf.toString("utf8");
          }
          const effectivePublishedAt =
            normalizedPublishedAt ?? extractDocumentDateMs(docText, normalizedDocPath);
          extracted = buildLocalNotePayload({
            modality: modality === "local_doc" ? "local_doc" : "agent_note",
            title: req.title ?? normalizedDocPath ?? `Note ${req.opId}`,
            text: docText,
            authorOrChannel: req.authorOrChannel,
            canonicalKey: normalizedDocPath ? docCanonicalKey(normalizedDocPath) : undefined,
            licenseSpdx: runtime.expectedLicenseSpdx,
            publishedAt: effectivePublishedAt,
          });
        } else if (modality === "pdf_paper") {
          extracted = await extractPdfArtifact({
            filePath: effectiveFilePath,
            rawBytes: uploadedBytes ?? runtime.pdfBytes,
            titleOverride: req.title,
            sourceUrl: req.url,
            runtime,
          });
        } else if (modality === "video") {
          extracted = await extractVideoArtifact({
            rawUrl: req.url,
            localVttPath: effectiveFilePath,
            titleOverride: req.title,
            runtime,
          });
        } else if (modality === "github_repo") {
          if (!req.url) throw new Error("github_repo ingestion requires url");
          extracted = await extractGitHubRepo({
            rawUrl: req.url,
            cleanRoomMode: effectiveCleanRoom,
            titleOverride: req.title,
            runtime,
          });
        } else {
          if (!req.url) throw new Error(`${modality} ingestion requires url`);
          extracted = await extractWebArticle({
            rawUrl: req.url,
            modality: modality === "link" ? "link" : "web_article",
            titleOverride: req.title,
            ifNoneMatch: req.expectedEtag,
            ifModifiedSince: req.expectedLastModified,
            runtime,
          });
        }

        if (controller.signal.aborted) {
          return { job: this.getJob(principal, taskId) as IngestJob };
        }

        if (extracted.kind === "input_required") {
          const paused = this.hub.db
            .prepare(
              `UPDATE ingest_job
             SET state = 'input_required', progress_pct = 50, stage = ?,
                 ssrf_policy_ok = ?, error_code = ?, error_detail = ?, updated_at = ?
             WHERE task_id = ? AND state = 'working'`,
            )
            .run(
              extracted.reason,
              extracted.ssrfPolicyOk ? 1 : 0,
              extracted.reason,
              extracted.detail,
              Date.now(),
              taskId,
            );
          if (paused.changes === 1) {
            this.announceJob(req.scope, taskId, principal.id);
          }
          return { job: this.getJob(principal, taskId) as IngestJob };
        }

        if (extracted.kind === "not_modified") {
          const refreshed = this.hub.db
            .prepare(
              `UPDATE ingest_job
             SET state = 'completed', progress_pct = 100, stage = 'not_modified_304',
                 extractor_used = 'local_refresh', ssrf_policy_ok = ?,
                 result_json = ?, updated_at = ?
             WHERE task_id = ? AND state = 'working'`,
            )
            .run(
              extracted.ssrfPolicyOk ? 1 : 0,
              JSON.stringify({ status: 304, notModified: true }),
              Date.now(),
              taskId,
            );
          if (refreshed.changes === 1) {
            this.announceJob(req.scope, taskId, principal.id);
          }
          return { job: this.getJob(principal, taskId) as IngestJob };
        }

        const rawRef = req.url ?? req.filePath ?? `note:${req.opId}`;
        const extraMeta =
          runtime.allowLocalRepoForTests &&
          modality === "github_repo" &&
          req.url &&
          (req.url.startsWith("file://") || req.url.startsWith("/"))
            ? { ...(extracted.data.metadata ?? {}), localRepoPath: req.url }
            : extracted.data.metadata;

        const committer = this.refreshPrincipal ? this.refreshPrincipal(principal) : principal;
        if (!committer) throw new ScopeDeniedError("write");
        const { artifact } = this.hub.ingestExtractedArtifact(
          committer,
          {
            ...extracted.data,
            ...(normalizedPublishedAt !== undefined
              ? { publishedAt: normalizedPublishedAt }
              : extracted.data.publishedAt !== undefined
                ? { publishedAt: extracted.data.publishedAt }
                : {}),
            ...(extraMeta ? { metadata: extraMeta } : {}),
            opId: req.opId,
            scope: req.scope,
            whySaved: req.whySaved,
            rawSubmittedRef: rawRef,
            taskContext: req.taskContext,
            tags: req.tags,
            expectedRevision: req.expectedRevision,
            extractorUsed: extracted.extractorUsed,
            ssrfPolicyOk: extracted.ssrfPolicyOk,
          },
          (stored) => {
            const completed = cachedStmt(
              this.hub.db,
              `UPDATE ingest_job
               SET state = 'completed', progress_pct = 100, stage = 'indexed',
                   artifact_id = ?, capture_event_id = ?, extractor_used = ?,
                   ssrf_policy_ok = ?, result_json = ?, updated_at = ?
               WHERE task_id = ? AND state = 'working'`,
            ).run(
              stored.artifact.id,
              stored.captureEvent.id,
              extracted.extractorUsed,
              extracted.ssrfPolicyOk ? 1 : 0,
              JSON.stringify({
                artifactId: stored.artifact.id,
                canonicalKey: stored.artifact.canonicalKey,
                spanCount: stored.spanCount,
                secretsBlocked: stored.secretsBlocked,
              }),
              Date.now(),
              taskId,
            );
            if (completed.changes !== 1) throw new Error("the job was cancelled");
          },
        );

        this.onEvent?.({
          kind: "artifact_upsert",
          scope: req.scope,
          id: artifact.id,
          principalId: principal.id,
        });
        this.announceJob(req.scope, taskId, principal.id);
        return { job: this.getJob(principal, taskId) as IngestJob, artifact };
      } catch (err) {
        const current = this.getJob(principal, taskId);
        if (current?.state === "cancelled") return { job: current };
        if (current && current.state !== "completed") {
          const message = sanitizeErrorDetail(err instanceof Error ? err.message : String(err));
          const code =
            err instanceof LicenseFirewallError
              ? "license_firewall"
              : err instanceof ExternalFetchBlockedError
                ? "external_fetch_blocked"
                : err instanceof IngestRateLimitError
                  ? "rate_limited"
                  : err instanceof Error
                    ? err.name
                    : "ingest_error";
          const failed = this.hub.db
            .prepare(
              `UPDATE ingest_job
             SET state = 'failed', stage = 'error', error_code = ?, error_detail = ?,
                 retriable = 0, updated_at = ?
             WHERE task_id = ? AND state IN ('queued', 'working')`,
            )
            .run(code, message, Date.now(), taskId);
          if (failed.changes === 1) {
            this.announceJob(req.scope, taskId, principal.id);
          }
        }
        throw err;
      } finally {
        this.activeControllers.delete(taskId);
        this.releaseJobSlot(taskId);
      }
    } finally {
      this.releaseJobSlot(taskId);
    }
  }

  async refreshArtifact(
    principal: StudioPrincipal,
    artifactId: string,
    runtimeOverride?: ConnectorRuntimeOptions | undefined,
  ) {
    const zoom = this.hub.zoomArtifactOrSpan(principal, { artifactId });
    if (!principal.writable.includes(zoom.artifact.scope)) {
      throw new ScopeDeniedError("write");
    }
    const policy = this.hub.getScopePolicy(principal, zoom.artifact.scope);
    if (
      (zoom.artifact.scope.startsWith("client/") || !policy.allowExternalFetch) &&
      zoom.artifact.canonicalUrl
    ) {
      throw new ExternalFetchBlockedError(
        `external refresh is blocked in scope "${zoom.artifact.scope}"`,
      );
    }
    const slotId = `ref_${randomUUID()}`;
    this.reserveJobSlot(slotId, principal.id);
    try {
      const runtime = { ...this.defaultRuntime, ...runtimeOverride };
      const result = await checkArtifactFreshness(this.hub, principal, artifactId, runtime);
      this.onEvent?.({
        kind: "refresh_done",
        scope: zoom.artifact.scope,
        id: artifactId,
        principalId: principal.id,
      });
      return result;
    } finally {
      this.releaseJobSlot(slotId);
    }
  }

  private updateProgress(taskId: string, state: JobState, pct: number, stage: string): boolean {
    const res = cachedStmt(
      this.hub.db,
      "UPDATE ingest_job SET state = ?, progress_pct = ?, stage = ?, updated_at = ? WHERE task_id = ? AND state IN ('queued', 'working')",
    ).run(state, pct, stage, Date.now(), taskId);
    return res.changes === 1;
  }
}
