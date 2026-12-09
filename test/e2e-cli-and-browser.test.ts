import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateCsprngToken } from "../src/security/policy.js";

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
        for (let i = 0; i < 80; i++) {
          const found = responses.get(id);
          if (found) return found;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`Timed out waiting for stdio RPC id=${id} method=${method}`);
      };

      try {
        const init = await rpc(1, "initialize");
        expect((init["result"] as { protocolVersion: string }).protocolVersion).toBe("2026-07-28");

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

      // 2. Real subprocess HTTP server + UI + live API/Eval roundtrip
      const token = generateCsprngToken();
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
        ],
        { cwd: root, env: cleanNodeEnv(), stdio: ["ignore", "pipe", "pipe"] },
      );

      try {
        let ready = false;
        const baseUrl = `http://127.0.0.1:${testPort}`;
        for (let i = 0; i < 160; i++) {
          try {
            const h = await fetch(`${baseUrl}/api/health`);
            if (h.ok) {
              ready = true;
              break;
            }
          } catch {
            await new Promise((r) => setTimeout(r, 15));
          }
        }
        expect(ready).toBe(true);

        const htmlRes = await fetch(`${baseUrl}/`);
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get("content-security-policy")).toContain("script-src 'self'");
        const htmlText = await htmlRes.text();
        expect(htmlText).toContain('<meta name="color-scheme" content="light dark" />');
        expect(htmlText).toContain('role="tablist"');

        const cssRes = await fetch(`${baseUrl}/styles.css`);
        expect(cssRes.status).toBe(200);
        const jsRes = await fetch(`${baseUrl}/app.js`);
        expect(jsRes.status).toBe(200);

        const artRes = await fetch(`${baseUrl}/api/artifacts`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(artRes.status).toBe(200);
        const artJson = (await artRes.json()) as { artifacts: { title: string }[] };
        expect(artJson.artifacts.some((a) => a.title === "Subprocess MCP Check")).toBe(true);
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
