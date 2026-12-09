import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
mkdirSync(join(root, "dist", "sql"), { recursive: true });
cpSync(join(root, "sql", "schema.sql"), join(root, "dist", "sql", "schema.sql"));

const srcUi = join(root, "src", "ui");
const distUi = join(root, "dist", "ui");
mkdirSync(distUi, { recursive: true });

if (existsSync(srcUi)) {
  const appEntries = ["app.js", "ui-dialogs.js", "ui-agent.js"]
    .map((name) => join(srcUi, name))
    .filter((filePath) => existsSync(filePath));

  if (appEntries.length > 0) {
    const jsBuild = await Bun.build({
      entrypoints: appEntries,
      outdir: distUi,
      target: "browser",
      format: "esm",
      splitting: true,
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
      naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]" },
    });
    if (!jsBuild.success) {
      throw new AggregateError(jsBuild.logs, "Failed to bundle Studio UI scripts");
    }
  }

  const themeSrc = join(srcUi, "theme-init.js");
  if (existsSync(themeSrc)) {
    const themeBuild = await Bun.build({
      entrypoints: [themeSrc],
      outdir: distUi,
      target: "browser",
      format: "iife",
      minify: true,
      naming: { entry: "theme-init.[ext]" },
    });
    if (!themeBuild.success) {
      throw new AggregateError(themeBuild.logs, "Failed to minify theme-init.js");
    }
  }

  const cssSrc = join(srcUi, "styles.css");
  if (existsSync(cssSrc)) {
    const cssBuild = await Bun.build({
      entrypoints: [cssSrc],
      outdir: distUi,
      minify: true,
      naming: { entry: "styles.[ext]" },
    });
    if (!cssBuild.success) {
      throw new AggregateError(cssBuild.logs, "Failed to minify styles.css");
    }
  }

  const htmlSrc = join(srcUi, "index.html");
  if (existsSync(htmlSrc)) {
    const compactedHtml = readFileSync(htmlSrc, "utf8")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/^\s+/gm, "")
      .replace(/\n{2,}/g, "\n")
      .trim();
    writeFileSync(join(distUi, "index.html"), `${compactedHtml}\n`, "utf8");
  }
}
