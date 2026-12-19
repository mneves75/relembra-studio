import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BLOCK_TAGS =
  "(?:!DOCTYPE|html|head|body|title|meta|link|header|nav|main|section|article|aside|footer|div|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|colgroup|col|tr|th|td|form|fieldset|legend|dialog|details|summary|h[1-6]|p|figure|figcaption|template|svg|symbol|use|path|rect|circle|line|g|select|optgroup|option|script)";

function minifyHtml(raw) {
  const preserved = [];
  const mask = (tag, input) =>
    input.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), (match) => {
      const idx = preserved.length;
      preserved.push(match);
      return `%%HTML_KEEP_${idx}%%`;
    });
  let out = raw;
  for (const tag of ["pre", "code", "textarea", "script", "style"]) {
    out = mask(tag, out);
  }
  out = out
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[ \t\r\n]+/g, " ")
    .replace(/ \/>/g, "/>")
    .replace(new RegExp(`> (?=<\\/?${BLOCK_TAGS}\\b)`, "gi"), ">")
    .replace(new RegExp(`(<\\/?${BLOCK_TAGS}\\b[^>]*>) `, "gi"), "$1")
    .trim();
  return out.replace(/%%HTML_KEEP_(\d+)%%/g, (_m, i) => preserved[Number(i)] ?? "");
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
mkdirSync(join(root, "dist", "sql"), { recursive: true });
cpSync(join(root, "sql", "schema.sql"), join(root, "dist", "sql", "schema.sql"));

const srcUi = join(root, "src", "ui");
const distUi = join(root, "dist", "ui");
mkdirSync(distUi, { recursive: true });
if (existsSync(srcUi)) {
  cpSync(srcUi, distUi, { recursive: true, filter: (path) => !path.endsWith(".ts") });
  for (const page of ["index.html", "manual.html"]) {
    const target = join(distUi, page);
    if (existsSync(target)) {
      writeFileSync(target, minifyHtml(readFileSync(target, "utf8")));
    }
  }
}

const cliEntry = join(root, "dist", "cli", "main.js");
if (existsSync(cliEntry)) {
  chmodSync(cliEntry, 0o755);
}
