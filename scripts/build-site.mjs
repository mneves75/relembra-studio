import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const siteDir = join(root, "site");
const assetsDir = join(siteDir, "assets");

function runBunMinify(entryRel, extraArgs = []) {
  return execFileSync("bun", ["build", "--minify", "--target", "browser", entryRel, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
  });
}

export function buildSiteCss() {
  const out = runBunMinify("site/assets/site.css", ["--external", "*.woff2"]);
  // Assert no leading slash, absolute path, or inlined font data URI crept in.
  if (/url\(['"]?(?:\/|file:|data:font)/i.test(out)) {
    throw new Error("Minified site CSS contains a non-relative or inlined font url() reference.");
  }
  return out;
}

export function buildSiteJs() {
  const out = runBunMinify("site/assets/site.js", ["--format=iife"]);
  return out;
}

export function verifySiteReferences(html) {
  const missing = [];
  const refs = new Set();
  for (const match of html.matchAll(/(?:src|href|poster)="([^"]+)"/g)) {
    const target = match[1];
    if (!target) continue;
    if (
      target.startsWith("#") ||
      target.startsWith("https://") ||
      target.startsWith("http://") ||
      target.startsWith("data:")
    ) {
      continue;
    }
    const clean = target.split(/[?#]/)[0];
    if (!clean) continue;
    refs.add(clean);
  }
  for (const rel of refs) {
    if (!existsSync(join(siteDir, rel))) {
      missing.push(rel);
    }
  }
  return missing;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const css = buildSiteCss();
  const js = buildSiteJs();
  writeFileSync(join(assetsDir, "site.min.css"), css);
  writeFileSync(join(assetsDir, "site.min.js"), js);
  const html = readFileSync(join(siteDir, "index.html"), "utf8");
  const missing = verifySiteReferences(html);
  if (missing.length > 0) {
    console.error(`Missing site references: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      ok: true,
      siteMinCssBytes: Buffer.byteLength(css),
      siteMinJsBytes: Buffer.byteLength(js),
    }),
  );
}
