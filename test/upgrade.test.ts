import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { openLibrary, passageOf, principal, withDir, withLibrary } from "./support.js";

// The fixture was written by Studio 0.11.0: captures of every kind, a document with revisions and
// a draft, decided and open facts, dossiers, a comparison, members, and one source it had purged.
const FIXTURE = gunzipSync(readFileSync(join(import.meta.dir, "fixtures/library-schema-3.db.gz")));
const COPY = "studio.db.schema-3.1.bak";
const SCOPES = ["research/global", "client/acme", "research/eval-bench", "client/eval-private"];
const owner = principal("owner", SCOPES);

/** Text that 0.11.0 left in the file when it purged the source it came from. */
const LEFT_BY_A_PURGE = ["ultrassecreta", "Zuleica Apagada"];

/** Runs `use` on the plain file, without Studio. */
function withFile<T>(path: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const withOldLibrary = <T>(use: (dir: string) => Promise<T> | T) =>
  withDir((dir) => {
    writeFileSync(join(dir, "studio.db"), FIXTURE, { mode: 0o600 });
    return use(dir);
  });

const rows = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));

const schemaOf = (db: DatabaseSync) =>
  rows(
    db,
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name",
  );

/** Everything a library holds, table by table. */
function contentsOf(path: string) {
  return withFile(path, (db) => {
    const tables = rows(
      db,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%' ORDER BY name",
    );
    const content = tables.map(({ name }) => [name, rows(db, `SELECT * FROM "${name}"`)]);
    return Bun.hash(JSON.stringify([schemaOf(db), content]));
  });
}

test("an upgraded library has the tables of a new one and everything 0.11 showed", () =>
  withOldLibrary(async (dir) => {
    const path = join(dir, "studio.db");
    const unchanged = [
      "SELECT id, scope, modality, canonical_key, canonical_url, title, first_ingested_at, freshness_status, license_spdx, clean_room_tier, trust, current_item_id FROM artifact ORDER BY id",
      "SELECT id, artifact_id, kind, revision, branch_status, ingested_at, clean_room_tier, license_spdx, text, text_hash, supersedes_id FROM item ORDER BY id",
      "SELECT id, item_id, ordinal, context_header, section_path, page_number, time_start_ms, text FROM span ORDER BY id",
      "SELECT id, artifact_id, principal_id, op_id, raw_submitted_ref, why_saved, tags_json, captured_at FROM capture_event ORDER BY id",
      "SELECT task_id, scope, principal_id, op_id, request_hash, artifact_id, state FROM ingest_job ORDER BY task_id",
      "SELECT id, scope, slug, title, topic_kind, body_markdown, compiled_at FROM dossier ORDER BY id",
      "SELECT id, scope, slug, title, criteria_json FROM comparison_matrix ORDER BY id",
      "SELECT id, matrix_id, artifact_id, criterion_key, value_text, verdict_status, item_id, span_id FROM comparison_cell ORDER BY id",
      "SELECT * FROM audit_read ORDER BY id",
      "SELECT * FROM security_audit_event ORDER BY id",
      "SELECT * FROM memories ORDER BY id",
      "SELECT * FROM org_member ORDER BY id",
      "SELECT * FROM org_token ORDER BY id",
    ];
    const old = withFile(path, (db) => ({
      rows: unchanged.map((sql) => rows(db, sql)),
      facts: rows(
        db,
        `SELECT f.id, f.status, f.object_text AS objectText, e.name AS subjectName
         FROM fact f JOIN entity e ON e.id = f.subject_entity_id ORDER BY f.id`,
      ),
      dossiers: rows(
        db,
        "SELECT slug, status, stale_reason AS staleReason FROM dossier ORDER BY slug",
      ),
      used: rows(db, "SELECT count(DISTINCT artifact_id) AS n FROM artifact_usage")[0]?.["n"],
    }));
    const isolated = await withLibrary(({ hub }) => schemaOf(hub.db));

    await openLibrary(dir, ({ hub, studioDb }) => {
      // The directory of members keeps tables of its own, which a new library does not have yet.
      const tables = schemaOf(hub.db).filter(({ tbl_name }) => !/^org_/.test(String(tbl_name)));
      expect(tables).toEqual(isolated);
      for (const [n, sql] of unchanged.entries())
        expect(rows(hub.db, sql), sql).toEqual(old.rows[n] ?? []);

      const facts = hub.listProposedFacts(owner).map(({ id, status, objectText, subjectName }) => ({
        id,
        status,
        objectText,
        subjectName,
      }));
      expect(facts.sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(old.facts as typeof facts);
      const dossiers = hub.listDossiers(owner).map(({ slug, status, staleReason }) => ({
        slug,
        status,
        staleReason,
      }));
      expect(dossiers.sort((a, b) => (a.slug < b.slug ? -1 : 1))).toEqual(
        old.dossiers as typeof dossiers,
      );
      const used = hub.getCemeteryStats(owner).reduce((sum, stat) => sum + stat.usedArtifacts, 0);
      expect(used).toBe(Number(old.used));
      expect(hub.listDocumentDrafts(owner)).toHaveLength(1);
      expect(hub.search(owner, { query: "termos raros ranking" }).hits[0]).toMatchObject({
        title: "Como o ranking funciona",
      });
      expect(studioDb.checkIntegrity()).toEqual({ dbOk: true, ftsOk: true });
    });

    const inNew = readFileSync(path, "utf8");
    for (const text of LEFT_BY_A_PURGE) {
      expect(FIXTURE.includes(text)).toBe(true);
      expect(inNew.includes(text)).toBe(false);
    }
  }));

test("the library as it was stays beside the new one until the first purge", () =>
  withOldLibrary(async (dir) => {
    const before = contentsOf(join(dir, "studio.db"));
    await openLibrary(dir, () => {});
    const files = () =>
      readdirSync(dir).filter((name) => !/^(vault|studio\.db(-wal|-shm)?)$/.test(name));
    expect(files()).toEqual([COPY]);
    expect(statSync(join(dir, COPY)).mode & 0o777).toBe(0o600);
    expect(contentsOf(join(dir, COPY))).toBe(before);

    const upgraded = contentsOf(join(dir, "studio.db"));
    await openLibrary(dir, async ({ hub }) => {
      expect(contentsOf(join(dir, "studio.db"))).toBe(upgraded);
      const [source] = hub.listArtifacts(owner);
      if (!source) throw new Error("expected a source");
      const { confirmToken } = hub.planPurge(owner, source.id);
      const { stateReached, targets } = await hub.executePurge(owner, source.id, confirmToken);
      expect(stateReached).toBe("wal_purged");
      expect(targets).toContainEqual({ kind: "copy", id: COPY, erased: true });
    });
    expect(files()).toEqual([]);
  }));

test("upgrade preserves a memory known only through a pending purge operation", () =>
  withOldLibrary(async (dir) => {
    const memory = withFile(join(dir, "studio.db"), (db) => {
      const op = db
        .prepare(
          "SELECT principal_id, op_id, memory_id FROM ops WHERE memory_id IS NOT NULL LIMIT 1",
        )
        .get();
      if (typeof op?.["memory_id"] !== "string") throw new Error("Missing operation in fixture");
      db.prepare(
        "INSERT INTO deletion_ledger(id, scope, requested_at, reason, status, proof_json) VALUES ('pending', 'research/global', 1, 'owner_purge', 'partial', ?)",
      ).run(
        JSON.stringify({
          artifactId: "old",
          canonicalKey: "old",
          memoryIds: [],
          envelopeIds: [],
          opRefs: [{ principalId: op["principal_id"], opId: op["op_id"] }],
        }),
      );
      db.exec(`INSERT INTO deletion_target(id, ledger_id, target_kind, target_id, state, updated_at)
        VALUES ('old-env','pending','envelope','env_pending','failed',1),
               ('old-mem','pending','relembra_memory','memory_pending','failed',1)`);
      return op["memory_id"];
    });
    await openLibrary(dir, ({ hub }) => {
      const entry = hub.exportErasureTombstones(owner).find((row) => row.ledgerId === "pending");
      expect(entry?.memoryIds?.slice().sort()).toEqual([memory, "memory_pending"].sort());
      expect(entry?.envelopeIds).toEqual(["env_pending"]);
    });
  }));

test("a library that cannot be brought along stays exactly as it was", async () => {
  const reasons: Record<string, string> = {
    "an invalid erasure record":
      "INSERT INTO deletion_ledger(id, scope, requested_at) VALUES ('bad', 'research/global', 1)",
    'rows in "participant"':
      "INSERT INTO participant(id, scope, display_name, created_at) VALUES ('p', 'research/global', 'Someone', 0)",
    // Only found once every row was copied.
    'broken references in "span"': "DELETE FROM item WHERE branch_status = 'superseded_branch'",
    "uses schema 9": "UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'",
  };
  for (const [reason, change] of Object.entries(reasons)) {
    await withOldLibrary(async (dir) => {
      const path = join(dir, "studio.db");
      withFile(path, (db) => db.exec(`PRAGMA foreign_keys = OFF; ${change}`));
      const before = contentsOf(path);
      await expect(openLibrary(dir, () => {})).rejects.toThrow(reason);
      expect(contentsOf(path)).toBe(before);
      expect(readdirSync(dir).filter((name) => /bak|tmp/.test(name))).toEqual([]);
    });
  }
});

test("parts of a private key that 0.11 left in passages and names do not come along", () =>
  withOldLibrary(async (dir) => {
    const [first, second] = [
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
      "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
    ];
    const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyz0123";
    withFile(join(dir, "studio.db"), (db) => {
      const triggers = rows(
        db,
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('item', 'span')",
      );
      for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
      const item = "(SELECT current_item_id FROM artifact WHERE title = 'Checkpoint do WAL')";
      db.prepare(`UPDATE item SET text = ? WHERE id = ${item}`).run(
        "Antes\n[REDACTED:private_key]\nDepois",
      );
      db.prepare(`UPDATE span SET text = ?, section_path = ? WHERE item_id = ${item}`).run(
        `Antes\n${first}\n${second}\nDepois`,
        `Chave ${token}`,
      );
    });
    await openLibrary(dir, ({ hub }) => {
      const source = hub.listArtifacts(owner).find(({ title }) => title === "Checkpoint do WAL");
      const { artifactId, spanId } = passageOf(hub, owner, source?.id ?? "");
      const [span] = hub.zoomArtifactOrSpan(owner, { artifactId, spanId }).spans;
      expect(span?.text).toBe("Antes\n[REDACTED:secret]\nDepois");
      expect(span?.sectionPath).toBe("Chave [REDACTED:github_token]");
      expect(hub.search(owner, { query: first.toLowerCase() }).hits).toEqual([]);
    });
    const file = readFileSync(join(dir, "studio.db"), "latin1");
    for (const secret of [first, second, token]) {
      expect(file.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  }));
