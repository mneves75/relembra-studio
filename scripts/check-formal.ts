import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  consumeAttachmentTicketState,
  expireAttachmentTicketState,
  initialAttachmentTicketState,
} from "../src/state/attachment-ticket.js";
import { initialCryptoPurgeState, transitionCryptoPurge } from "../src/state/crypto-purge.js";
import {
  initialDossierFreshnessState,
  transitionDossierFreshness,
} from "../src/state/dossier-freshness.js";
import { initialIngestJobState, transitionIngestJob } from "../src/state/ingest-job.js";
import { emitTrace, type TraceSink } from "../src/state/machine.js";
import {
  initialSseParityState,
  transitionSseClose,
  transitionSsePublish,
  transitionSseSendSnapshot,
  transitionSseSubscribe,
} from "../src/state/sse-parity.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const FORMAL_DIR = join(ROOT, "docs", "formal");

function runEverystate(args: readonly string[]): {
  readonly code: number;
  readonly output: string;
} {
  try {
    const out = execFileSync("everystate", [...args], { cwd: FORMAL_DIR, encoding: "utf8" });
    return { code: 0, output: out };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      code: e.status ?? 1,
      output: `${e.stdout ?? ""}\n${e.stderr ?? ""}`,
    };
  }
}

function recordTrace(initial: object, drive: (sink: TraceSink) => void): string {
  const lines: string[] = [];
  const sink: TraceSink = (obs) => lines.push(JSON.stringify(obs));
  emitTrace(sink, undefined, initial);
  drive(sink);
  return `${lines.join("\n")}\n`;
}

function main(): void {
  const specs = [
    { spec: "IngestJob", mutant: "IngestJob-buggy-cancel-race" },
    { spec: "CryptoPurge", mutant: "CryptoPurge-buggy-skip-wal" },
    { spec: "AttachmentTicket", mutant: "AttachmentTicket-buggy-replay" },
    { spec: "DossierFreshness", mutant: "DossierFreshness-buggy-ignore-delete" },
    { spec: "SseParity", mutant: "SseParity-buggy-cross-scope" },
  ] as const;

  for (const { spec, mutant } of specs) {
    const okRes = runEverystate(["-config", `${spec}.cfg`, `${spec}.tla`]);
    if (okRes.code !== 0) {
      throw new Error(`Nominal model ${spec} failed (exit ${okRes.code}):\n${okRes.output}`);
    }
    const mutRes = runEverystate(["-config", `${mutant}.cfg`, `${spec}.tla`]);
    if (mutRes.code !== 12 && mutRes.code !== 13) {
      throw new Error(
        `Mutant ${mutant} did NOT violate invariant (expected exit 12/13, got ${mutRes.code}):\n${mutRes.output}`,
      );
    }
    console.log(`✓ ${spec}: nominal=0, mutant(${mutant})=${mutRes.code}`);
  }

  const traceDir = mkdtempSync(join(tmpdir(), "rst-conform-"));
  try {
    const traces: readonly {
      readonly spec: string;
      readonly name: string;
      readonly jsonl: string;
    }[] = [
      {
        spec: "IngestJob",
        name: "ingest-complete",
        jsonl: recordTrace(initialIngestJobState(), (sink) => {
          let s = transitionIngestJob(initialIngestJobState(), "Start", sink);
          s = transitionIngestJob(s, "RequireInput", sink);
          s = transitionIngestJob(s, "Start", sink);
          transitionIngestJob(s, "Complete", sink);
        }),
      },
      {
        spec: "IngestJob",
        name: "ingest-cancel",
        jsonl: recordTrace(initialIngestJobState(), (sink) => {
          const s = transitionIngestJob(initialIngestJobState(), "Start", sink);
          transitionIngestJob(s, "Cancel", sink);
        }),
      },
      {
        spec: "CryptoPurge",
        name: "purge-wal-zero",
        jsonl: recordTrace(initialCryptoPurgeState(), (sink) => {
          let s = transitionCryptoPurge(initialCryptoPurgeState(), { type: "Plan" }, sink);
          s = transitionCryptoPurge(s, { type: "Hide", validToken: true }, sink);
          s = transitionCryptoPurge(s, { type: "Unindex" }, sink);
          s = transitionCryptoPurge(s, { type: "ShredEnvelopes", failedCount: 0 }, sink);
          s = transitionCryptoPurge(
            s,
            { type: "CheckWal", walZero: true, integrityOk: true },
            sink,
          );
          transitionCryptoPurge(s, { type: "WalPurge" }, sink);
        }),
      },
      {
        spec: "CryptoPurge",
        name: "purge-partial",
        jsonl: recordTrace(initialCryptoPurgeState(), (sink) => {
          let s = transitionCryptoPurge(initialCryptoPurgeState(), { type: "Plan" }, sink);
          s = transitionCryptoPurge(s, { type: "Hide", validToken: true }, sink);
          s = transitionCryptoPurge(s, { type: "Unindex" }, sink);
          s = transitionCryptoPurge(s, { type: "ShredEnvelopes", failedCount: 1 }, sink);
          s = transitionCryptoPurge(
            s,
            { type: "CheckWal", walZero: true, integrityOk: true },
            sink,
          );
          transitionCryptoPurge(s, { type: "MarkPartial" }, sink);
        }),
      },
      {
        spec: "AttachmentTicket",
        name: "ticket-consume",
        jsonl: recordTrace(initialAttachmentTicketState(), (sink) => {
          consumeAttachmentTicketState(
            initialAttachmentTicketState(),
            { ownerMatches: true, expired: false },
            sink,
          );
        }),
      },
      {
        spec: "AttachmentTicket",
        name: "ticket-expire",
        jsonl: recordTrace(initialAttachmentTicketState(), (sink) => {
          expireAttachmentTicketState(initialAttachmentTicketState(), sink);
        }),
      },
      {
        spec: "DossierFreshness",
        name: "dossier-rebuild-race",
        jsonl: recordTrace(initialDossierFreshnessState(), (sink) => {
          let s = transitionDossierFreshness(initialDossierFreshnessState(), "SourceMutate", sink);
          s = transitionDossierFreshness(s, "StartRebuild", sink);
          s = transitionDossierFreshness(s, "SourceMutate", sink);
          s = transitionDossierFreshness(s, "FinishRebuild", sink);
          s = transitionDossierFreshness(s, "StartRebuild", sink);
          transitionDossierFreshness(s, "FinishRebuild", sink);
        }),
      },
      {
        spec: "SseParity",
        name: "sse-stream",
        jsonl: recordTrace(initialSseParityState(), (sink) => {
          let s = transitionSseSubscribe(initialSseParityState(), sink);
          s = transitionSseSendSnapshot(s, sink);
          s = transitionSsePublish(s, "alpha", true, sink);
          transitionSseClose(s, sink);
        }),
      },
    ];

    for (const t of traces) {
      const tracePath = join(traceDir, `${t.name}.jsonl`);
      writeFileSync(tracePath, t.jsonl, "utf8");
      const conf = runEverystate([
        "conform",
        "-config",
        `${t.spec}.cfg`,
        "-trace",
        tracePath,
        `${t.spec}.tla`,
      ]);
      if (conf.code !== 0) {
        throw new Error(
          `Trace "${t.name}" failed conformance against ${t.spec} (exit ${conf.code}):\n${conf.output}`,
        );
      }
      console.log(`✓ conform(${t.spec} <- ${t.name}): exit=0`);
    }
  } finally {
    rmSync(traceDir, { recursive: true, force: true });
  }
}

main();
