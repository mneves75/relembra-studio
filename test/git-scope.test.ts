import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveGitScope } from "relembra/git";

test("built CLI derives Git scope, narrows search and refuses ambiguous scope before opening a store", () => {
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
    const scope = resolveGitScope({ PATH: process.env["PATH"], HOME: root }, repo);
    expect(scope).toContain("/repo-");
    const config = run(repo, "mcp-config");
    expect(JSON.parse(config.stdout).mcpServers["relembra-studio-stdio"].args).toContain(
      "--git-scope",
    );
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
    expect(hits.stdout).toContain("needle");
    expect(hits.stdout).toContain(scope as string);
    const other = join(root, "other");
    execFileSync("git", ["init", "-q", other]);
    const isolated = run(other, "search", "needle");
    expect(isolated.status).toBe(0);
    expect(isolated.stdout).not.toContain("needle from the project");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
