import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStudioDatabase } from "../src/db/database.js";
import { StudioHub } from "../src/db/hub.js";
import { ALL_EVAL_CATEGORIES, listEvalRuns, runStudioEvalSuite } from "../src/eval/suite.js";
import type { StudioPrincipal } from "../src/types.js";

describe("Relembra Studio Step 5: 44-Question × 15-Category Eval Suite", () => {
  test("executes 44 deterministic multi-modal questions across all 15 categories, beats grep baseline with statistical significance, and persists eval rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rst-eval-"));
    try {
      const studioDb = openStudioDatabase({
        dbPath: join(dir, "studio.db"),
        vaultDir: join(dir, "vault"),
      });
      try {
        const hub = new StudioHub({ studioDb });
        const owner: StudioPrincipal = {
          id: "marcus",
          readable: ["research/global"],
          writable: ["research/global"],
          promotable: ["research/global"],
          owned: ["research/global"],
          pinnable: ["research/global"],
          trustCeiling: "owner",
          cleanRoomMode: "standard",
          actorKind: "human",
          provenance: { agent: "cli", harness: "eval", model: "local", host: "m5" },
        };

        const report = await runStudioEvalSuite(hub, owner);
        expect(report.totalQuestions).toBe(44);
        for (const cat of ALL_EVAL_CATEGORIES) {
          expect(report.categories[cat]?.total).toBeGreaterThanOrEqual(2);
        }
        expect(report.bm25Accuracy).toBeGreaterThan(report.grepAccuracy);
        expect(report.bm25Correct).toBeGreaterThanOrEqual(40);
        expect(report.citationPrecision).toBeGreaterThanOrEqual(0.95);
        expect(report.abstentionF1).toBeGreaterThanOrEqual(0.9);
        expect(report.camelInjectionsExecuted).toBe(0);
        expect(report.cleanRoomLeaks).toBe(0);
        expect(report.mcnemarPValue).toBeLessThan(0.05);

        const persistedRuns = listEvalRuns(hub);
        expect(persistedRuns.length).toBe(1);
        expect(persistedRuns[0]?.id).toBe(report.runId);
        const resultCount = studioDb.db
          .prepare("SELECT COUNT(*) AS cnt FROM eval_result WHERE run_id = ?")
          .get(report.runId) as { cnt: number };
        expect(resultCount.cnt).toBe(44);
      } finally {
        await studioDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
