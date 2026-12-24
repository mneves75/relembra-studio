// Fills dist/ after tsc: the SQL schema, the executable bit, and the browser UI. Each page carries
// its own CSS and JS, so a cold start costs one request before the API. Run with Bun.
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const srcUi = join(root, "src", "ui");
const distUi = join(root, "dist", "ui");

/** Loaded on demand by absolute URL, so the bundler must leave these imports alone. */
const ON_DEMAND = ["/panels.js", "/doc-inspector.js", "/i18n-en.js", "/manual-en.js"];

const BLOCK_TAGS =
  "(?:!DOCTYPE|html|head|body|title|meta|link|header|nav|main|section|article|aside|footer|div|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|colgroup|col|tr|th|td|form|fieldset|legend|dialog|details|summary|h[1-6]|p|figure|figcaption|template|svg|symbol|use|path|rect|circle|line|g|select|optgroup|option|script)";

function minifyHtml(raw) {
  const preserved = [];
  let out = raw;
  for (const tag of ["pre", "code", "textarea", "script", "style"]) {
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), (match) => {
      preserved.push(match);
      return `%%HTML_KEEP_${preserved.length - 1}%%`;
    });
  }
  out = out
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[ \t\r\n]+/g, " ")
    .replace(/ \/>/g, "/>")
    .replace(new RegExp(`> (?=<\\/?${BLOCK_TAGS}\\b)`, "gi"), ">")
    .replace(new RegExp(`(<\\/?${BLOCK_TAGS}\\b[^>]*>) `, "gi"), "$1")
    .trim();
  return out.replace(/%%HTML_KEEP_(\d+)%%/g, (_match, i) => preserved[Number(i)]);
}

async function bundle(name) {
  const result = await Bun.build({
    entrypoints: [join(srcUi, name)],
    minify: true,
    target: "browser",
    external: ON_DEMAND,
  });
  return (await result.outputs[0].text()).trim();
}

/** Replace every stylesheet and script reference with its bundled text. */
async function inlineAssets(html) {
  const refs = [
    ...html.matchAll(/<link rel="stylesheet" href="\/([^"]+)"\/>/g),
    ...html.matchAll(/<script( type="module")? src="\/([^"]+)"><\/script>/g),
  ];
  let out = html;
  for (const ref of refs) {
    const isScript = ref[0].startsWith("<script");
    const text = await bundle(isScript ? ref[2] : ref[1]);
    // These sequences would end the element, or change how the parser reads it.
    if (/<\/(?:script|style)|<!--/i.test(text)) throw new Error(`cannot inline ${ref[0]}`);
    const element = isScript ? `<script${ref[1] ?? ""}>${text}</script>` : `<style>${text}</style>`;
    out = out.replace(ref[0], () => element);
  }
  if (/(?:src|rel="stylesheet" href)="\//.test(out)) throw new Error("an asset was not inlined");
  return out;
}

mkdirSync(join(root, "dist", "sql"), { recursive: true });
cpSync(join(root, "sql", "schema.sql"), join(root, "dist", "sql", "schema.sql"));
chmodSync(join(root, "dist", "cli", "main.js"), 0o755);

mkdirSync(distUi, { recursive: true });
await Promise.all([
  ...["index.html", "manual.html"].map(async (page) => {
    const html = minifyHtml(readFileSync(join(srcUi, page), "utf8"));
    writeFileSync(join(distUi, page), await inlineAssets(html));
  }),
  ...[...ON_DEMAND.map((path) => path.slice(1)), "doc-inspector.css"].map(async (name) => {
    writeFileSync(join(distUi, name), await bundle(name));
  }),
]);
