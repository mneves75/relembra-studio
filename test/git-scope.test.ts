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

test("explicit CLI scopes narrow both search and brief, omission searches all scopes", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-scopes-"));
  try {
    const cli = resolve(import.meta.dir, "../dist/cli/main.js");
    const run = (command: string, ...args: string[]) =>
      spawnSync(
        "node",
        [cli, command, "--db", join(dir, "test.db"), "--vault", join(dir, "vault"), ...args],
        { encoding: "utf8" },
      );
    for (const id of ["alpha", "bravo"]) {
      const added = run(
        "add",
        "--scope",
        id,
        "--text",
        `needle ${id}`,
        "--why",
        "Keep the sample for testing scope selection",
      );
      expect(added.status, added.stderr).toBe(0);
    }
    for (const cmd of ["search", "brief"]) {
      const all = run(cmd, "needle");
      expect(all.status, all.stderr).toBe(0);
      expect(all.stdout).toContain("needle bravo");
      const scoped = run(cmd, "needle", "--scope", "alpha");
      expect(scoped.status, scoped.stderr).toBe(0);
      expect(scoped.stdout).toContain("needle alpha");
      expect(scoped.stdout).not.toContain("needle bravo");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trailing option without a value is refused before creating the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-options-"));
  try {
    const cli = resolve(import.meta.dir, "../dist/cli/main.js");
    const db = join(dir, "test.db");
    const result = spawnSync("node", [cli, "search", "needle", "--db", db, "--scope"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--scope");
    expect(existsSync(db)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
