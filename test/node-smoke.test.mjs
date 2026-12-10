import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openStudioDatabase, runStudioEvalSuite, StudioHub } from "../dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(root, "dist", "cli", "main.js");

function runCli(args) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_OPTIONS;
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: cleanEnv,
    encoding: "utf8",
  });
}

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
      const hub = new StudioHub({ studioDb });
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
      const evalReport = await runStudioEvalSuite(hub, owner);
      assert.equal(evalReport.totalQuestions, 40);
      assert.ok(evalReport.bm25Accuracy > evalReport.grepAccuracy);
      assert.equal(evalReport.camelInjectionsExecuted, 0);
    } finally {
      await studioDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
