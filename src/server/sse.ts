import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { StudioHub } from "../db/hub.js";
import {
  initialSseParityState,
  type SseParityMachineState,
  transitionSseClose,
  transitionSsePublish,
  transitionSseSendSnapshot,
  transitionSseSubscribe,
} from "../state/sse-parity.js";
import type { StudioPrincipal } from "../types.js";

export interface SseEventMessage {
  readonly event: "snapshot" | "upsert" | "remove" | "purge";
  readonly scope: string;
  readonly entityKind: string;
  readonly data: unknown;
}

interface SseClient {
  readonly id: string;
  readonly res: ServerResponse;
  readonly principal: StudioPrincipal;
  machine: SseParityMachineState;
}

export class SseBroker {
  private readonly clients = new Map<string, SseClient>();
  private readonly heartbeat: ReturnType<typeof setInterval>;

  constructor() {
    this.heartbeat = setInterval(() => {
      for (const client of this.clients.values()) {
        try {
          client.res.write(": ping\n\n");
        } catch {
          this.clients.delete(client.id);
        }
      }
    }, 20_000);
    this.heartbeat.unref();
  }

  subscribe(res: ServerResponse, principal: StudioPrincipal, hub: StudioHub): void {
    const id = `sse_${randomUUID()}`;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const client: SseClient = {
      id,
      res,
      principal,
      machine: transitionSseSubscribe(initialSseParityState()),
    };
    this.clients.set(id, client);

    const snapshot = {
      artifacts: hub.listArtifacts(principal, { limit: 100 }),
      jobs: hub.listJobs(principal, 100),
      dossiers: hub.listDossiers(principal),
      matrices: hub.listComparisonMatrices(principal),
      facts: hub.listProposedFacts(principal),
      policies: hub.listScopePolicies(principal),
    };
    this.sendRaw(client, "snapshot", snapshot);
    client.machine = transitionSseSendSnapshot(client.machine);

    res.on("close", () => {
      if (client.machine.conn === "subscribed" || client.machine.conn === "streaming") {
        client.machine = transitionSseClose(client.machine);
      }
      this.clients.delete(id);
    });
  }

  publish(msg: SseEventMessage): void {
    for (const client of this.clients.values()) {
      const allowed =
        client.principal.readable.includes(msg.scope) || client.principal.owned.includes(msg.scope);
      if (allowed) {
        client.machine = transitionSsePublish(client.machine, msg.scope, true);
        this.sendRaw(client, msg.event, {
          scope: msg.scope,
          entityKind: msg.entityKind,
          data: msg.data,
        });
      }
    }
  }

  private sendRaw(client: SseClient, event: string, data: unknown): void {
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.clients.delete(client.id);
    }
  }

  clientCount(): number {
    return this.clients.size;
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const client of this.clients.values()) {
      try {
        if (client.machine.conn === "subscribed" || client.machine.conn === "streaming") {
          client.machine = transitionSseClose(client.machine);
        }
        client.res.end();
      } catch {
        // ignore closed stream
      }
    }
    this.clients.clear();
  }
}
