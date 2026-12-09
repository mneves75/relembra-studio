import { emitTrace, InvalidStateTransitionError, type TraceSink } from "./machine.js";

export type CryptoPurgePhase =
  | "active"
  | "planned"
  | "hidden"
  | "unindexed"
  | "envelope_shredded"
  | "wal_purged"
  | "partial";

export interface CryptoPurgeMachineState {
  readonly phase: CryptoPurgePhase;
  readonly walZero: boolean;
  readonly integrityOk: boolean;
  readonly envFailed: number;
  readonly tokenVerified: boolean;
}

export type CryptoPurgeEvent =
  | { readonly type: "Plan" }
  | { readonly type: "Hide"; readonly validToken: boolean }
  | { readonly type: "Unindex" }
  | { readonly type: "ShredEnvelopes"; readonly failedCount: number }
  | { readonly type: "CheckWal"; readonly walZero: boolean; readonly integrityOk: boolean }
  | { readonly type: "WalPurge" }
  | { readonly type: "MarkPartial" };

export function initialCryptoPurgeState(): CryptoPurgeMachineState {
  return {
    phase: "active",
    walZero: false,
    integrityOk: true,
    envFailed: 0,
    tokenVerified: false,
  };
}

/** Advances the 4-stage verifiable 0-byte purge workflow with invariant checks before WAL clearance. */
export function transitionCryptoPurge(
  current: CryptoPurgeMachineState,
  event: CryptoPurgeEvent,
  trace?: TraceSink,
): CryptoPurgeMachineState {
  let next: CryptoPurgeMachineState;
  let action: string = event.type;
  let params: readonly unknown[] | undefined;

  switch (event.type) {
    case "Plan": {
      if (current.phase !== "active") {
        throw new InvalidStateTransitionError("CryptoPurge", current.phase, event.type);
      }
      next = { ...current, phase: "planned" };
      break;
    }
    case "Hide": {
      if (current.phase !== "planned" || !event.validToken) {
        throw new InvalidStateTransitionError(
          "CryptoPurge",
          current.phase,
          event.type,
          "requires planned phase and verified confirm token",
        );
      }
      params = [event.validToken];
      next = { ...current, phase: "hidden", tokenVerified: true };
      break;
    }
    case "Unindex": {
      if (current.phase !== "hidden" || !current.tokenVerified) {
        throw new InvalidStateTransitionError("CryptoPurge", current.phase, event.type);
      }
      next = { ...current, phase: "unindexed" };
      break;
    }
    case "ShredEnvelopes": {
      if (current.phase !== "unindexed" || event.failedCount < 0) {
        throw new InvalidStateTransitionError("CryptoPurge", current.phase, event.type);
      }
      const normFail = event.failedCount === 0 ? 0 : 1;
      params = [normFail];
      next = { ...current, phase: "envelope_shredded", envFailed: normFail };
      break;
    }
    case "CheckWal": {
      if (current.phase !== "envelope_shredded") {
        throw new InvalidStateTransitionError("CryptoPurge", current.phase, event.type);
      }
      params = [event.walZero, event.integrityOk];
      next = { ...current, walZero: event.walZero, integrityOk: event.integrityOk };
      break;
    }
    case "WalPurge": {
      if (
        current.phase !== "envelope_shredded" ||
        !current.walZero ||
        !current.integrityOk ||
        current.envFailed !== 0
      ) {
        throw new InvalidStateTransitionError(
          "CryptoPurge",
          current.phase,
          event.type,
          "wal_purged forbidden without zero WAL, integrityCheck, and zero shred failures",
        );
      }
      next = { ...current, phase: "wal_purged" };
      break;
    }
    case "MarkPartial": {
      if (
        current.phase !== "envelope_shredded" ||
        (current.walZero && current.integrityOk && current.envFailed === 0)
      ) {
        throw new InvalidStateTransitionError("CryptoPurge", current.phase, event.type);
      }
      action = "MarkPartial";
      next = { ...current, phase: "partial" };
      break;
    }
  }

  emitTrace(trace, action, next, params);
  return next;
}
