import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test.skipIf(process.platform === "win32")(
  "built CLI derives Git scope, narrows search and refuses ambiguous scope before opening a store",
  () => {
    const root = mkdtempSync(join(tmpdir(), "studio-project-"));
    try {
      const repo = join(root, "repo");
      const db = join(root, "studio.db");
      execFileSync("git", ["init", "-q", repo]);
      const cli = resolve(import.meta.dir, "../dist/cli/main.js");
      const run = (cwd: string, ...args: string[]) =>
        spawnSync("node", [cli, ...args, "--db", db, "--git-scope"], {
          cwd,
          encoding: "utf8",
          env: {
            PATH: process.env["PATH"],
            HOME: root,
            RELEMBRA_SCOPE: "override",
            RELEMBRA_GLOBAL_SCOPE: "global",
          },
        });
      expect(run(root, "search", "needle").status).toBe(1);
      expect(run(repo, "search", "needle", "--scope", "other").status).toBe(1);
      expect(existsSync(db)).toBe(false);
      const bin = join(root, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "relembra"),
        `#!/bin/sh
[ "$1" = mcp-config ] && [ "$2" = --json ] || exit 1
[ -z "$RELEMBRA_SCOPE$RELEMBRA_GLOBAL_SCOPE" ] || exit 1
case "$PWD" in
 */repo) scope='"uid-1/repo-test"';;
 */other) scope='"uid-1/other-test"';;
 *) scope=null;;
esac
printf '{"ok":true,"data":{"scope":%s}}' "$scope"
`,
        { mode: 0o700 },
      );
      expect(run(root, "search", "needle").status).toBe(1);
      expect(run(repo, "mcp", "--owner").status).toBe(1);
      expect(existsSync(db)).toBe(false);
      const scope = "uid-1/repo-test";
      const vault = join(root, "custom-vault");
      const config = run(repo, "mcp-config", "--vault", vault);
      expect(config.status, config.stderr).toBe(0);
      expect(JSON.parse(config.stdout).mcpServers["relembra-studio-stdio"].args).toEqual([
        "mcp",
        "--db",
        db,
        "--vault",
        vault,
        "--git-scope",
      ]);
      const added = run(
        repo,
        "add",
        "--modality",
        "agent_note",
        "--text",
        "needle from the project",
        "--why",
        "Keep evidence for the next developer",
      );
      expect(added.status, added.stderr).toBe(0);
      const hits = run(repo, "search", "needle");
      expect(hits.status, hits.stderr).toBe(0);
      expect(hits.stdout).toContain("needle");
      expect(hits.stdout).toContain(scope);
      const other = join(root, "other");
      execFileSync("git", ["init", "-q", other]);
      const isolated = run(other, "search", "needle");
      expect(isolated.status).toBe(0);
      expect(isolated.stdout).not.toContain("needle from the project");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
