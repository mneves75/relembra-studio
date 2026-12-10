import type { Readable, Writable } from "node:stream";
import type { StudioPrincipal } from "../types.js";
import type { StudioMcpDispatcher } from "./dispatcher.js";

export const MAX_STDIO_LINE_BYTES = 4 * 1024 * 1024;

export function startMcpStdioTransport(options: {
  readonly dispatcher: StudioMcpDispatcher;
  readonly principal: StudioPrincipal;
  readonly input?: Readable | undefined;
  readonly output?: Writable | undefined;
  readonly maxLineBytes?: number | undefined;
  readonly onClose?: (() => void) | undefined;
}): { readonly close: () => void } {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const maxLineBytes = options.maxLineBytes ?? MAX_STDIO_LINE_BYTES;
  let buffer: Buffer = Buffer.alloc(0);
  let discardingOversized = false;
  let closed = false;
  const inFlight = new Set<Promise<void>>();

  const emitOversizedError = () => {
    if (!closed) {
      output.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: `Invalid Request: frame exceeds ${maxLineBytes} byte limit`,
          },
        })}\n`,
      );
    }
  };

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
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (discardingOversized) {
      const nl = chunkBuf.indexOf(0x0a);
      if (nl === -1) return;
      discardingOversized = false;
      buffer = chunkBuf.subarray(nl + 1);
    } else {
      buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
    }

    for (;;) {
      const nl = buffer.indexOf(0x0a);
      if (nl === -1) {
        if (buffer.length > maxLineBytes) {
          discardingOversized = true;
          buffer = Buffer.alloc(0);
          emitOversizedError();
        }
        break;
      }
      const lineBuf = buffer.subarray(0, nl);
      buffer = buffer.subarray(nl + 1);
      if (lineBuf.length > maxLineBytes) {
        emitOversizedError();
        continue;
      }
      processLine(lineBuf.toString("utf8"));
    }
  };

  const onEnd = () => {
    if (!discardingOversized && buffer.length > 0) {
      if (buffer.length > maxLineBytes) {
        emitOversizedError();
      } else {
        processLine(buffer.toString("utf8"));
      }
    }
    buffer = Buffer.alloc(0);
    discardingOversized = false;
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
