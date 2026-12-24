import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { StudioHub } from "../db/hub.js";
import { canPrincipalViewJob, isStudioOwner } from "../security/policy.js";
import type { StudioPrincipal } from "../types.js";

export interface SseEventMessage {
  readonly event: "snapshot" | "upsert" | "remove" | "purge";
  readonly scope: string;
  readonly entityKind: string;
  readonly data: unknown;
  readonly authorPrincipalId?: string | undefined;
  readonly ownerOnly?: boolean | undefined;
}

/** Re-resolves a stream's principal; `undefined` means its credential no longer works. */
export type SsePrincipalResolver = () => StudioPrincipal | undefined;

interface SseClient {
  readonly id: string;
  readonly view: "full" | "signals";
  readonly res: ServerResponse;
  principal: StudioPrincipal;
  readonly resolve: SsePrincipalResolver | undefined;
  frames: number;
}

export interface SseBrokerOptions {
  /** Runs before every publish so revoked access is dropped before an event is written. */
  readonly beforePublish?: (() => void) | undefined;
}

export class SseBroker {
  private readonly clients = new Map<string, SseClient>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private readonly beforePublish: (() => void) | undefined;
  /**
   * Counts events since this server started. Numbers of two runs say nothing about each other, so
   * each one is sent with its run and a page compares only numbers of the same run. See LiveStream
   * in docs/formal/README.md.
   *
   * It counts every scope, so only the owner sees it. Anyone else could tell from the gaps that
   * others were active: their streams number their own frames, and their reads carry no number.
   */
  private seq = 1;
  private readonly run = randomUUID().slice(0, 8);

  /** The number a read may carry. A page without one never takes an earlier read for current. */
  seqFor(principal: StudioPrincipal): string | undefined {
    return isStudioOwner(principal) ? `${this.run}.${this.seq}` : undefined;
  }

  constructor(options: SseBrokerOptions = {}) {
    this.beforePublish = options.beforePublish;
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

  /**
   * `resolve` is given for principals whose access can change while the stream is open
   * (directory members); static owner and agent principals omit it.
   */
  subscribe(
    res: ServerResponse,
    principal: StudioPrincipal,
    hub: StudioHub,
    resolve?: SsePrincipalResolver,
    view: SseClient["view"] = "full",
  ): void {
    const id = `sse_${randomUUID()}`;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const client: SseClient = { id, res, principal, resolve, view, frames: 0 };
    this.clients.set(id, client);

    const snapshot =
      view === "signals"
        ? null
        : {
            artifacts: hub.listArtifacts(principal, { limit: 100 }),
            jobs: hub.listJobs(principal, 100),
            dossiers: hub.listDossiers(principal),
            matrices: hub.listComparisonMatrices(principal),
            facts: hub.listProposedFacts(principal),
            policies: hub.listScopePolicies(principal),
          };
    // The number tells the client which earlier events this stream will never send.
    this.sendRaw(client, "snapshot", snapshot);

    res.on("close", () => {
      this.clients.delete(id);
    });
  }

  /**
   * Re-resolves every revocable stream: a stream whose credential died is ended, and one whose
   * grants changed continues with the new scopes. A resolver that throws ends the stream.
   */
  revalidate(): void {
    for (const client of [...this.clients.values()]) {
      if (!client.resolve) continue;
      let next: StudioPrincipal | undefined;
      try {
        next = client.resolve();
      } catch {
        next = undefined;
      }
      if (next) {
        client.principal = next;
        continue;
      }
      this.clients.delete(client.id);
      try {
        client.res.end();
      } catch {
        // already closed
      }
    }
  }

  publish(msg: SseEventMessage): void {
    this.beforePublish?.();
    this.seq++;
    for (const client of this.clients.values()) {
      let allowed = false;
      if (msg.ownerOnly === true) {
        allowed =
          client.principal.actorKind === "human" && client.principal.owned.includes(msg.scope);
      } else if (msg.entityKind === "job_upsert" || msg.authorPrincipalId !== undefined) {
        allowed = canPrincipalViewJob(client.principal, msg.scope, msg.authorPrincipalId ?? "");
      } else {
        allowed =
          client.principal.readable.includes(msg.scope) ||
          client.principal.owned.includes(msg.scope);
      }
      if (allowed) {
        this.sendRaw(
          client,
          msg.event,
          client.view === "signals"
            ? null
            : {
                scope: msg.scope,
                entityKind: msg.entityKind,
                data: msg.data,
              },
        );
      }
    }
  }

  /**
   * Something changed that has no event of its own, such as a write by another process. Its scope
   * is unknown, so only the owner's page hears about it.
   */
  announce(): void {
    this.beforePublish?.();
    this.seq++;
    for (const client of this.clients.values()) {
      if (client.view === "signals" && isStudioOwner(client.principal))
        this.sendRaw(client, "upsert", null);
    }
  }

  private sendRaw(client: SseClient, event: string, data: unknown): void {
    client.frames++;
    const id = this.seqFor(client.principal) ?? `${this.run}.${client.frames}`;
    try {
      client.res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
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
        client.res.end();
      } catch {
        // ignore closed stream
      }
    }
    this.clients.clear();
  }
}
