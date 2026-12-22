/**
 * connecting -> live -> waiting -> connecting. `refused` (the credential no longer works) and
 * `close()` end the stream. See LiveStream in docs/formal/README.md.
 */
export type StreamState = "connecting" | "live" | "waiting" | "refused";

export interface LiveStreamOptions {
  readonly open: (signal: AbortSignal) => Promise<Response>;
  readonly onState: (state: StreamState) => void;
  /**
   * The server had published events up to `seq` when it registered this stream. After a gap
   * (`resumed`) the server may have restarted its count, so no earlier coverage is valid.
   */
  readonly onSnapshot: (seq: number, resumed: boolean) => void;
  readonly onEvent: (seq: number) => void;
}

export interface LiveStream {
  close(): void;
  /** Skip the current wait, for example when the network returns. */
  retryNow(): void;
}

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
/** The server pings every 20 s. Two missed pings mean a dead socket the browser has not noticed. */
const SILENCE_MS = 45_000;

/** Event number of a frame. A frame without one must never look already covered. */
function frameSeq(frame: string): number {
  const id = /^id: (\d+)$/m.exec(frame)?.[1];
  return id === undefined ? Number.POSITIVE_INFINITY : Number(id);
}

async function readFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      let silence: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          silence = setTimeout(() => reject(new Error("stream silent")), SILENCE_MS);
        }),
      ]).finally(() => clearTimeout(silence));
      if (chunk.done) return;
      const frames = (buffer + decoder.decode(chunk.value, { stream: true })).split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) onFrame(frame);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export function startLiveStream(options: LiveStreamOptions): LiveStream {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let wake: () => void = () => {};
  let resumed = false;
  let retryMs = FIRST_RETRY_MS;

  const onFrame = (frame: string): void => {
    if (signal.aborted) return;
    const event = /^event: (\w+)$/m.exec(frame)?.[1];
    if (event === "snapshot") {
      retryMs = FIRST_RETRY_MS;
      options.onSnapshot(frameSeq(frame), resumed);
      resumed = true;
    } else if (event) {
      options.onEvent(frameSeq(frame));
    }
  };

  /** One connection, from request to end. Returns false when the server refused the credential. */
  const connect = async (): Promise<boolean> => {
    const response = await options.open(signal);
    if (signal.aborted) return true;
    if (response.status === 401 || response.status === 403) return false;
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    options.onState("live");
    await readFrames(response.body, onFrame);
    return true;
  };

  const run = async (): Promise<void> => {
    while (!signal.aborted) {
      options.onState("connecting");
      const accepted = await connect().catch(() => true);
      if (signal.aborted) return;
      if (!accepted) {
        options.onState("refused");
        return;
      }
      options.onState("waiting");
      await new Promise<void>((resolve) => {
        wake = resolve;
        // Spread the retries of many tabs after one server restart.
        setTimeout(resolve, retryMs * (0.5 + Math.random() / 2));
      });
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    }
  };
  void run();

  return {
    close() {
      lifetime.abort();
      wake();
    },
    retryNow: () => wake(),
  };
}
