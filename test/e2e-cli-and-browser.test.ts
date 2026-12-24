import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openStudioDatabase } from "../src/db/database.js";
import { createStudioHub } from "../src/db/hub.js";
import { generateCsprngToken } from "../src/security/policy.js";
import type { StudioPrincipal } from "../src/types.js";
import { STUDIO_VERSION } from "../src/version.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distCli = join(root, "dist", "cli", "main.js");
const nodeBin = process.execPath.endsWith("bun") ? "node" : process.execPath;

function cleanNodeEnv() {
  const env = { ...process.env };
  delete env["NODE_OPTIONS"];
  return env;
}

describe("Relembra Studio Step 6: Built CLI MCP Stdio & Live HTTP/UI E2E", () => {
  test("real spawned dist/cli/main.js mcp handles stdio MCP 2026-07-28 + HTTP serve hosts UI & APIs", async () => {
    expect(existsSync(distCli)).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "rst-e2e-"));
    const dbPath = join(dir, "studio.db");
    const vaultDir = join(dir, "vault");
    try {
      // 1. Real subprocess stdio MCP
      const mcpChild = spawn(
        nodeBin,
        [distCli, "mcp", "--db", dbPath, "--vault", vaultDir, "--owner"],
        { cwd: root, env: cleanNodeEnv(), stdio: ["pipe", "pipe", "pipe"] },
      );

      let stdoutBuf = "";
      const responses = new Map<number, Record<string, unknown>>();
      mcpChild.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        for (;;) {
          const nl = stdoutBuf.indexOf("\n");
          if (nl === -1) break;
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!line) continue;
          const obj = JSON.parse(line) as { id?: number } & Record<string, unknown>;
          if (typeof obj.id === "number") responses.set(obj.id, obj);
        }
      });

      const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
        mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        for (let i = 0; i < 600; i++) {
          const found = responses.get(id);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for stdio RPC id=${id} method=${method}`);
      };

      try {
        const init = await rpc(1, "initialize");
        expect((init["result"] as { protocolVersion: string }).protocolVersion).toBe("2026-07-28");
        expect((init["result"] as { serverInfo?: { version?: string } }).serverInfo?.version).toBe(
          STUDIO_VERSION,
        );
        const pkgJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
          version: string;
        };
        expect(pkgJson.version).toBe(STUDIO_VERSION);

        const ingest = await rpc(2, "tools/call", {
          name: "kb_ingest",
          arguments: {
            scope: "research/global",
            opId: "e2e-note-1",
            modality: "agent_note",
            title: "Subprocess MCP Check",
            text: "Relembra Studio E2E verified via real child stdio process.",
            whySaved: "End-to-end stdio subprocess persistence verification",
          },
        });
        expect((ingest["result"] as { isError?: boolean }).isError).toBeUndefined();

        const search = await rpc(3, "tools/call", {
          name: "kb_search",
          arguments: { query: "subprocess verified" },
        });
        expect((search["result"] as { content: { text: string }[] }).content[0]?.text).toContain(
          "Subprocess MCP Check",
        );
      } finally {
        mcpChild.stdin.end();
        await new Promise<void>((resolveExit) => {
          mcpChild.once("exit", () => resolveExit());
          setTimeout(() => {
            mcpChild.kill("SIGTERM");
            resolveExit();
          }, 800);
        });
      }

      // Seed pre-existing Layer 3 relembra memories across "global" and a custom scope ("project/alpha")
      const seedDb = openStudioDatabase({ dbPath, vaultDir });
      try {
        const seedHub = createStudioHub({ studioDb: seedDb });
        const seedPrincipal: StudioPrincipal = {
          id: "seed-owner",
          readable: ["global", "project/alpha"],
          writable: ["global", "project/alpha"],
          promotable: ["global", "project/alpha"],
          owned: ["global", "project/alpha"],
          pinnable: ["global", "project/alpha"],
          trustCeiling: "owner",
          cleanRoomMode: "standard",
          actorKind: "human",
          provenance: { agent: "cli", harness: "e2e", model: "local", host: "localhost" },
        };
        await seedHub.relembra.note(seedPrincipal, {
          scope: "global",
          text: "Global memory sentinel Alpha99 for Studio compatibility check.",
          opId: "seed-global-1",
          provenance: seedPrincipal.provenance,
        });
        await seedHub.relembra.note(seedPrincipal, {
          scope: "project/alpha",
          text: "Project alpha memory sentinel Beta88 stored natively in relembra.",
          opId: "seed-alpha-1",
          provenance: seedPrincipal.provenance,
        });
      } finally {
        await seedDb.close();
      }

      // 2. Real subprocess HTTP server + UI + live API/Eval roundtrip
      const token = generateCsprngToken();
      const agentToken = generateCsprngToken();
      const testPort = 43800 + Math.floor(Math.random() * 1000);
      const httpChild = spawn(
        nodeBin,
        [
          distCli,
          "serve",
          "--db",
          dbPath,
          "--vault",
          vaultDir,
          "--port",
          String(testPort),
          "--token",
          token,
          "--agent-token",
          agentToken,
        ],
        { cwd: root, env: cleanNodeEnv(), stdio: ["ignore", "pipe", "pipe"] },
      );

      try {
        let ready = false;
        const baseUrl = `http://127.0.0.1:${testPort}`;
        for (let i = 0; i < 400; i++) {
          try {
            const h = await fetch(`${baseUrl}/api/health`);
            if (h.ok) {
              ready = true;
              break;
            }
          } catch {
            await new Promise((r) => setTimeout(r, 40));
          }
        }
        expect(ready).toBe(true);

        const htmlRes = await fetch(`${baseUrl}/`);
        expect(htmlRes.status).toBe(200);
        const policy = htmlRes.headers.get("content-security-policy") ?? "";
        const htmlText = await htmlRes.text();
        // The built page is self-contained, and only its own inline blocks may run.
        const inline = [...htmlText.matchAll(/<(script|style)[^>]*>([\s\S]*?)<\/\1>/g)];
        expect(inline.length).toBeGreaterThanOrEqual(3);
        for (const [, , text = ""] of inline)
          expect(policy).toContain(
            `'sha256-${createHash("sha256").update(text).digest("base64")}'`,
          );
        expect(policy).not.toContain("unsafe-inline");
        expect(htmlText).toContain('<meta name="color-scheme" content="light dark"/>');
        expect(htmlText).toContain('role="tablist"');

        expect((await fetch(`${baseUrl}/panels.js`)).status).toBe(200);

        const artRes = await fetch(`${baseUrl}/api/artifacts`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(artRes.status).toBe(200);
        const artJson = (await artRes.json()) as { artifacts: { title: string }[] };
        expect(artJson.artifacts.some((a) => a.title === "Subprocess MCP Check")).toBe(true);

        // Verify automatic owner scope discovery for pre-existing relembra memories vs strict agent scope isolation
        const meRes = await fetch(`${baseUrl}/api/me`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(meRes.status).toBe(200);
        const meJson = (await meRes.json()) as { readable: string[] };
        expect(meJson.readable).toContain("global");
        expect(meJson.readable).toContain("project/alpha");
        expect(meJson.readable).toContain("research/global");

        const agentMeRes = await fetch(`${baseUrl}/api/me`, {
          headers: { Authorization: `Bearer ${agentToken}` },
        });
        expect(agentMeRes.status).toBe(200);
        const agentMeJson = (await agentMeRes.json()) as { readable: string[] };
        expect(agentMeJson.readable).toEqual(["research/global"]);

        const statsRes = await fetch(`${baseUrl}/api/relembra/stats`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(statsRes.status).toBe(200);
        const statsJson = (await statsRes.json()) as { liveMemories: number; scopesCount: number };
        expect(statsJson.liveMemories).toBe(2);
        expect(statsJson.scopesCount).toBe(2);

        const findRes = await fetch(`${baseUrl}/api/relembra/find`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query: "sentinel Beta88" }),
        });
        expect(findRes.status).toBe(200);
        const findJson = (await findRes.json()) as {
          text: string;
          results: { id: string; scope: string; text: string }[];
        };
        expect(findJson.text).toContain("Beta88");
        expect(findJson.results.some((r) => r.scope === "project/alpha")).toBe(true);

        const agentFindRes = await fetch(`${baseUrl}/api/relembra/find`, {
          method: "POST",
          headers: { Authorization: `Bearer ${agentToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query: "sentinel Beta88" }),
        });
        expect(agentFindRes.status).toBe(200);
        const agentFindJson = (await agentFindRes.json()) as { results: unknown[] };
        expect(agentFindJson.results.length).toBe(0);
      } finally {
        await new Promise<void>((resolveStop) => {
          httpChild.once("exit", () => resolveStop());
          httpChild.kill("SIGTERM");
          setTimeout(() => resolveStop(), 1_000);
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
