import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { capture, principal, withLibrary } from "../test/support.js";

const owner = principal("benchmark", ["research/global"]);
const cpuMs = (start: NodeJS.CpuUsage) => {
  const elapsed = process.cpuUsage(start);
  return (elapsed.user + elapsed.system) / 1000;
};

await withLibrary(({ hub, studioDb }) => {
  const start = process.cpuUsage();
  for (let source = 0; source < 200; source++) {
    const passages = Array.from({ length: 25 }, (_, index) => ({
      contextHeader: `Fonte ${source}`,
      text:
        `Fonte ${source} trecho ${index}. Pesquisa sobre recuperação de informação. ` +
        (index === 0 && source % 20 === 0 ? "ornitorrinco" : "biblioteca"),
    }));
    const text = passages.map((p) => p.text).join("\n");
    capture(hub, owner, String(source), text, {
      items: [{ itemKind: "web_article", text, passages }],
    });
  }
  const captureMs = cpuMs(start) / 200;
  assert.equal(studioDb.db.prepare("SELECT count(*) AS n FROM span").get()?.["n"], 5000);
  assert.deepEqual(studioDb.walCheckpointTruncate(), [0, 0, 0]);
  console.log({ captureMs, dbBytes: statSync(studioDb.dbPath).size });
  for (const query of ["inexistentezz", "ornitorrinco", "biblioteca"]) {
    const samples: number[] = [];
    for (let i = 0; i < 11; i++) {
      const before = process.cpuUsage();
      const { hits } = hub.search(owner, { query, limit: 10 });
      const ms = cpuMs(before);
      assert.equal(hits.length, query === "inexistentezz" ? 0 : 10);
      if (i !== 0) samples.push(ms);
    }
    samples.sort((a, b) => a - b);
    console.log({ query, medianCpuMs: (Number(samples[4]) + Number(samples[5])) / 2 });
  }
});
