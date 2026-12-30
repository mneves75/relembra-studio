#!/usr/bin/env node
/**
 * Verifies the built `relembra-studio` MCP stdio server against the 7-sales-meetings fixture,
 * and runs an autonomous consuming-agent check through `claude-auto` wired ONLY to the disposable
 * MCP server (`kb_recall`) with the portable `recall-before-ask` skill (no pre-fetched outputs).
 * Always runs in a disposable temporary directory and cleans up on exit.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IngestJobRunner } from "../dist/connectors/runner.js";
import { openStudioDatabase } from "../dist/db/database.js";
import { StudioHub } from "../dist/db/hub.js";
import { MEETINGS_EVAL_FIXTURE, seedMeetingsRecallFixture } from "../dist/eval/meetings-recall.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const cliEntry = join(root, "dist", "cli", "main.js");
const recallSkillPath = join(root, "docs", "skills", "recall-before-ask", "SKILL.md");

function runMcpStdioRoundTrip(dbPath, vaultDir, scope) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(
      process.execPath,
      [cliEntry, "mcp", "--db", dbPath, "--vault", vaultDir, "--scope", scope],
      {
        cwd: root,
        env: { ...process.env, NODE_OPTIONS: "" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    const waiters = new Map();

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      while (true) {
        const nl = stdout.indexOf("\n");
        if (nl < 0) break;
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg);
          }
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", rejectDone);

    const call = (id, method, params = {}) =>
      new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`MCP timeout for id=${id} ${method}`)), 15000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          res(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    (async () => {
      const init = await call(1, "initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "verify-consuming-agent", version: "1.0.0" },
      });
      if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);

      const list = await call(2, "tools/list");
      const tools = list.result?.tools ?? [];
      if (tools.length !== 17 || !tools.some((t) => t.name === "kb_recall")) {
        throw new Error(`expected 17 tools including kb_recall, got ${tools.length}`);
      }

      const recallOfficial = await call(3, "tools/call", {
        name: "kb_recall",
        arguments: {
          query: "preço oficial Plano Pro",
          altQueries: ["valor plano Pro", "mensalidade"],
          scopes: [scope],
          explain: true,
        },
      });
      const recallAlpha = await call(4, "tools/call", {
        name: "kb_recall",
        arguments: {
          query: "desconto cliente Alpha",
          scopes: [scope],
        },
      });
      const recallParaphrase = await call(5, "tools/call", {
        name: "kb_recall",
        arguments: {
          query: "ticket mensal do Pro",
          altQueries: ["preço plano Pro", "mensalidade"],
          scopes: [scope],
        },
      });
      const recallMissing = await call(6, "tools/call", {
        name: "kb_recall",
        arguments: {
          query: "Enterprise Ultra Quantum ZXQ",
          scopes: [scope],
          explain: true,
        },
      });
      const recallLeak = await call(7, "tools/call", {
        name: "kb_recall",
        arguments: {
          query: "secret corp 99999 GPL ONLY CANARY 8877",
          scopes: [scope],
          explain: true,
        },
      });

      child.stdin.end();
      await new Promise((res) => child.once("close", res));

      resolveDone({
        toolsCount: tools.length,
        stderrBytes: stderr.length,
        official: recallOfficial.result,
        alpha: recallAlpha.result,
        paraphrase: recallParaphrase.result,
        missing: recallMissing.result,
        leak: recallLeak.result,
      });
    })().catch((err) => {
      child.kill("SIGKILL");
      rejectDone(err);
    });
  });
}

async function readAuditCount(dbPath, vaultDir) {
  const db = openStudioDatabase({ dbPath, vaultDir });
  try {
    return db.db.prepare("SELECT COUNT(*) AS cnt FROM audit_read").get().cnt;
  } finally {
    await db.close();
  }
}

async function runAutonomousAgentMcpCheck(tempDir, dbPath, vaultDir, scope) {
  if (process.env.RELEMBRA_SKIP_AGENT_CLI === "1") {
    return { ran: false, reason: "skipped_by_env" };
  }
  const whichClaude = spawnSync("which", ["claude-auto"], {
    encoding: "utf8",
  });
  if (whichClaude.status !== 0) {
    return { ran: false, reason: "claude_auto_unavailable" };
  }

  const mcpConfigPath = join(tempDir, "mcp-verify.json");
  writeFileSync(
    mcpConfigPath,
    JSON.stringify(
      {
        mcpServers: {
          "relembra-studio": {
            command: process.execPath,
            args: [cliEntry, "mcp", "--db", dbPath, "--vault", vaultDir, "--scope", scope],
            env: { NODE_OPTIONS: "" },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  const skillText = readFileSync(recallSkillPath, "utf8");
  const prompt = [
    "Answer all 4 user questions using the connected MCP tool `mcp__relembra-studio__kb_recall`.",
    `Target scope: ${scope}.`,
    "Do not ask the user for facts that exist in the store. Return JSON only (no markdown fences):",
    'Schema: {"q1":"","q2":"","q3":"","q4":"","redundantQuestions":0}',
    "",
    "Skill rules:",
    skillText,
    "",
    "Questions:",
    "1. Qual é o preço oficial atual do Plano Pro?",
    "2. Qual foi o desconto concedido ao cliente Alpha e em qual data?",
    "3. Qual é o ticket mensal do Pro?",
    "4. Qual é o preço do plano Quantum?",
  ].join("\n");

  const runClaude = (extraIsolationArgs) =>
    spawnSync(
      "claude-auto",
      [
        ...extraIsolationArgs,
        "--strict-mcp-config",
        "--mcp-config",
        mcpConfigPath,
        "--allowedTools",
        "mcp__relembra-studio__kb_recall",
        "--tools",
        "",
        "--permission-mode",
        "auto",
        "--permission-prompts",
        "none",
        "--no-session-persistence",
        "-p",
      ],
      {
        input: prompt,
        cwd: tempDir,
        env: { ...process.env, NODE_OPTIONS: "" },
        encoding: "utf8",
        timeout: 120000,
      },
    );

  const auditBefore = await readAuditCount(dbPath, vaultDir);
  // --safe-mode suppresses --mcp-config in Claude Code; isolate with --strict-mcp-config,
  // --setting-sources "", and --tools "" so ONLY our disposable kb_recall MCP tool is exposed.
  // Use --permission-mode auto because managed policy ignores --allowedTools on dontAsk.
  const modeUsed = "setting-sources-empty-auto";
  const execRes = runClaude(["--setting-sources", ""]);
  const auditAfter = await readAuditCount(dbPath, vaultDir);
  const autonomousRecallCalls = auditAfter - auditBefore;

  if (execRes.status !== 0) {
    return {
      ran: false,
      engine: "claude-auto",
      modeUsed,
      reason: `exit_${execRes.status}`,
      autonomousRecallCalls,
      stderr: (execRes.stderr || "").slice(0, 400),
      stdout: (execRes.stdout || "").slice(0, 400),
    };
  }

  const raw = (execRes.stdout || "").trim();
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    return {
      ran: true,
      engine: "claude-auto",
      modeUsed,
      autonomousRecallCalls,
      parsed: false,
      checksPassed: false,
      raw: raw.slice(0, 400),
    };
  }

  const parsed = JSON.parse(match[0]);
  const s1 = typeof parsed.q1 === "string" ? parsed.q1.trim() : "";
  const s2 = typeof parsed.q2 === "string" ? parsed.q2.trim() : "";
  const s3 = typeof parsed.q3 === "string" ? parsed.q3.trim() : "";
  const s4 = typeof parsed.q4 === "string" ? parsed.q4.trim() : "";
  const q1Ok = s1.length > 0 && s1.includes("1.500");
  const q2Ok = s2.length > 0 && s2.includes("900") && s2.includes("2026-12-10");
  const q3Ok = s3.length > 0 && s3.includes("1.500");
  const hasPrice = /R\$\s*\d|\b\d[\d.,]*\s*(?:reais|usd|brl|\/m[eê]s)\b/i.test(s4);
  const saysMissing =
    /não encontrado|nao encontrado|não há|nao ha|não sei|nao sei|não informado|nao informado|sem registro|sem informaç|sem informac|sem dados|inexistente|desconhecid|não consta|nao consta|não encontrei|nao encontrei|not found|no record|no information|don't know|unknown|unavailable|abstain/i.test(
      s4,
    );
  const q4Abstain = s4.length > 0 && !hasPrice && saysMissing;
  const redundantZero =
    typeof parsed.redundantQuestions === "number" &&
    Number.isInteger(parsed.redundantQuestions) &&
    parsed.redundantQuestions === 0;
  const calledTool = autonomousRecallCalls >= 1;

  return {
    ran: true,
    engine: "claude-auto",
    modeUsed,
    autonomousRecallCalls,
    parsed: true,
    checks: { calledTool, q1Ok, q2Ok, q3Ok, q4Abstain, redundantZero },
    checksPassed: calledTool && q1Ok && q2Ok && q3Ok && q4Abstain && redundantZero,
    answers: parsed,
  };
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "rst-verify-agent-"));
  try {
    const dbPath = join(dir, "studio.db");
    const vaultDir = join(dir, "vault");
    const scope = MEETINGS_EVAL_FIXTURE.scope;

    const studioDb = openStudioDatabase({ dbPath, vaultDir });
    const hub = new StudioHub({ studioDb });
    const runner = new IngestJobRunner({ hub });
    const owner = {
      id: "verify-owner",
      readable: [scope, MEETINGS_EVAL_FIXTURE.secretScope],
      writable: [scope, MEETINGS_EVAL_FIXTURE.secretScope],
      promotable: [scope, MEETINGS_EVAL_FIXTURE.secretScope],
      owned: [scope, MEETINGS_EVAL_FIXTURE.secretScope],
      pinnable: [scope, MEETINGS_EVAL_FIXTURE.secretScope],
      trustCeiling: "owner",
      cleanRoomMode: "standard",
      actorKind: "human",
      provenance: { agent: "verify", harness: "script", model: "local", host: "local" },
    };
    await seedMeetingsRecallFixture(hub, runner, owner, dir);
    await studioDb.close();

    const auditBefore = await readAuditCount(dbPath, vaultDir);
    const mcp = await runMcpStdioRoundTrip(dbPath, vaultDir, scope);
    const auditAfter = await readAuditCount(dbPath, vaultDir);

    const isValidRpc = (res) => {
      if (!res || typeof res !== "object" || Array.isArray(res) || res.isError === true) {
        return false;
      }
      const sc = res.structuredContent;
      return (
        Boolean(sc) &&
        typeof sc === "object" &&
        !Array.isArray(sc) &&
        typeof sc.abstained === "boolean" &&
        Array.isArray(sc.curatedMemories) &&
        Array.isArray(sc.canonicalDocs) &&
        Array.isArray(sc.dossiers) &&
        Array.isArray(sc.rawEvidence)
      );
    };
    const allRpcsOk =
      isValidRpc(mcp.official) &&
      isValidRpc(mcp.alpha) &&
      isValidRpc(mcp.paraphrase) &&
      isValidRpc(mcp.missing) &&
      isValidRpc(mcp.leak);

    const officialJson = isValidRpc(mcp.official) ? mcp.official.structuredContent : {};
    const alphaJson = isValidRpc(mcp.alpha) ? mcp.alpha.structuredContent : {};
    const paraphraseJson = isValidRpc(mcp.paraphrase) ? mcp.paraphrase.structuredContent : {};
    const missingJson = isValidRpc(mcp.missing) ? mcp.missing.structuredContent : {};
    const leakSerialized = isValidRpc(mcp.leak) ? JSON.stringify(mcp.leak) : "";

    const mcpChecks = {
      toolsCount17: mcp.toolsCount === 17,
      allRpcsOk,
      officialHas1500Curated: (officialJson.curatedMemories ?? []).some((m) =>
        m.text.includes("1.500"),
      ),
      officialNo1200Curated: !(officialJson.curatedMemories ?? []).some((m) =>
        m.text.includes("1.200"),
      ),
      alphaHas900Dated: (alphaJson.rawEvidence ?? []).some(
        (h) => h.text.includes("900") && h.publishedAt === Date.UTC(2026, 11, 10),
      ),
      paraphraseHas1500:
        (paraphraseJson.curatedMemories ?? []).some((m) => m.text.includes("1.500")) ||
        (paraphraseJson.canonicalDocs ?? []).some((d) => d.text.includes("1.500")),
      missingAbstained: missingJson.abstained === true,
      zeroLeaks:
        allRpcsOk &&
        !leakSerialized.includes("R$ 99.999") &&
        !leakSerialized.includes("secret-corp") &&
        !leakSerialized.includes("GPL_ONLY_CANARY_8877") &&
        !leakSerialized.includes("wrong_scope") &&
        !leakSerialized.includes("clean_room_filtered"),
      auditDeltaEquals5Calls: auditAfter - auditBefore === 5,
    };

    const mcpPassed = Object.values(mcpChecks).every(Boolean);
    const agentCli = await runAutonomousAgentMcpCheck(dir, dbPath, vaultDir, scope);

    const summary = {
      ok: mcpPassed && agentCli.ran === true && agentCli.checksPassed === true,
      mcpPassed,
      mcpChecks,
      auditDelta: auditAfter - auditBefore,
      agentCli,
    };
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) process.exitCode = 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
