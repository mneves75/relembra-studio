// Defects found by the 0.11.0 audit. Each test failed before its fix.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpConflictError } from "relembra";
import { extractPdfArtifact } from "../src/connectors/pdf.js";
import { IngestJobRunner } from "../src/connectors/runner.js";
import { openStudioDatabase, type StudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { importDirectoryToStudio } from "../src/docs/sync.js";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import type { StudioPrincipal } from "../src/types.js";

const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli", "main.js");
const scope = "research/global";
const whySaved = "Keep this synthetic fixture for a regression";
const owner: StudioPrincipal = {
  id: "owner",
  readable: [scope],
  writable: [scope],
  owned: [scope],
  promotable: [scope],
  pinnable: [scope],
  actorKind: "human",
  trustCeiling: "owner",
  cleanRoomMode: "standard",
  provenance: { agent: "test", harness: "test", model: "test", host: "local" },
};

async function withStudio(
  run: (studio: {
    readonly dir: string;
    readonly hub: StudioHub;
    readonly runner: IngestJobRunner;
    readonly studioDb: StudioDatabase;
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "studio-regression-"));
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  try {
    const hub = new StudioHub({ studioDb });
    await run({ dir, hub, studioDb, runner: new IngestJobRunner({ hub }) });
  } finally {
    await studioDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A Studio server and one owner session that can read the event number. */
async function withServer(
  { hub }: { readonly hub: StudioHub },
  run: (
    call: (path: string, body?: unknown) => Promise<{ status: number; run: string; seq: number }>,
  ) => Promise<void>,
) {
  const tokenStore = new TokenPolicyStore();
  const token = generateCsprngToken();
  tokenStore.register(token, owner);
  const srv = await startStudioHttpServer({ hub, tokenStore, host: "127.0.0.1", port: 0 });
  try {
    await run(async (path, body) => {
      const res = await fetch(srv.url + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      await res.text();
      const [runId = "", seq = "0"] = (res.headers.get("x-event-seq") ?? "").split(".");
      return { status: res.status, run: runId, seq: Number(seq) };
    });
  } finally {
    await srv.close();
  }
}

test("an opId that proposed a draft cannot report a direct write as saved", () =>
  withStudio(async ({ hub, runner }) => {
    const request = { scope, opId: "same", docPath: "guide.md", text: "Proposed text", whySaved };
    hub.proposeDocumentDraft(owner, { ...request, title: "Guide" });
    expect(() => runner.submitAsync(owner, { ...request, text: "Published text" })).toThrow(
      OpConflictError,
    );
    expect(hub.listJobs(owner)).toHaveLength(0);
  }));

test("a URL sent together with a text is refused", () =>
  withStudio(async ({ runner }) => {
    // The schema refuses to complete a job that has a URL nobody fetched.
    expect(() =>
      runner.submitAsync(owner, {
        scope,
        opId: "note-with-url",
        modality: "agent_note",
        url: "https://example.org/a",
        text: "A note about a page",
        whySaved,
      }),
    ).toThrow("url cannot be combined");
  }));

test("every state a job goes through is announced", () =>
  withStudio(async ({ hub }) => {
    const states: string[] = [];
    const runner = new IngestJobRunner({
      hub,
      onEvent({ kind }) {
        if (kind === "job_upsert") states.push(hub.listJobs(owner)[0]?.state ?? "none");
      },
    });
    await runner.submitAsync(owner, { scope, opId: "states", text: "One note", whySaved }).done;
    expect(states).toEqual(["queued", "working", "completed"]);
  }));

test("an upload of exactly 4 MiB reaches the content checks", () =>
  withStudio(async ({ runner }) => {
    const upload = (bytes: number) => () =>
      runner.submitAsync(owner, {
        scope,
        opId: `upload-${bytes}`,
        modality: "local_doc",
        rawBytesBase64: Buffer.alloc(bytes).toString("base64"),
        whySaved,
      });
    expect(upload(4 * 1024 * 1024)).toThrow("binary content rejected");
    expect(upload(4 * 1024 * 1024 + 1)).toThrow("4 MiB limit");
  }));

test("the stdio server finishes accepted captures before it exits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-stdio-"));
  const dbPath = join(dir, "studio.db");
  const vaultDir = join(dir, "vault");
  try {
    const child = spawn(
      process.execPath,
      [cliPath, "mcp", "--scope", scope, "--db", dbPath, "--vault", vaultDir],
      { stdio: ["pipe", "ignore", "inherit"] },
    );
    child.stdin.end(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "kb_ingest",
          arguments: { scope, opId: "last", text: "The last capture", whySaved, async: true },
        },
      })}\n`,
    );
    expect(await new Promise((done) => child.once("exit", done))).toBe(0);
    const studioDb = openStudioDatabase({ dbPath, vaultDir });
    try {
      const jobs = studioDb.db.prepare("SELECT state FROM ingest_job").all();
      expect(jobs.map((job) => job["state"])).toEqual(["completed"]);
    } finally {
      await studioDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import refuses two files with one document path, and a dry run predicts the revision", () =>
  withStudio(async ({ dir, hub, runner }) => {
    const source = join(dir, "notes");
    mkdirSync(source);
    writeFileSync(join(source, "guide.md"), "First text");
    const importNotes = (dryRun: boolean) =>
      importDirectoryToStudio(hub, runner, owner, { dir: source, scope, whySaved, dryRun });

    // The draft reserves revision 1.
    hub.proposeDocumentDraft(owner, {
      scope,
      docPath: "guide.md",
      text: "Proposed text",
      whySaved,
      opId: "draft",
      title: "Guide",
    });
    const predicted = (await importNotes(true)).files;
    expect(predicted).toEqual([{ path: "guide.md", status: "imported", revision: 2 }]);
    expect((await importNotes(false)).files).toEqual(predicted);

    writeFileSync(join(source, " guide.md"), "Second text");
    for (const dryRun of [true, false])
      await expect(importNotes(dryRun)).rejects.toThrow('both import as "guide.md"');
    expect(hub.listLivingDocuments(owner)[0]?.currentRevision).toBe(2);
  }));

test("PDF citations keep the page of the document", async () => {
  const pages = async (input: Parameters<typeof extractPdfArtifact>[0]) => {
    const out = await extractPdfArtifact(input);
    if (out.kind !== "ok") throw new Error("expected text");
    return (out.data.items[0]?.spans ?? []).map(({ pageNumber, text }) => [pageNumber, text]);
  };
  const stream = (...lines: string[]) =>
    `stream\n${lines.map((line) => `BT (${line}) Tj ET`).join("\n")}\nendstream\n`;
  const pdf = (body: string) => Buffer.from(`%PDF-1.4\n${body}%%EOF`, "latin1");
  // One page can hold many text blocks.
  expect(
    await pages({ rawBytes: pdf(stream("Title", "Body") + stream("Next") + stream("")) }),
  ).toEqual([
    [1, "Title Body"],
    [2, "Next"],
  ]);

  const dir = mkdtempSync(join(tmpdir(), "studio-pdf-"));
  try {
    const filePath = join(dir, "scan.pdf");
    writeFileSync(filePath, pdf(""));
    // The first page is blank.
    const cliRunner = async () => ({ code: 0, stdout: "\fSecond page\f", stderr: "" });
    expect(await pages({ filePath, runtime: { cliRunner } })).toEqual([[2, "Second page"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("revalidating a video never compares its transcript with the web page", () =>
  withStudio(async ({ runner }) => {
    const { artifact } = await runner.submitAndWait(
      owner,
      { scope, opId: "video", modality: "video", url: "https://youtu.be/dQw4w9WgXcQ", whySaved },
      {
        videoFixture: {
          title: "Talk",
          durationMs: 9_000,
          vttText: "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nSpoken text.\n",
          keyframes: [],
        },
      },
    );
    if (!artifact) throw new Error("expected a video");
    const revalidate = (status: number) =>
      runner.refreshArtifact(owner, artifact.id, {
        customFetcher: async () => ({ status, headers: {}, body: Buffer.from("<html></html>") }),
      });
    expect(await revalidate(200)).toMatchObject({ freshnessStatus: "fresh", changed: false });
    expect(await revalidate(404)).toMatchObject({ freshnessStatus: "unreachable" });
    expect(await revalidate(200)).toMatchObject({ freshnessStatus: "fresh" });
  }));

const refuseWrites = (studioDb: StudioDatabase, change: string) =>
  studioDb.db.exec(
    `CREATE TRIGGER refuse_writes BEFORE ${change} BEGIN SELECT RAISE(ABORT, 'write refused'); END`,
  );

test("a purge that fails after its commit still moves the event number", () =>
  withStudio(async (studio) => {
    const { hub, studioDb } = studio;
    const { artifact } = await studio.runner.submitAndWait(owner, {
      scope,
      opId: "purged",
      text: "Text to erase",
      whySaved,
    });
    if (!artifact) throw new Error("expected a note");
    const { confirmToken } = hub.planPurge(owner, artifact.id);
    await withServer(studio, async (call) => {
      const before = await call("/api/overview");
      studioDb.walCheckpointTruncate = () => {
        throw new Error("disk full");
      };
      const failed = await call("/api/purge/execute", { artifactId: artifact.id, confirmToken });
      expect(failed.status).toBe(500);
      expect(hub.listArtifacts(owner)).toHaveLength(0);
      expect((await call("/api/overview")).seq).toBeGreaterThan(before.seq);
    });
  }));

test("a purge whose last cleanup throws is partial everywhere, and so is a resume", () =>
  withStudio(async ({ hub, runner, studioDb }) => {
    const { artifact } = await runner.submitAndWait(owner, {
      scope,
      opId: "last-cleanup",
      text: "Text to erase",
      whySaved,
    });
    if (!artifact) throw new Error("expected a note");
    const truncate = studioDb.walCheckpointTruncate.bind(studioDb);
    const failSecondCleanup = () => {
      let calls = 0;
      studioDb.walCheckpointTruncate = () => {
        calls += 1;
        if (calls === 2) throw new Error("disk full");
        return truncate();
      };
    };
    const { confirmToken } = hub.planPurge(owner, artifact.id);
    failSecondCleanup();
    const receipt = await hub.executePurge(owner, artifact.id, confirmToken);
    expect(receipt.stateReached).toBe("partial");
    const status = () =>
      studioDb.db
        .prepare("SELECT status FROM deletion_ledger WHERE id = ?")
        .get(receipt.ledgerId)?.["status"];
    const erasure = hub.listAuditReads(owner).find((row) => row.action === "shred");
    expect(erasure?.detail).toBe(`partially purged ${artifact.canonicalKey}`);

    const outcomes = (type: string) =>
      studioDb.db
        .prepare("SELECT outcome FROM security_audit_event WHERE event_type = ? ORDER BY rowid")
        .all(type)
        .map((row) => row["outcome"]);
    failSecondCleanup();
    expect((await hub.resumePartialPurges(owner)).remainingPartial).toBe(1);
    expect(status()).toBe("partial");
    expect(outcomes("purge_resumed")).toEqual(["partial"]);

    // A resume that cannot write its own record must stay open for the next one.
    refuseWrites(studioDb, "INSERT ON security_audit_event");
    for (const prepare of [failSecondCleanup, () => {}]) {
      studioDb.walCheckpointTruncate = truncate;
      prepare();
      await expect(hub.resumePartialPurges(owner)).rejects.toThrow("write refused");
      expect(status()).toBe("partial");
    }
    studioDb.db.exec("DROP TRIGGER refuse_writes");
    studioDb.walCheckpointTruncate = truncate;
    expect((await hub.resumePartialPurges(owner)).remainingPartial).toBe(0);
    expect(status()).toBe("done");
    expect(outcomes("purge_resumed")).toEqual(["partial", "ok"]);

    studioDb.walCheckpointTruncate = () => {
      throw new Error("disk full");
    };
    const replay = await hub.replayErasures(owner, hub.exportErasureTombstones(owner));
    expect(replay.walCheck).not.toEqual([0, 0, 0]);
    expect(outcomes("erasure_replayed")).toEqual(["partial"]);
    studioDb.walCheckpointTruncate = truncate;
  }));

test("the purge ledger and the audit history agree when either write is refused", () =>
  withStudio(async ({ hub, runner, studioDb }) => {
    const truncate = studioDb.walCheckpointTruncate.bind(studioDb);
    for (const cleanupFails of [true, false]) {
      const { artifact } = await runner.submitAndWait(owner, {
        scope,
        opId: `agree-${cleanupFails}`,
        text: `Text to erase ${cleanupFails}`,
        whySaved,
      });
      if (!artifact) throw new Error("expected a note");
      const { confirmToken } = hub.planPurge(owner, artifact.id);
      let calls = 0;
      studioDb.walCheckpointTruncate = () => {
        calls += 1;
        return cleanupFails && calls === 2 ? [1, 1, 1] : truncate();
      };
      refuseWrites(studioDb, "UPDATE ON audit_read");
      await hub.executePurge(owner, artifact.id, confirmToken).catch(() => {});
      studioDb.db.exec("DROP TRIGGER refuse_writes");
      studioDb.walCheckpointTruncate = truncate;
      const detail = hub
        .listAuditReads(owner)
        .find(
          (row) => row.action === "shred" && row.detail?.endsWith(artifact.canonicalKey),
        )?.detail;
      expect(detail).toBe(`partially purged ${artifact.canonicalKey}`);
      expect(await hub.resumePartialPurges(owner)).toMatchObject({
        completed: 1,
        remainingPartial: 0,
      });
    }
  }));

test("a finished purge stays finished, and counts only the erasures its own cleanup covered", () =>
  withStudio(async ({ hub, runner, studioDb }) => {
    const truncate = studioDb.walCheckpointTruncate.bind(studioDb);
    const onCleanup = (number: number, action: () => void) => {
      let calls = 0;
      studioDb.walCheckpointTruncate = () => {
        const result = truncate();
        calls += 1;
        if (calls === number) action();
        return result;
      };
    };
    const diskFull = () => {
      throw new Error("disk full");
    };
    const purge = async (opId: string) => {
      const { artifact } = await runner.submitAndWait(owner, {
        scope,
        opId,
        text: `Text to erase ${opId}`,
        whySaved,
      });
      if (!artifact) throw new Error("expected a note");
      return hub.executePurge(owner, artifact.id, hub.planPurge(owner, artifact.id).confirmToken);
    };

    // Another process erases something right after this purge's last cleanup.
    onCleanup(2, () =>
      studioDb.db.exec("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1"),
    );
    await purge("other-writer");
    expect({ ...studioDb.db.prepare("SELECT redacted, scrubbed FROM wal_scrub").get() }).toEqual({
      redacted: 2,
      scrubbed: 1,
    });

    // The receipt cannot be read back after the purge is complete.
    studioDb.walCheckpointTruncate = truncate;
    const prepare = studioDb.db.prepare.bind(studioDb.db);
    studioDb.db.prepare = (sql: string) =>
      sql.startsWith("SELECT target_kind, target_id, state, proof_kind")
        ? diskFull()
        : prepare(sql);
    await expect(purge("no-receipt")).rejects.toThrow("disk full");
    studioDb.db.prepare = prepare;
    expect(await hub.resumePartialPurges(owner)).toMatchObject({ resumed: 0, remainingPartial: 0 });

    onCleanup(2, diskFull);
    expect((await purge("resumed")).stateReached).toBe("partial");
    onCleanup(4, diskFull);
    expect(await hub.resumePartialPurges(owner)).toMatchObject({
      completed: 1,
      remainingPartial: 0,
    });
    studioDb.walCheckpointTruncate = truncate;
  }));

test("a replay that cannot destroy an envelope says so, and a second one finishes", () =>
  withStudio(async ({ hub, runner, studioDb }) => {
    const { artifact } = await runner.submitAndWait(owner, {
      scope,
      opId: "stuck-envelope",
      text: "Text to erase",
      whySaved,
    });
    if (!artifact) throw new Error("expected a note");
    const { confirmToken } = hub.planPurge(owner, artifact.id);
    await hub.executePurge(owner, artifact.id, confirmToken);
    const [tombstone] = hub.exportErasureTombstones(owner);
    if (!tombstone) throw new Error("expected a tombstone");
    // A directory in place of the key file cannot be overwritten.
    const key = join(studioDb.vaultDir, "keys", "stuck.dek");
    mkdirSync(key, { recursive: true });
    const outcomes: unknown[] = [];
    for (const envelopesFailed of [1, 0]) {
      const replay = await hub.replayErasures(owner, [{ ...tombstone, envelopeIds: ["stuck"] }]);
      expect(replay.envelopesFailed).toBe(envelopesFailed);
      outcomes.push(
        studioDb.db
          .prepare("SELECT outcome FROM security_audit_event ORDER BY rowid DESC LIMIT 1")
          .get()?.["outcome"],
      );
      rmSync(key, { recursive: true, force: true });
    }
    expect(outcomes).toEqual(["partial", "ok"]);
  }));

test("event numbers name the server run, and answers that searches change carry none", () =>
  withStudio(async (studio) => {
    const runs = new Set<string>();
    for (let start = 0; start < 2; start++)
      await withServer(studio, async (call) => {
        const { run, seq } = await call("/api/overview");
        expect(run).not.toBe("");
        expect(seq).toBeGreaterThan(0);
        runs.add(run);
        expect((await call("/api/cemetery")).run).toBe("");
      });
    // A page that compared numbers of two runs could take an old read for current.
    expect(runs.size).toBe(2);
  }));
