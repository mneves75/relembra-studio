import { emitTrace, InvalidStateTransitionError, type TraceSink } from "./machine.js";

export type SseConnectionStatus = "disconnected" | "subscribed" | "streaming" | "closed";

export interface SseParityMachineState {
  readonly conn: SseConnectionStatus;
  readonly snapshotSent: boolean;
  readonly publishedScope: string;
  readonly actorAllowed: boolean;
}

export function initialSseParityState(): SseParityMachineState {
  return {
    conn: "disconnected",
    snapshotSent: false,
    publishedScope: "none",
    actorAllowed: true,
  };
}

/** Transitions an SSE subscriber from disconnected -> subscribed -> streaming -> closed with ACL enforcement. */
export function transitionSseSubscribe(
  current: SseParityMachineState,
  trace?: TraceSink,
): SseParityMachineState {
  if (current.conn !== "disconnected") {
    throw new InvalidStateTransitionError("SseParity", current.conn, "Subscribe");
  }
  const next: SseParityMachineState = { ...current, conn: "subscribed", snapshotSent: false };
  emitTrace(trace, "Subscribe", next);
  return next;
}

export function transitionSseSendSnapshot(
  current: SseParityMachineState,
  trace?: TraceSink,
): SseParityMachineState {
  if (current.conn !== "subscribed") {
    throw new InvalidStateTransitionError("SseParity", current.conn, "SendSnapshot");
  }
  const next: SseParityMachineState = { ...current, conn: "streaming", snapshotSent: true };
  emitTrace(trace, "SendSnapshot", next);
  return next;
}

export function transitionSsePublish(
  current: SseParityMachineState,
  scope: string,
  allowed: boolean,
  trace?: TraceSink,
): SseParityMachineState {
  if (current.conn !== "streaming" || !current.snapshotSent) {
    throw new InvalidStateTransitionError(
      "SseParity",
      current.conn,
      "PublishEvent",
      "cannot publish before initial snapshot",
    );
  }
  if (!allowed) {
    throw new InvalidStateTransitionError(
      "SseParity",
      current.conn,
      "PublishEvent",
      "cross-scope SSE emission blocked",
    );
  }
  const next: SseParityMachineState = {
    ...current,
    publishedScope: scope,
    actorAllowed: true,
  };
  emitTrace(trace, "PublishEvent", next, [scope, true]);
  return next;
}

export function transitionSseClose(
  current: SseParityMachineState,
  trace?: TraceSink,
): SseParityMachineState {
  if (current.conn !== "subscribed" && current.conn !== "streaming") {
    throw new InvalidStateTransitionError("SseParity", current.conn, "Close");
  }
  const next: SseParityMachineState = { ...current, conn: "closed" };
  emitTrace(trace, "Close", next);
  return next;
}
