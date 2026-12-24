import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createStudioHub, openStudioDatabase } from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(root, "dist", "cli", "main.js");

test("version and help identify the built CLI without opening a store", (t) => {
  const home = mkdtempSync(join(tmpdir(), "studio-info-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const opts = { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8" };
  delete opts.env.RELEMBRA_STUDIO_DB;
  delete opts.env.RELEMBRA_STUDIO_VAULT;
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const arg of ["--help", "--version", "-v"]) {
    const result = spawnSync(process.execPath, [cliPath, arg], opts);
    assert.equal(result.status, 0, result.stderr);
    if (arg === "--help") assert.ok(result.stdout.includes(`Studio v${version}`));
    else assert.equal(result.stdout.trim(), version);
    assert.equal(existsSync(join(home, ".relembra-studio")), false);
  }
});

test("unknown commands and missing operands cannot initialize SQLite or the vault", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "test.db");
  const vault = join(dir, "vault");
  const paths = ["--db", db, "--vault", vault];
  for (const args of [
    ["typo"],
    ["org", "team", "typo"],
    ["org", "team", "join", "--team", "alpha"],
    ["org", "grant", "--scope", "local", "--access", "read"],
    ["org", "revoke", "--scope", "local"],
    ["org", "member", "add"],
    ["org", "access", "--member", "   "],
    ["org", "grants", "--member", ""],
    ["org", "grants", "--team", "  "],
    ["org", "token", "issue", "--member", "alpha", "--ttl-days", "0"],
    ["org", "events", "--limit", "invalid"],
    ["search"],
    ["search", "  "],
    ["brief"],
    ["brief", " "],
    ["purge"],
    ["purge", " "],
    ["erasures", "export"],
    ["erasures", "replay"],
    ["refresh"],
    ["refresh", " "],
    ["add"],
    ["add", "--why", "Missing capture source"],
    ["add", "--text", "sample", "--why", "   "],
    ["add", "--text", "sample", "--why-saved", "too short"],
  ]) {
    const result = spawnSync(process.execPath, [cliPath, ...args, ...paths], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(existsSync(db), false, args.join(" "));
    assert.equal(existsSync(vault), false, args.join(" "));
    assert.match(result.stderr, /Unknown|required|requires|must be|must contain/);
  }
  assert.equal(JSON.parse(runCli(["init", ...paths, "--json"])).ok, true);
  assert.equal(existsSync(db), true);
  assert.equal(existsSync(vault), true);
  assert.deepEqual(JSON.parse(runCli(["org", "team", "list", ...paths])).teams, []);
});

function runCli(args) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_OPTIONS;
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    encoding: "utf8",
  });
}

test("built CLI replays a private erasure archive once on a restored database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "studio.db");
  const archive = join(dir, "erasures.json");
  const paths = ["--db", db, "--vault", join(dir, "vault")];
  const cli = (...args) => JSON.parse(runCli([...args, ...paths]));
  cli("add", "--text", "zqrestore sample", "--why", "Verify recovery after restoring a backup");
  const id = cli("search", "zqrestore").hits[0].artifactId;
  const backup = readFileSync(db);
  const { plan } = cli("purge", id);
  assert.equal(cli("purge", id, "--confirm", plan.confirmToken).mode, "purged");
  assert.equal(cli("erasures", "export", "--out", archive).count, 1);
  const exported = JSON.parse(readFileSync(archive, "utf8"));
  exported.tombstones.push({
    ...exported.tombstones[0],
    scope: "project/later",
    ledgerId: "later",
    artifactId: "later-source",
    envelopeIds: [],
    memoryIds: [],
  });
  writeFileSync(archive, JSON.stringify(exported));
  writeFileSync(db, backup);
  assert.equal(cli("search", "zqrestore").hits.length, 1);
  const replay = ["erasures", "replay", "--file", archive, "--confirm", "REPLAY"];
  const missing = join(dir, "wrong-vault");
  const refused = spawnSync(process.execPath, [cliPath, ...replay, "--db", db, "--vault", missing]);
  assert.equal(refused.status, 1);
  assert.equal(existsSync(missing), false);
  const first = cli(...replay);
  assert.equal(first.adopted, 1);
  assert.equal(first.skippedAbsentScope, 1);
  assert.equal(cli(...replay).adopted, 0);
  assert.equal(cli("search", "zqrestore").hits.length, 0);
  writeFileSync(archive, JSON.stringify({ version: 1, tombstones: [{}] }));
  const invalid = spawnSync(process.execPath, [cliPath, ...replay, ...paths], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Arquivo de apagamentos inválido/);
});

test("Node v26 runtime smoke: dist library APIs & CLI subcommands execute cleanly", {
  timeout: 20_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "rst-node-"));
  const dbPath = join(dir, "studio.db");
  const vaultDir = join(dir, "vault");
  try {
    const mcpCfg = JSON.parse(runCli(["mcp-config", "--db", dbPath, "--port", "4399"]));
    assert.ok(mcpCfg.mcpServers["relembra-studio-stdio"]);
    assert.ok(mcpCfg.mcpServers["relembra-studio-http"]);

    const initOut = JSON.parse(runCli(["init", "--db", dbPath, "--vault", vaultDir, "--json"]));
    assert.equal(initOut.ok, true);
    assert.equal(initOut.integrity.dbOk, true);
    assert.equal(initOut.integrity.ftsOk, true);

    const addOut = JSON.parse(
      runCli([
        "add",
        "--db",
        dbPath,
        "--vault",
        vaultDir,
        "--title",
        "Node Smoke Note",
        "--text",
        "Node 26 native sqlite module executes Relembra Studio cleanly.",
        "--why",
        "Verify Node runtime CLI capture integration end-to-end",
      ]),
    );
    assert.equal(addOut.job.state, "completed");

    const searchOut = JSON.parse(
      runCli(["search", "sqlite module", "--db", dbPath, "--vault", vaultDir]),
    );
    assert.equal(searchOut.abstained, false);
    assert.ok(searchOut.hits.length >= 1);

    const docOut = JSON.parse(runCli(["doctor", "--db", dbPath, "--vault", vaultDir]));
    assert.equal(docOut.ok, true);

    // Direct library import check from dist/index.js in Node
    const studioDb = openStudioDatabase({ dbPath, vaultDir });
    try {
      const hub = createStudioHub({ studioDb });
      const owner = {
        id: "node-owner",
        readable: ["research/global"],
        writable: ["research/global"],
        promotable: ["research/global"],
        owned: ["research/global"],
        pinnable: ["research/global"],
        trustCeiling: "owner",
        cleanRoomMode: "standard",
        actorKind: "human",
        provenance: { agent: "node", harness: "smoke", model: "local", host: "m5" },
      };
      const found = await hub.search(owner, { query: "sqlite module" });
      assert.equal(found.hits[0].title, "Node Smoke Note");
    } finally {
      await studioDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed initialization releases both SQLite handles", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "studio-open-"));
  const options = { dbPath: join(root, "test.db"), vaultDir: join(root, "vault") };
  try {
    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
    function checkClosed() {
      const handles = new Set(prepare.mock.calls.map((call) => call.this));
      assert.ok(handles.size >= 2);
      assert.equal([...handles].filter((db) => db.isOpen).length, 0);
    }
    const initial = openStudioDatabase(options);
    initial.db.exec("UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'");
    await initial.close();
    checkClosed();
    prepare.mock.resetCalls();
    assert.throws(() => openStudioDatabase(options), /uses schema 9/);
    await new Promise((resolve) => setImmediate(resolve));
    checkClosed();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("init and doctor report a failed index check to both JSON and shell callers", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-check-"));
  const dbPath = join(root, "test.db");
  const vaultDir = join(root, "vault");
  try {
    const args = ["--db", dbPath, "--vault", vaultDir, "--json"];
    for (const cmd of ["init", "doctor"]) assert.equal(JSON.parse(runCli([cmd, ...args])).ok, true);
    const initial = openStudioDatabase({ dbPath, vaultDir });
    initial.db.exec("DROP TABLE span_fts");
    await initial.close();
    for (const cmd of ["doctor", "init"]) {
      const result = spawnSync(process.execPath, [cliPath, cmd, ...args], { encoding: "utf8" });
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.integrity.ftsOk, false);
      assert.equal(parsed.ok, false);
      assert.equal(result.status, 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI upgrades an earlier library and only repeats the requests it can compare", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "test.db");
  const readJobs = (change = "") => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(change);
      return db.prepare("SELECT * FROM ingest_job ORDER BY rowid").all();
    } finally {
      db.close();
    }
  };
  const fixture = readFileSync(join(root, "test/fixtures/library-schema-3.db.gz"));
  writeFileSync(dbPath, gunzipSync(fixture), { mode: 0o600 });
  // Releases before 0.6.0 did not have this column.
  const before = readJobs("ALTER TABLE ingest_job DROP COLUMN request_hash");
  const early = before.find((job) => job.principal_id === "owner" && job.state === "completed");

  const add = (opId) =>
    spawnSync(
      process.execPath,
      [
        ...[cliPath, "add", "--db", dbPath, "--vault", join(dir, "vault"), "--op-id", opId],
        ...["--text", "Synthetic note", "--why", "Test the upgrade of an earlier library"],
      ],
      { encoding: "utf8", env: { ...process.env, USER: "owner" } },
    );
  const retry = add(early.op_id);
  assert.equal(retry.status, 1);
  assert.equal(retry.stdout, "");
  const [created, repeated] = [add("new"), add("new")].map(({ stdout }) => JSON.parse(stdout));
  assert.equal(created.job.state, "completed");
  assert.equal(created.job.taskId, repeated.job.taskId);

  const after = readJobs();
  const added = after.pop();
  assert.deepEqual(
    after.map((job) => [job.task_id, job.state, job.request_hash]),
    before.map((job) => [job.task_id, job.state, null]),
  );
  assert.equal(added.task_id, created.job.taskId);
  assert.match(added.request_hash, /^[a-f0-9]{64}$/);
});
