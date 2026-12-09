import type { JobState } from "../types.js";
import { emitTrace, InvalidStateTransitionError, type TraceSink } from "./machine.js";

export interface IngestJobMachineState {
  readonly state: JobState;
  readonly aborted: boolean;
}

export type IngestJobEvent = "Start" | "RequireInput" | "Complete" | "Fail" | "Cancel";

const TERMINAL_JOB_STATES: ReadonlySet<JobState> = new Set(["completed", "failed", "cancelled"]);

export function initialIngestJobState(): IngestJobMachineState {
  return { state: "queued", aborted: false };
}

export function isTerminalIngestState(state: JobState): boolean {
  return TERMINAL_JOB_STATES.has(state);
}

/** Advances the ingest job lifecycle state machine and enforces absorbing terminal states. */
export function transitionIngestJob(
  current: IngestJobMachineState,
  event: IngestJobEvent,
  trace?: TraceSink,
): IngestJobMachineState {
  if (TERMINAL_JOB_STATES.has(current.state)) {
    throw new InvalidStateTransitionError("IngestJob", current.state, event, "terminal state");
  }

  let next: IngestJobMachineState;
  switch (event) {
    case "Start": {
      if ((current.state !== "queued" && current.state !== "input_required") || current.aborted) {
        throw new InvalidStateTransitionError("IngestJob", current.state, event, "cannot start");
      }
      next = { state: "working", aborted: current.aborted };
      break;
    }
    case "RequireInput": {
      if (current.state !== "working" || current.aborted) {
        throw new InvalidStateTransitionError("IngestJob", current.state, event, "must be working");
      }
      next = { state: "input_required", aborted: current.aborted };
      break;
    }
    case "Complete": {
      if (current.state !== "working" || current.aborted) {
        throw new InvalidStateTransitionError(
          "IngestJob",
          current.state,
          event,
          "cancelled or non-working job cannot complete",
        );
      }
      next = { state: "completed", aborted: false };
      break;
    }
    case "Fail": {
      next = { state: "failed", aborted: current.aborted };
      break;
    }
    case "Cancel": {
      next = { state: "cancelled", aborted: true };
      break;
    }
  }

  emitTrace(trace, event, next);
  return next;
}
