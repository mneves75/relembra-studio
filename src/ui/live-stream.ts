import { type EventMark, parseMark } from "./snapshot.js";

/**
 * connecting -> live -> waiting -> connecting. `refused` (the credential no longer works) and
 * `close()` end the stream. See LiveStream in docs/formal/README.md.
 */
export type StreamState = "connecting" | "live" | "waiting" | "refused";

export interface LiveStreamOptions {
  readonly open: (signal: AbortSignal) => Promise<Response>;
  readonly onState: (state: StreamState) => void;
  /** The server has published events up to `mark`, counting those from before this stream opened. */
  readonly onProgress: (mark: EventMark) => void;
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

/** A dead socket never answers and never fails, so every wait for the server has a limit. */
function beforeSilence<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("stream silent")), SILENCE_MS);
  });
  return Promise.race([work, silence]).finally(() => clearTimeout(timer));
}

async function readFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await beforeSilence(reader.read());
    if (chunk.done) return;
    const frames = (buffer + decoder.decode(chunk.value, { stream: true })).split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) onFrame(frame);
  }
}

export function startLiveStream(options: LiveStreamOptions): LiveStream {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let wake: () => void = () => {};
  let retryMs = FIRST_RETRY_MS;

  const onFrame = (frame: string): void => {
    if (signal.aborted) return;
    retryMs = FIRST_RETRY_MS;
    const mark = parseMark(/^id: (.+)$/m.exec(frame)?.[1]);
    if (mark) options.onProgress(mark);
  };

  /** One connection, from request to end. Returns false when the server refused the credential. */
  const connect = async (): Promise<boolean> => {
    const attempt = new AbortController();
    try {
      const response = await beforeSilence(options.open(AbortSignal.any([signal, attempt.signal])));
      if (signal.aborted) return true;
      if (response.status === 401 || response.status === 403) return false;
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      options.onState("live");
      await readFrames(response.body, onFrame);
      return true;
    } finally {
      // Whatever ended this attempt, its socket must not stay open next to the following one.
      attempt.abort();
    }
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
        // Spread the retries of many tabs after one server restart.
        const timer = setTimeout(resolve, retryMs * (0.5 + Math.random() / 2));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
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
