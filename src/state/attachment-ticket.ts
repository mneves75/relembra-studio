import { emitTrace, InvalidStateTransitionError, type TraceSink } from "./machine.js";

export type AttachmentTicketStatus = "issued" | "consumed" | "expired";

export interface AttachmentTicketMachineState {
  readonly status: AttachmentTicketStatus;
  readonly uses: number;
  readonly ownerMatches: boolean;
  readonly expired: boolean;
}

export function initialAttachmentTicketState(): AttachmentTicketMachineState {
  return {
    status: "issued",
    uses: 0,
    ownerMatches: true,
    expired: false,
  };
}

/** Validates single-use, owner-bound, non-expired consumption of a one-shot attachment ticket. */
export function consumeAttachmentTicketState(
  current: AttachmentTicketMachineState,
  input: { readonly ownerMatches: boolean; readonly expired: boolean },
  trace?: TraceSink,
): AttachmentTicketMachineState {
  if (current.status !== "issued" || current.uses > 0) {
    throw new InvalidStateTransitionError(
      "AttachmentTicket",
      current.status,
      "Consume",
      "replay rejected",
    );
  }
  if (!input.ownerMatches || input.expired) {
    throw new InvalidStateTransitionError(
      "AttachmentTicket",
      current.status,
      "Consume",
      "principal mismatch or expired ticket",
    );
  }
  const next: AttachmentTicketMachineState = {
    status: "consumed",
    uses: current.uses + 1,
    ownerMatches: true,
    expired: false,
  };
  emitTrace(trace, "Consume", next, [true, false]);
  return next;
}

/** Transitions an unconsumed attachment ticket to terminal expired state. */
export function expireAttachmentTicketState(
  current: AttachmentTicketMachineState,
  trace?: TraceSink,
): AttachmentTicketMachineState {
  if (current.status !== "issued") {
    throw new InvalidStateTransitionError("AttachmentTicket", current.status, "Expire");
  }
  const next: AttachmentTicketMachineState = {
    ...current,
    status: "expired",
    expired: true,
  };
  emitTrace(trace, "Expire", next);
  return next;
}
