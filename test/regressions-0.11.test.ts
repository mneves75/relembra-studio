// Defects found by the 0.11.0 audit. Each test failed before its fix.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { OpConflictError } from "relembra";
import { IngestJobRunner } from "../src/connectors/runner.js";
import { importDirectoryToStudio } from "../src/docs/import.js";
import { generateCsprngToken, TokenPolicyStore } from "../src/security/policy.js";
import { startStudioHttpServer } from "../src/server/http.js";
import { openLibrary, principal, type TestLibrary, withDir, withLibrary } from "./support.js";

const cliPath = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli", "main.js");
const scope = "research/global";
const whySaved = "Keep this synthetic fixture for a regression";
const owner = principal("owner", [scope]);

interface Studio extends TestLibrary {
  readonly runner: IngestJobRunner;
  /** Runs `action` right after the cleanup of the log with this number, counted from now. */
  onCleanup(number: number, action: () => void): void;
}

const withStudio = (run: (studio: Studio) => Promise<void> | void) =>
  withLibrary((library) => {
    const { hub, studioDb } = library;
    const truncate = studioDb.walCheckpointTruncate;
    const onCleanup = (number: number, action: () => void) => {
      let calls = 0;
      studioDb.walCheckpointTruncate = () => {
        const result = truncate();
        calls += 1;
        if (calls === number) action();
        return result;
      };
    };
    return run({ ...library, runner: new IngestJobRunner({ hub }), onCleanup });
  });

const diskFull = () => {
  throw new Error("disk full");
};

const refuseWrites = ({ studioDb }: Studio, change: string) =>
  studioDb.db.exec(
    `CREATE TRIGGER refuse_writes BEFORE ${change} BEGIN SELECT RAISE(ABORT, 'write refused'); END`,
  );

/** Saves a note and plans its purge. */
async function planned({ hub, runner }: Studio, opId: string) {
  const text = `Text to erase ${opId}`;
  const { artifact } = await runner.submitAndWait(owner, { scope, opId, text, whySaved });
  if (!artifact) throw new Error("expected a note");
  const { confirmToken } = hub.planPurge(owner, artifact.id);
  return { artifact, purge: () => hub.executePurge(owner, artifact.id, confirmToken) };
}

const outcomesOf = ({ studioDb }: Studio, eventType: string) =>
  studioDb.db
    .prepare("SELECT outcome FROM security_audit_event WHERE event_type = ? ORDER BY rowid")
    .all(eventType)
    .map((row) => row["outcome"]);

/** A Studio server and one owner session that can read the event number. */
async function withServer(
  { hub }: Studio,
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
  withStudio(({ hub, runner }) => {
    const request = { scope, opId: "same", docPath: "guide.md", text: "Proposed text", whySaved };
    hub.proposeDocumentDraft(owner, { ...request, title: "Guide" });
    expect(() => runner.submitAsync(owner, { ...request, text: "Published text" })).toThrow(
      OpConflictError,
    );
    expect(hub.listJobs(owner)).toHaveLength(0);
  }));

test("a URL sent together with a text is refused", () =>
  withStudio(({ runner }) => {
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
  withStudio(({ runner }) => {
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

test("the stdio server finishes accepted captures before it exits", () =>
  withDir(async (dir) => {
    const paths = ["--db", join(dir, "studio.db"), "--vault", join(dir, "vault")];
    const child = spawn(process.execPath, [cliPath, "mcp", "--scope", scope, ...paths], {
      stdio: ["pipe", "ignore", "inherit"],
    });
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
    await openLibrary(dir, ({ studioDb }) => {
      const jobs = studioDb.db.prepare("SELECT state FROM ingest_job").all();
      expect(jobs.map((job) => job["state"])).toEqual(["completed"]);
    });
  }));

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

test("revalidating a video never compares its transcript with the web page", () =>
  withStudio(async ({ runner }) => {
    const { artifact } = await runner.submitAndWait(
      owner,
      { scope, opId: "video", modality: "video", url: "https://youtu.be/dQw4w9WgXcQ", whySaved },
      {
        cliRunner: async (_cmd, _args, options) => {
          writeFileSync(
            join(options?.cwd ?? "", "talk.vtt"),
            "WEBVTT\n\n00:00:01.000 --> 00:00:09.000\nSpoken text.\n",
          );
          return { code: 0, stdout: "", stderr: "" };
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

test("a purge that fails after its commit still moves the event number", () =>
  withStudio(async (studio) => {
    const { hub, studioDb } = studio;
    const { artifact } = await planned(studio, "purged");
    const { confirmToken } = hub.planPurge(owner, artifact.id);
    await withServer(studio, async (call) => {
      const before = await call("/api/overview");
      // Rewriting the file needs room for a second copy of it.
      const exec = studioDb.db.exec.bind(studioDb.db);
      studioDb.db.exec = (sql) => (sql === "VACUUM" ? diskFull() : exec(sql));
      const failed = await call("/api/purge/execute", { artifactId: artifact.id, confirmToken });
      expect(failed.status).toBe(500);
      expect(hub.listArtifacts(owner)).toHaveLength(0);
      expect((await call("/api/overview")).seq).toBeGreaterThan(before.seq);
    });
  }));

test("a purge whose cleanup throws is partial everywhere, and so is a resume", () =>
  withStudio(async (studio) => {
    const { hub, studioDb, onCleanup } = studio;
    const { artifact, purge } = await planned(studio, "cleanup");
    onCleanup(1, diskFull);
    const receipt = await purge();
    const status = () =>
      studioDb.db
        .prepare("SELECT status FROM deletion_ledger WHERE id = ?")
        .get(receipt.ledgerId)?.["status"];
    expect([receipt.stateReached, status()]).toEqual(["partial", "partial"]);
    const erasure = hub.listAuditReads(owner).find((row) => row.action === "shred");
    expect(erasure?.detail).toBe(`partially purged ${artifact.canonicalKey}`);

    onCleanup(1, diskFull);
    expect((await hub.resumePartialPurges(owner)).remainingPartial).toBe(1);
    expect(status()).toBe("partial");
    expect(outcomesOf(studio, "purge_resumed")).toEqual(["partial"]);

    // A resume that cannot write its own record must stay open for the next one.
    refuseWrites(studio, "INSERT ON security_audit_event");
    for (const failing of [1, 0]) {
      onCleanup(failing, diskFull);
      await expect(hub.resumePartialPurges(owner)).rejects.toThrow("write refused");
      expect(status()).toBe("partial");
    }
    studioDb.db.exec("DROP TRIGGER refuse_writes");
    expect((await hub.resumePartialPurges(owner)).remainingPartial).toBe(0);
    expect(status()).toBe("done");
    expect(outcomesOf(studio, "purge_resumed")).toEqual(["partial", "ok"]);
  }));

test("the purge ledger and the audit history agree when either write is refused", () =>
  withStudio(async (studio) => {
    const { hub, studioDb, onCleanup } = studio;
    for (const failing of [1, 0]) {
      const { artifact, purge } = await planned(studio, `agree-${failing}`);
      onCleanup(failing, diskFull);
      refuseWrites(studio, "UPDATE ON audit_read");
      await purge().catch(() => {});
      studioDb.db.exec("DROP TRIGGER refuse_writes");
      const [erasure] = hub.listAuditReads(owner).filter((row) => row.action === "shred");
      expect(erasure?.detail).toBe(`partially purged ${artifact.canonicalKey}`);
      expect(await hub.resumePartialPurges(owner)).toMatchObject({
        completed: 1,
        remainingPartial: 0,
      });
    }
  }));

test("a finished purge stays finished, and counts only the erasures its own cleanup covered", () =>
  withStudio(async (studio) => {
    const { hub, studioDb, onCleanup } = studio;
    // Another process erases something right after the cleanup of this purge.
    onCleanup(1, () =>
      studioDb.db.exec("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1"),
    );
    await (await planned(studio, "other-writer")).purge();
    expect({ ...studioDb.db.prepare("SELECT redacted, scrubbed FROM wal_scrub").get() }).toEqual({
      redacted: 2,
      scrubbed: 1,
    });

    // Whatever fails after the purge is recorded as complete, it stays complete.
    onCleanup(2, diskFull);
    expect((await (await planned(studio, "complete")).purge()).stateReached).toBe("wal_purged");
    expect(await hub.resumePartialPurges(owner)).toMatchObject({ resumed: 0, remainingPartial: 0 });

    onCleanup(1, diskFull);
    expect((await (await planned(studio, "resumed")).purge()).stateReached).toBe("partial");
    onCleanup(2, diskFull);
    expect(await hub.resumePartialPurges(owner)).toMatchObject({
      completed: 1,
      remainingPartial: 0,
    });
  }));

test("a replay that cannot erase everything says so, and a later one finishes", () =>
  withStudio(async (studio) => {
    const { hub, studioDb, onCleanup } = studio;
    await (await planned(studio, "elsewhere")).purge();
    const [known] = hub.exportErasureTombstones(owner);
    if (!known) throw new Error("expected a tombstone");
    // A purge this library has not heard of, as after restoring a backup.
    const tombstones = [{ ...known, ledgerId: "del_elsewhere", envelopeIds: ["stuck"] }];
    const replay = async () => (await hub.replayErasures(owner, tombstones)).remainingPartial;

    // A directory in place of the key file cannot be overwritten.
    const key = join(studioDb.vaultDir, "keys", "stuck.dek");
    mkdirSync(key, { recursive: true });
    expect(await replay()).toBe(1);
    rmSync(key, { recursive: true });
    onCleanup(1, diskFull);
    expect(await replay()).toBe(1);
    expect(await replay()).toBe(0);
    expect(outcomesOf(studio, "erasure_replayed")).toEqual(["partial", "partial", "ok"]);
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
