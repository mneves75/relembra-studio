import { OpConflictError } from "relembra";
import type { Artifact, IngestJob, JobState, Modality, StudioPrincipal } from "../types.js";
import { columns, IN, list, newId, type Value } from "./sql.js";
import { artifactById, assertUnusedOp, type Store } from "./store.js";

/** No capture takes this long: a job still open by then was lost when Studio stopped. */
const JOB_TTL_MS = 15 * 60 * 1000;

const JOB = columns(
  "j",
  `task_id scope principal_id op_id artifact_id submitted_url modality state progress_pct stage
   extractor_used error_code error_detail result_json created_at updated_at expires_at`,
);

/** Where a capture can go from each state. docs/formal/IngestJob.tla checks this same table. */
const NEXT: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ["working", "failed", "cancelled"],
  working: ["input_required", "completed", "failed", "cancelled"],
  input_required: ["cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};
const STATES = Object.keys(NEXT) as JobState[];
const statesBefore = (to: JobState) => list(STATES.filter((from) => NEXT[from].includes(to)));

/** How far along a job is. One that failed or was cancelled stays where it was. */
const PROGRESS: Partial<Record<JobState, number>> = {
  queued: 5,
  working: 25,
  input_required: 50,
  completed: 100,
};

/** What becomes known of a job when it moves on. */
export interface JobStep {
  readonly stage: string;
  readonly artifactId?: string | undefined;
  readonly extractorUsed?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly errorDetail?: string | undefined;
  readonly result?: unknown;
}

/** A principal sees its own jobs, and the person who owns a scope sees every job there. */
const VISIBLE = `((j.principal_id = ? AND j.scope ${IN}) OR j.scope ${IN})`;
const visibleTo = (principal: StudioPrincipal): Value[] => {
  const { id, actorKind, readable, writable, owned } = principal;
  return [id, list([...readable, ...writable, ...owned]), list(actorKind === "human" ? owned : [])];
};

export function jobOperations({ sql, clock }: Store) {
  /** Moves a job on, unless it cannot go there from where it is. Returns whether it moved. */
  const moveJob = (taskId: string, to: JobState, step: JobStep): boolean => {
    const { stage, artifactId, extractorUsed, errorCode, errorDetail, result } = step;
    const moved = sql.run(
      `UPDATE ingest_job SET state = ?, progress_pct = COALESCE(?, progress_pct), stage = ?,
         artifact_id = ?, extractor_used = ?, error_code = ?, error_detail = ?, result_json = ?,
         updated_at = ?
       WHERE task_id = ? AND state ${IN}`,
      to,
      PROGRESS[to],
      stage,
      artifactId,
      extractorUsed,
      errorCode,
      errorDetail,
      result === undefined ? undefined : JSON.stringify(result),
      clock.now(),
      taskId,
      statesBefore(to),
    );
    return moved === 1;
  };

  /** Reads jobs. Whoever follows one that was lost hears here that it ended. */
  const read = (where: string, ...values: Value[]) => {
    const lost = sql.all<{ taskId: string }>(
      `SELECT task_id AS taskId FROM ingest_job WHERE expires_at < ? AND state ${IN}`,
      clock.now(),
      statesBefore("failed"),
    );
    for (const { taskId } of lost) {
      moveJob(taskId, "failed", {
        stage: "error",
        errorCode: "interrupted",
        errorDetail: "Studio stopped before this capture ended. Send it again with a new op_id.",
      });
    }
    return sql.all<IngestJob>(`SELECT ${JOB} FROM ingest_job j WHERE ${where}`, ...values);
  };

  const getJob = (principal: StudioPrincipal, taskId: string): IngestJob | undefined =>
    read(`j.task_id = ? AND ${VISIBLE}`, taskId, ...visibleTo(principal))[0];

  return {
    moveJob,
    getJob,

    listJobs(principal: StudioPrincipal, limit = 100): IngestJob[] {
      const newestFirst = "ORDER BY j.updated_at DESC, j.rowid DESC LIMIT ?";
      return read(`${VISIBLE} ${newestFirst}`, ...visibleTo(principal), limit);
    },

    artifactForJob(principal: StudioPrincipal, job: IngestJob): Artifact | undefined {
      if (!job.artifactId || !principal.readable.includes(job.scope)) return undefined;
      return artifactById(sql, job.artifactId);
    },

    /** The job an earlier request with this id started. The same id for another one is refused. */
    jobOfRetry(
      principal: StudioPrincipal,
      opId: string,
      requestHash: string,
    ): IngestJob | undefined {
      const [job] = read("j.principal_id = ? AND j.op_id = ?", principal.id, opId);
      if (!job) {
        // Drafts and rollbacks use the same ids without a job. Answering with their record would
        // report this capture as saved.
        assertUnusedOp(sql, principal.id, opId);
        return undefined;
      }
      // Jobs from before 0.6.0 have no hash, so nobody can tell whether this is the same request.
      const isSame = "SELECT 1 FROM ingest_job WHERE task_id = ? AND request_hash = ?";
      if (!sql.get(isSame, job.taskId, requestHash)) throw new OpConflictError();
      return job;
    },

    createJob(
      principal: StudioPrincipal,
      request: {
        readonly scope: string;
        readonly opId: string;
        readonly requestHash: string;
        readonly submittedUrl: string | null;
        readonly modality: Modality;
      },
    ): IngestJob {
      const taskId = newId("tsk");
      const now = clock.now();
      sql.insert("ingest_job", {
        task_id: taskId,
        scope: request.scope,
        principal_id: principal.id,
        op_id: request.opId,
        request_hash: request.requestHash,
        submitted_url: request.submittedUrl,
        modality: request.modality,
        state: "queued",
        progress_pct: PROGRESS.queued,
        stage: "accepted",
        created_at: now,
        updated_at: now,
        expires_at: now + JOB_TTL_MS,
      });
      return getJob(principal, taskId) as IngestJob;
    },
  };
}
