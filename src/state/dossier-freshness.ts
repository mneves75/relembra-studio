import type { FreshnessStatus } from "../types.js";
import { emitTrace, InvalidStateTransitionError, type TraceSink } from "./machine.js";

export type DossierRebuildStatus = FreshnessStatus | "rebuilding";

export interface DossierFreshnessMachineState {
  readonly status: DossierRebuildStatus;
  readonly sourceVersion: number;
  readonly builtVersion: number;
  readonly pendingStale: boolean;
}

export type DossierFreshnessEvent = "SourceMutate" | "StartRebuild" | "FinishRebuild";

export function initialDossierFreshnessState(): DossierFreshnessMachineState {
  return {
    status: "fresh",
    sourceVersion: 1,
    builtVersion: 1,
    pendingStale: false,
  };
}

/** Advances dossier freshness so upstream source mutations prevent stale dossiers from reporting fresh. */
export function transitionDossierFreshness(
  current: DossierFreshnessMachineState,
  event: DossierFreshnessEvent,
  trace?: TraceSink,
): DossierFreshnessMachineState {
  let next: DossierFreshnessMachineState;
  switch (event) {
    case "SourceMutate": {
      const rebuilding = current.status === "rebuilding";
      next = {
        status: rebuilding ? "rebuilding" : "stale",
        sourceVersion: current.sourceVersion + 1,
        builtVersion: current.builtVersion,
        pendingStale: rebuilding || current.pendingStale,
      };
      break;
    }
    case "StartRebuild": {
      if (current.status !== "fresh" && current.status !== "stale") {
        throw new InvalidStateTransitionError("DossierFreshness", current.status, event);
      }
      next = {
        ...current,
        status: "rebuilding",
        pendingStale: false,
      };
      break;
    }
    case "FinishRebuild": {
      if (current.status !== "rebuilding") {
        throw new InvalidStateTransitionError("DossierFreshness", current.status, event);
      }
      next = {
        status: current.pendingStale ? "stale" : "fresh",
        sourceVersion: current.sourceVersion,
        builtVersion: current.sourceVersion,
        pendingStale: false,
      };
      break;
    }
  }
  emitTrace(trace, event, next);
  return next;
}
