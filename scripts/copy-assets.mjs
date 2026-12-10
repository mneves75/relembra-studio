import { chmodSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
mkdirSync(join(root, "dist", "sql"), { recursive: true });
cpSync(join(root, "sql", "schema.sql"), join(root, "dist", "sql", "schema.sql"));

const srcUi = join(root, "src", "ui");
mkdirSync(join(root, "dist", "ui"), { recursive: true });
if (existsSync(srcUi)) {
  cpSync(srcUi, join(root, "dist", "ui"), { recursive: true });
}

const cliEntry = join(root, "dist", "cli", "main.js");
if (existsSync(cliEntry)) {
  chmodSync(cliEntry, 0o755);
}
