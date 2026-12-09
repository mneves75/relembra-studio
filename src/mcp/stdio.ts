import type { Readable, Writable } from "node:stream";
import type { StudioPrincipal } from "../types.js";
import type { StudioMcpDispatcher } from "./dispatcher.js";

export function startMcpStdioTransport(options: {
  readonly dispatcher: StudioMcpDispatcher;
  readonly principal: StudioPrincipal;
  readonly input?: Readable | undefined;
  readonly output?: Writable | undefined;
  readonly onClose?: (() => void) | undefined;
}): { readonly close: () => void } {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let buffer = "";
  let closed = false;
  const inFlight = new Set<Promise<void>>();

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    const p = options.dispatcher
      .handleRawLine(trimmed, options.principal)
      .then((resp) => {
        if (!closed && resp !== null) {
          output.write(`${JSON.stringify(resp)}\n`);
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  };

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl === -1) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      processLine(line);
    }
  };

  const onEnd = () => {
    if (buffer.trim() !== "") {
      processLine(buffer);
      buffer = "";
    }
    void Promise.allSettled([...inFlight]).then(() => {
      if (!closed) {
        closed = true;
        options.onClose?.();
      }
    });
  };

  input.on("data", onData);
  input.on("end", onEnd);

  return {
    close() {
      if (closed) return;
      closed = true;
      input.off("data", onData);
      input.off("end", onEnd);
      options.onClose?.();
    },
  };
}
