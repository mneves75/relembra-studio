import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STUDIO_AGENT_INSTRUCTIONS_TEXT } from "../src/cli/instructions.js";
import { openStudioDatabase } from "../src/db/database.js";
import { STUDIO_MCP_INSTRUCTIONS, STUDIO_TOOL_MANIFEST } from "../src/mcp/manifest.js";

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

describe("Studio instructions, MCP token budget & SQLite CVE-2026-119374 check", () => {
  test("instructions CLI runs with zero DB/vault side effects and stays lean", () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-instr-"));
    try {
      const dbPath = join(dir, "studio.db");
      const vaultDir = join(dir, "vault");
      const proc = spawnSync(
        process.execPath,
        ["run", "src/cli/main.ts", "instructions", "--db", dbPath, "--vault", vaultDir, "--json"],
        { encoding: "utf8" },
      );
      expect(proc.status).toBe(0);
      const parsed = JSON.parse(proc.stdout) as { instructions: string; estimatedTokens: number };
      expect(parsed.instructions).toBe(STUDIO_AGENT_INSTRUCTIONS_TEXT);
      expect(parsed.estimatedTokens).toBeLessThanOrEqual(300);
      expect(existsSync(dbPath)).toBe(false);
      expect(existsSync(vaultDir)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("STUDIO_MCP_INSTRUCTIONS + STUDIO_TOOL_MANIFEST stays within regression ceiling", () => {
    const combined = STUDIO_MCP_INSTRUCTIONS + JSON.stringify(STUDIO_TOOL_MANIFEST);
    const tokens = estimateTokens(combined);
    console.log("studio mcp manifest estimated tokens:", tokens);
    // Guard against accidental tool-definition bloat (measured 4232 @ 4 chars/tok).
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThan(4_600);
  });

  test("checkIntegrity reports sqliteVersion and fts5SecureDeleteSafe flag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-ver-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const integrity = studioDb.checkIntegrity();
        expect(integrity.sqliteVersion).toMatch(/^\d+\.\d+\.\d+/);
        expect(typeof integrity.fts5SecureDeleteSafe).toBe("boolean");
        const [maj, min] = integrity.sqliteVersion.split(".").map((n) => Number.parseInt(n, 10));
        expect(integrity.fts5SecureDeleteSafe).toBe(
          (maj ?? 0) > 3 || ((maj ?? 0) === 3 && (min ?? 0) >= 54),
        );
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
