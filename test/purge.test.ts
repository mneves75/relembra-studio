import { expect, test } from "bun:test";
import { chmodSync, cpSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MemoryNotFoundError, OpConflictError, ScopeDeniedError } from "relembra";
import { IngestJobRunner } from "../src/connectors/runner.js";
import type { StudioHub } from "../src/db/hub.js";
import type { PurgeReceipt } from "../src/types.js";
import {
  AGENT,
  capture,
  openLibrary,
  passageOf,
  principal,
  type TestLibrary,
  withDir,
  withLibrary,
} from "./support.js";

const scope = "research/global";
const owner = principal("owner", [scope]);
const agent = principal("agent", [scope], AGENT);
/** Starts like no other word, so the index cannot store it as the end of a longer one. */
const CANARY = "zqxkanarienvogel";
const DONE = { stateReached: "wal_purged", walCheckpoint: [0, 0, 0] };

/** The files of a library that show the canary. */
const tracesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => {
    const path = join(dir, name);
    return statSync(path).isFile() && readFileSync(path).toString("latin1").includes(CANARY);
  });

/** What the disk holds now. A library opens only from folders that nobody else can read. */
function copyLibrary(from: string, to: string) {
  cpSync(from, to, { recursive: true });
  for (const dir of ["", "vault", "vault/envelopes", "vault/keys"]) {
    chmodSync(join(to, dir), 0o700);
  }
}

const purge = (hub: StudioHub, artifactId: string): Promise<PurgeReceipt> =>
  hub.executePurge(owner, artifactId, hub.planPurge(owner, artifactId).confirmToken);

const propose = (hub: StudioHub, artifactId: string, text: string, about = "Erasure") =>
  hub.proposeFactCandidate(agent, {
    scope,
    ...passageOf(hub, agent, artifactId),
    subjectName: about,
    proposedText: text,
    rationale: `Because of ${about}`,
  }).id;

/** Saves a source full of the canary, and everything that can be made from one. */
async function sourceWithEverything({ hub, studioDb }: TestLibrary) {
  const text = `${CANARY} in the text`;
  const video = capture(hub, agent, "talk", "", {
    modality: "video",
    title: `Talk ${CANARY}`,
    authorOrChannel: `Channel ${CANARY}`,
    whySaved: `Because it shows ${CANARY}`,
    taskContext: `Task ${CANARY}`,
    tags: [CANARY],
    original: `WEBVTT ${CANARY}`,
    items: [
      {
        itemKind: "video_transcript",
        text,
        passages: [
          { text, contextHeader: CANARY, sectionPath: "@01:30", timeStartMs: 90_000 },
          { text: `${CANARY} again`, contextHeader: CANARY, symbolName: CANARY },
        ],
      },
    ],
  }).artifact;
  const passage = passageOf(hub, agent, video.id);
  hub.compileDossier(agent, {
    scope,
    slug: "erasure",
    title: "Erasure",
    topicKind: "architecture",
    bodyMarkdown: `According to ${CANARY}`,
    claims: [{ claimText: `Claim ${CANARY}`, status: "supported", sources: [passage] }],
  });
  hub.upsertComparisonMatrix(agent, {
    scope,
    slug: "sources",
    title: "Sources",
    criteria: ["says"],
    cells: [{ ...passage, criterionKey: "says", valueText: CANARY, verdictStatus: "verified" }],
  });
  const factId = propose(hub, video.id, `Fact ${CANARY}`, CANARY);
  propose(hub, video.id, `Undecided fact ${CANARY}`, CANARY);
  const { memoryId } = await hub.approveFactToRelembra(owner, { factId });
  expect(studioDb.walCheckpointTruncate()).toEqual([0, 0, 0]);
  return { artifactId: video.id, factId, memoryId };
}

test("a purge leaves no byte of a source, of what was made from it, or of its original", () =>
  withDir(async (dir) => {
    await openLibrary(dir, async (library) => {
      const { hub } = library;
      const { artifactId, memoryId } = await sourceWithEverything(library);
      const kept = capture(hub, owner, "kept", "Another source stays").artifact;
      const original = hub.readOriginal(agent, artifactId);
      expect([original.name, original.bytes.toString()]).toEqual([
        "original.vtt",
        `WEBVTT ${CANARY}`,
      ]);
      expect((await hub.relembra.wake(agent, {})).memoryIds).toContain(memoryId);
      expect(tracesIn(dir)).toContain("studio.db");

      expect(hub.planPurge(owner, artifactId)).toMatchObject({
        itemsCount: 1,
        spansCount: 2,
        envelopesCount: 1,
        affectedDossiers: ["erasure"],
        affectedMatrices: ["sources"],
      });
      const receipt = await purge(hub, artifactId);
      expect(receipt).toMatchObject(DONE);
      expect(statSync(join(dir, "studio.db-wal")).size).toBe(0);
      const targets = receipt.targets.map(({ kind, erased }) => [kind, erased]);
      expect(targets).toEqual([
        ["memory", true],
        ["artifact", true],
        ["envelope", true],
      ]);

      expect((await hub.relembra.wake(agent, {})).memoryIds).not.toContain(memoryId);
      const [dossier] = hub.listDossiers(agent);
      expect(dossier?.bodyMarkdown).toBe(
        "[Conteúdo removido após purga verificável do artefato-fonte]",
      );
      expect(dossier).toMatchObject({ status: "stale", staleReason: "source_purged", claims: [] });
      const [matrix] = hub.listComparisonMatrices(agent);
      expect(matrix).toMatchObject({ status: "stale", staleReason: "source_purged", cells: [] });
      expect(hub.listProposedFacts(owner)).toEqual([]);
      expect(hub.listArtifacts(owner).map(({ id }) => id)).toEqual([kept.id]);
      expect(hub.search(owner, { query: "another source" }).hits).toHaveLength(1);
      expect(tracesIn(dir)).toEqual([]);
      expect(readdirSync(join(dir, "vault", "envelopes"))).toEqual([]);
      expect(readdirSync(join(dir, "vault", "keys"))).toEqual([]);
    });
    await openLibrary(dir, ({ studioDb }) =>
      expect(studioDb.checkIntegrity()).toEqual({ dbOk: true, ftsOk: true }),
    );
    expect(tracesIn(dir)).toEqual([]);
  }));

test("a purge needs the plan as it is now, from the owner who read it, within ten minutes", () => {
  const minute = 60_000;
  let now = 0;
  return withLibrary(
    async ({ hub }) => {
      const { id } = capture(hub, owner, "source", "First text").artifact;
      const planned = () => hub.planPurge(owner, id).confirmToken;
      const refused = (by: typeof owner, token: string) =>
        expect(hub.executePurge(by, id, token)).rejects.toThrow(ScopeDeniedError);
      expect(() => hub.planPurge(agent, id)).toThrow(ScopeDeniedError);

      const before = planned();
      await refused(owner, "WRONG000");
      await refused(owner, "");
      await refused(principal("someone-else", [scope]), before);
      capture(hub, owner, "source", "Second text");
      await refused(owner, before);

      const old = planned();
      now += 10 * minute;
      await refused(owner, old);
      const recent = planned();
      now += 9 * minute;
      now -= now % (5 * minute);
      const receipt = await hub.executePurge(owner, id, ` ${recent.toLowerCase()} `);
      expect(receipt).toMatchObject(DONE);
      await expect(hub.executePurge(owner, id, recent)).rejects.toThrow(MemoryNotFoundError);
    },
    () => now,
  );
});

test("nothing is saved under a key while its purge runs, and a promotion under way keeps it open", () =>
  withLibrary(async ({ hub }) => {
    const { id } = capture(hub, owner, "source", "Text to erase").artifact;
    const before = propose(hub, id, "Approved before the purge");
    const { memoryId } = await hub.approveFactToRelembra(owner, { factId: before });
    const during = propose(hub, id, "Approved while the purge runs");

    const { relembra } = hub;
    const note = relembra.note.bind(relembra);
    const redact = relembra.redact.bind(relembra);
    const gate = Promise.withResolvers<void>();
    let concurrentResume: number | undefined;
    let refusals = 0;
    Object.assign(relembra, {
      note: async (...args: Parameters<typeof note>) => {
        await gate.promise;
        return note(...args);
      },
      redact: async (...args: Parameters<typeof redact>) => {
        if (args[1].memoryId === memoryId) {
          expect(() => capture(hub, owner, "source", "Too early")).toThrow(OpConflictError);
          refusals += 1;
          if (refusals === 1) concurrentResume = (await hub.resumePartialPurges(owner)).resumed;
        } else if (refusals++ === 1) {
          throw new Error("a memory that cannot be redacted yet");
        }
        return redact(...args);
      },
    });

    const approval = hub.approveFactToRelembra(owner, { factId: during });
    const receipt = await purge(hub, id);
    expect(concurrentResume).toBe(0);
    expect(receipt.stateReached).toBe("partial");
    expect(receipt.targets.filter(({ erased }) => !erased)).toMatchObject([{ kind: "promotion" }]);
    gate.resolve();
    await expect(approval).rejects.toThrow(MemoryNotFoundError);
    expect(refusals).toBe(2);
    expect((await relembra.wake(owner, {})).text).toContain("while the purge runs");

    expect(await hub.resumePartialPurges(owner)).toMatchObject({ completed: 1 });
    expect((await relembra.wake(owner, {})).memoryIds).toEqual([]);
    expect(capture(hub, owner, "source", "Saved again").deduped).toBe(false);
  }));

test("a comparison cannot attribute a passage to another source in the same scope", () =>
  withLibrary(({ hub }) => {
    const a = capture(hub, owner, "a", "First source").artifact;
    const b = capture(hub, owner, "b", "Second source").artifact;
    expect(() =>
      hub.upsertComparisonMatrix(owner, {
        scope,
        slug: "mismatch",
        title: "Sources",
        criteria: ["says"],
        cells: [
          {
            ...passageOf(hub, owner, a.id),
            artifactId: b.id,
            criterionKey: "says",
            valueText: "Wrong attribution",
            verdictStatus: "verified",
          },
        ],
      }),
    ).toThrow(MemoryNotFoundError);
  }));

test("a hidden source cannot approve a fact while the memory write is in flight", () =>
  withLibrary(async ({ hub, studioDb }) => {
    const { id } = capture(hub, owner, "hidden", "Source being erased").artifact;
    const factId = propose(hub, id, "No longer suitable for approval");
    const note = hub.relembra.note.bind(hub.relembra);
    hub.relembra.note = async (...args) => {
      const memory = await note(...args);
      studioDb.db.prepare("UPDATE artifact SET deleted_at = 1 WHERE id = ?").run(id);
      return memory;
    };
    await expect(hub.approveFactToRelembra(owner, { factId })).rejects.toThrow(MemoryNotFoundError);
    expect((await hub.relembra.wake(owner, {})).memoryIds).toEqual([]);
  }));

test("an older erasure leaves a later capture under the same key intact", () =>
  withLibrary(async ({ hub }) => {
    const source = capture(hub, owner, "again", "Saved after deletion").artifact;
    await hub.replayErasures(owner, [
      {
        scope,
        requestedAt: 1,
        ledgerId: "del_old",
        artifactId: "art_old",
        canonicalKey: source.canonicalKey,
        memoryIds: [],
        envelopeIds: [],
      },
    ]);
    expect(hub.listArtifacts(owner).map((a) => a.id)).toEqual([source.id]);
  }));

test("replay reports an orphan it could not redact and retries it on the next run", () =>
  withLibrary(async ({ hub }) => {
    const provenance = { ...owner.provenance, trust: "owner" as const };
    const memory = await hub.relembra.note(owner, { scope, text: "Orphan", provenance });
    const rows = [
      {
        scope,
        ledgerId: "orphan_replay",
        requestedAt: 1,
        artifactId: null,
        canonicalKey: null,
        envelopeIds: [],
        memoryIds: [memory.id],
      },
    ];
    const redact = hub.relembra.redact;
    hub.relembra.redact = async () => {
      throw new Error("Redaction unavailable");
    };
    expect(await hub.replayErasures(owner, rows)).toMatchObject({
      adopted: 1,
      remainingPartial: 1,
    });
    hub.relembra.redact = redact;
    expect(await hub.replayErasures(owner, rows)).toMatchObject({
      adopted: 0,
      remainingPartial: 0,
    });
    expect((await hub.relembra.wake(owner, {})).memoryIds).not.toContain(memory.id);
  }));

test("a purge finds the memory of a promotion that crashed before saying so", () =>
  withDir(async (dir) => {
    const opId = "prom_crashed";
    const { artifactId, memoryId } = await openLibrary(dir, async ({ hub }) => {
      const { id } = capture(hub, owner, "source", "Text to erase").artifact;
      const { itemId } = passageOf(hub, owner, id);
      const factId = propose(hub, id, "Written, but never acknowledged");
      const proof = { factId, itemId, artifactId: id, opId, principalId: owner.id };
      hub.db
        .prepare(
          `INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json)
           VALUES (?, ?, 0, 'pending_fact_promotion', 'running', ?)`,
        )
        .run(opId, scope, JSON.stringify(proof));
      const provenance = { ...owner.provenance, trust: "owner" as const };
      const memory = await hub.relembra.note(owner, { scope, text: "Orphan", opId, provenance });
      return { artifactId: id, memoryId: memory.id };
    });
    await openLibrary(dir, async ({ hub }) => {
      expect((await hub.relembra.wake(owner, {})).memoryIds).toContain(memoryId);
      expect(await purge(hub, artifactId)).toMatchObject(DONE);
      expect((await hub.relembra.wake(owner, {})).memoryIds).toEqual([]);
      const open = "SELECT count(*) AS n FROM deletion_ledger WHERE status <> 'done'";
      expect(hub.db.prepare(open).get()?.["n"]).toBe(0);
    });
  }));

test("wherever a purge is cut short, its source is hidden and the next resume finishes it", () =>
  withDir(async (dir) => {
    const [live, crashed] = [join(dir, "live"), join(dir, "crashed")];
    const crashes: string[] = [];
    await openLibrary(live, async (library) => {
      const { hub, studioDb } = library;
      const { artifactId } = await sourceWithEverything(library);
      /** Keeps what would be left if the process died here. */
      const crash = (where: string) => {
        if (crashes.includes(where)) return;
        crashes.push(where);
        copyLibrary(live, join(crashed, where));
      };
      const redact = hub.relembra.redact.bind(hub.relembra);
      const exec = studioDb.db.exec.bind(studioDb.db);
      const truncate = studioDb.walCheckpointTruncate;
      hub.relembra.redact = async (...args) => {
        crash("before the memory is redacted");
        const result = await redact(...args);
        crash("before the source is deleted");
        return result;
      };
      studioDb.db.exec = (sql) => {
        if (sql === "VACUUM") crash("before the file is rewritten");
        return exec(sql);
      };
      studioDb.walCheckpointTruncate = () => {
        crash("before the log is emptied");
        return truncate();
      };
      expect(await purge(hub, artifactId)).toMatchObject(DONE);
    });
    expect(crashes).toHaveLength(4);
    for (const where of crashes) {
      const copy = join(crashed, where);
      expect(tracesIn(copy), where).not.toEqual([]);
      await openLibrary(copy, async ({ hub }) => {
        expect(hub.listArtifacts(owner), where).toEqual([]);
        expect(hub.search(owner, { query: CANARY }).hits, where).toEqual([]);
        expect(await hub.resumePartialPurges(owner), where).toEqual({
          resumed: 1,
          completed: 1,
          remainingPartial: 0,
          walCheck: [0, 0, 0],
        });
        expect((await hub.relembra.wake(owner, {})).memoryIds, where).toEqual([]);
      });
      expect(tracesIn(copy), where).toEqual([]);
      expect(readdirSync(join(copy, "vault", "keys")), where).toEqual([]);
    }
  }));

test("a restored backup erases again what was erased since, and keeps what was approved", () =>
  withDir(async (dir) => {
    const [live, backup] = [join(dir, "live"), join(dir, "backup")];
    const erasures = await openLibrary(live, async (library) => {
      const { hub } = library;
      const { artifactId } = await sourceWithEverything(library);
      const { id } = capture(hub, owner, "kept", "A source that stays").artifact;
      const factId = propose(hub, id, "The owner wants to remember this");
      await hub.approveFactToRelembra(owner, { factId });
      expect(library.studioDb.walCheckpointTruncate()).toEqual([0, 0, 0]);
      copyLibrary(live, backup);
      expect(await purge(hub, artifactId)).toMatchObject(DONE);

      // Where the erasure is known, replaying it leaves a source that was saved again alone.
      const erased = hub.exportErasureTombstones(owner);
      expect(erased.map((entry) => entry.artifactId)).toEqual([artifactId]);
      capture(hub, owner, "talk", "Saved again after the purge");
      expect(await hub.replayErasures(owner, erased)).toMatchObject({ adopted: 0, resumed: 0 });
      expect(hub.listArtifacts(owner)).toHaveLength(2);
      return JSON.stringify(erased);
    });
    expect(erasures).not.toContain(CANARY);

    await openLibrary(backup, async ({ hub }) => {
      expect(hub.search(owner, { query: CANARY }).hits).not.toEqual([]);
      const replayed = await hub.replayErasures(owner, JSON.parse(erasures));
      expect(replayed).toMatchObject({ adopted: 1, completed: 1, remainingPartial: 0 });
      expect(hub.search(owner, { query: CANARY }).hits).toEqual([]);
      const wake = await hub.relembra.wake(owner, {});
      expect(wake.text).toContain("The owner wants to remember this");
      expect(wake.text).not.toContain(CANARY);
      expect(() => hub.exportErasureTombstones(agent)).toThrow(ScopeDeniedError);
      const elsewhere = principal("owner", ["project/alpha"]);
      await expect(hub.replayErasures(elsewhere, JSON.parse(erasures))).rejects.toThrow(
        ScopeDeniedError,
      );
    });
    expect(tracesIn(backup)).toEqual([]);
  }));

test("a document goes with its drafts, its earlier revisions and its jobs", () =>
  withLibrary(async ({ dir, hub }) => {
    const runner = new IngestJobRunner({ hub });
    const save = (opId: string) =>
      runner.submitAndWait(owner, {
        scope,
        opId,
        docPath: "guide.md",
        title: `Guide ${CANARY}`,
        text: `${CANARY} ${opId}`,
        whySaved: `Because of ${CANARY}`,
      });
    const propose = (opId: string) =>
      hub.proposeDocumentDraft(agent, {
        scope,
        opId,
        docPath: "guide.md",
        text: `${CANARY} ${opId}`,
        whySaved: `Because of ${CANARY}`,
      }).draft.itemId;
    const { artifact } = await save("first");
    await save("second");
    hub.discardDocumentDraft(owner, propose("discarded"));
    propose("open");
    expect(hub.listJobs(owner)).toHaveLength(2);
    expect(await purge(hub, artifact?.id ?? "")).toMatchObject(DONE);
    expect(hub.listJobs(owner)).toEqual([]);
    expect(hub.listDocumentDrafts(owner)).toEqual([]);
    expect(tracesIn(dir)).toEqual([]);
  }));
