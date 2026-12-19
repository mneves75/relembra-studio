import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const siteDir = join(root, "site");
const assetsDir = join(siteDir, "assets");

function isCssSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f";
}

// Deterministic zero-dep CSS minifier: identical output across Bun versions and Node 26.
export function minifyCss(css) {
  let out = "";
  let i = 0;
  let pendingSpace = false;
  let inParens = 0;

  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      if (pendingSpace && out && !/[\s{}:;,>+~(=]/.test(out[out.length - 1])) out += " ";
      pendingSpace = false;
      const q = ch;
      let j = i + 1;
      while (j < css.length && css[j] !== q) {
        if (css[j] === "\\") j++;
        j++;
      }
      out += css.slice(i, Math.min(j + 1, css.length));
      i = j + 1;
    } else if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      pendingSpace = true;
    } else if (isCssSpace(ch)) {
      pendingSpace = true;
      i++;
    } else {
      if (ch === "(") inParens++;
      if (pendingSpace && out) {
        const prev = out[out.length - 1];
        const keepForCalc =
          inParens > 0 && (ch === "+" || ch === "-" || prev === "+" || prev === "-");
        const skip =
          !keepForCalc &&
          ("{};,>+~".includes(prev) || "{};,>+~)".includes(ch) || (prev === ":" && !inParens));
        if (!skip && prev !== "(" && !(prev === ":" && ch === ":")) out += " ";
      }
      pendingSpace = false;
      if (ch === "}" && out[out.length - 1] === ";") out = out.slice(0, -1);
      if (ch === ")" && inParens > 0) inParens--;
      out += ch;
      i++;
    }
  }
  return out.trim();
}

export function buildSiteCss() {
  const raw = readFileSync(join(assetsDir, "site.css"), "utf8");
  const out = minifyCss(raw);
  if (/url\(['"]?(?:\/|file:|data:font)/i.test(out)) {
    throw new Error("Minified site CSS contains a non-relative or inlined font url() reference.");
  }
  return `${out}\n`;
}

export async function buildSiteJs() {
  const res = await Bun.build({
    entrypoints: [join(assetsDir, "site.js")],
    target: "browser",
    format: "iife",
    minify: true,
  });
  const [output] = res.outputs;
  if (!res.success || !output) {
    throw new AggregateError(res.logs, "Failed to bundle site/assets/site.js");
  }
  const code = (await output.text())
    .replace(/^\(\(\)=>\{"use strict";/, "(()=>{")
    .replace(/,([1-9]\d*)e([1-9]\d*)\)/g, (_, m, e) => `,${m}${"0".repeat(Number(e))})`);
  if (!code.startsWith("(()=>{")) {
    throw new Error("site.min.js must stay a single arrow IIFE");
  }
  return `"use strict";${code}`;
}

export function verifySiteReferences(html) {
  const missing = [];
  const refs = new Set();
  for (const match of html.matchAll(/(?:src|href|poster)="([^"]+)"/g)) {
    const target = match[1];
    if (
      !target ||
      target.startsWith("#") ||
      target.startsWith("https://") ||
      target.startsWith("http://") ||
      target.startsWith("data:")
    ) {
      continue;
    }
    const clean = target.split(/[?#]/)[0];
    if (clean) refs.add(clean);
  }
  for (const rel of refs) {
    if (!existsSync(join(siteDir, rel))) missing.push(rel);
  }
  return missing;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const css = buildSiteCss();
  const js = await buildSiteJs();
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
