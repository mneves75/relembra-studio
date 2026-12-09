export type TraceSink = (observation: {
  readonly action?: string;
  readonly params?: readonly unknown[];
  readonly state: object;
}) => void;

export class InvalidStateTransitionError extends Error {
  override readonly name = "InvalidStateTransitionError";
  readonly machine: string;
  readonly fromState: string;
  readonly event: string;

  constructor(machine: string, fromState: string, event: string, reason?: string) {
    super(
      reason
        ? `[${machine}] invalid transition on "${event}" from "${fromState}": ${reason}`
        : `[${machine}] invalid transition on "${event}" from "${fromState}"`,
    );
    this.machine = machine;
    this.fromState = fromState;
    this.event = event;
  }
}

export function emitTrace(
  sink: TraceSink | undefined,
  action: string | undefined,
  state: object,
  params?: readonly unknown[],
): void {
  if (!sink) return;
  sink({
    ...(action !== undefined ? { action } : {}),
    ...(params !== undefined ? { params } : {}),
    state,
  });
}
