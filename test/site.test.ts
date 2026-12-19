import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { buildSiteCss, buildSiteJs, verifySiteReferences } from "../scripts/build-site.mjs";
import { STUDIO_VERSION } from "../src/version.js";

const root = join(import.meta.dir, "..");
const siteDir = join(root, "site");
const html = readFileSync(join(siteDir, "index.html"), "utf8");
const siteJs = readFileSync(join(siteDir, "assets", "site.js"), "utf8");
const bootJs = readFileSync(join(siteDir, "assets", "boot.js"), "utf8");
const siteCss = readFileSync(join(siteDir, "assets", "site.css"), "utf8");
const minCss = readFileSync(join(siteDir, "assets", "site.min.css"), "utf8");
const minJs = readFileSync(join(siteDir, "assets", "site.min.js"), "utf8");

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

describe("site/ public second-brain guide", () => {
  test("enforces strict CSP with zero inline scripts, inline styles, or event handlers", () => {
    expect(html).toContain(
      "content=\"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'\"",
    );
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).not.toMatch(/<script[^>]*\btype=["']module["']/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  test("contains zero dangerous DOM sinks in client scripts", () => {
    for (const src of [siteJs, bootJs, minJs]) {
      expect(src).not.toMatch(
        /\binnerHTML\b|\bouterHTML\b|document\.write\s*\(|\beval\s*\(|new\s+Function\b/,
      );
    }
  });

  test("uses strictly relative local asset paths and all references resolve", () => {
    expect(verifySiteReferences(html)).toEqual([]);
    for (const match of html.matchAll(/(?:src|href|poster)="([^"]+)"/g)) {
      const target = match[1] ?? "";
      if (target.startsWith("#") || target.startsWith("https://") || target.startsWith("data:"))
        continue;
      expect(target.startsWith("/")).toBe(false);
      expect(target.startsWith("http://")).toBe(false);
    }
    expect(siteCss).not.toMatch(/url\(['"]?(?:https?:|\/|file:)/i);
  });

  test("resolves every internal anchor, commandfor, and aria-labelledby target", () => {
    const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const match of html.matchAll(/\bhref="#([^"]+)"/g)) {
      expect(ids.has(match[1])).toBe(true);
    }
    for (const match of html.matchAll(/\bcommandfor="([^"]+)"/g)) {
      expect(ids.has(match[1])).toBe(true);
    }
    for (const match of html.matchAll(/\baria-labelledby="([^"]+)"/g)) {
      expect(ids.has(match[1])).toBe(true);
    }
    for (const match of html.matchAll(/\baria-controls="([^"]+)"/g)) {
      expect(ids.has(match[1])).toBe(true);
    }
  });

  test("maintains complete pt-BR and en bilingual parity across HTML and COPY", () => {
    const ptSpans = (html.match(/<span lang="pt-BR">/g) ?? []).length;
    const enSpans = (html.match(/<span lang="en">/g) ?? []).length;
    expect(ptSpans).toBeGreaterThan(100);
    expect(ptSpans).toBe(enSpans);

    for (const [a, b] of [
      [/\bdata-label-pt="/g, /\bdata-label-en="/g],
      [/\bdata-ph-pt="/g, /\bdata-ph-en="/g],
      [/\bdata-pt="/g, /\bdata-en="/g],
    ] as const) {
      expect((html.match(a) ?? []).length).toBe((html.match(b) ?? []).length);
    }

    const copyMatch = siteJs.match(/const COPY = \{([\s\S]*?)\n\};/);
    expect(copyMatch).not.toBeNull();
    const parts = (copyMatch?.[1] ?? "").split(/\n {2}en: \{/);
    expect(parts.length).toBe(2);
    const keysOf = (block: string) =>
      [...block.matchAll(/^ {4}([a-zA-Z0-9_]+):/gm)].map((m) => m[1]).sort();
    expect(keysOf(parts[0] ?? "")).toEqual(keysOf(parts[1] ?? ""));
  });

  test("keeps version parity with STUDIO_VERSION and leaks zero private paths or Tailnet IPs", () => {
    expect(html).toContain(`v${STUDIO_VERSION}`);
    expect(html).toContain("relembra@1.0.0-beta.22");
    const files = collectFiles(siteDir).filter((f) => !f.endsWith(".woff2"));
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain("/Users/");
      expect(text).not.toContain("100.119.");
      expect(text).not.toContain("mac-mini");
    }
  });

  test("keeps built minified assets deterministic, fresh, and within tightened wire budgets", async () => {
    expect(minCss).toBe(buildSiteCss());
    expect(buildSiteCss()).toBe(buildSiteCss());
    expect(minJs).toBe(await buildSiteJs());

    const rawAssets = [
      html,
      minCss,
      minJs,
      bootJs,
      readFileSync(join(siteDir, "assets", "favicon.svg")),
    ];
    const gzText = rawAssets.reduce((sum, buf) => sum + gzipSync(buf, { level: 9 }).byteLength, 0);
    const brText = rawAssets.reduce(
      (sum, buf) =>
        sum +
        brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).byteLength,
      0,
    );
    const fontBytes = readFileSync(
      join(siteDir, "assets", "fonts", "inter-tight.woff2"),
    ).byteLength;

    expect(fontBytes).toBeLessThan(8_000);
    expect(brText).toBeLessThan(27_000);
    // Strictly under 50% of v0.8.1's 69,234 B gzip baseline even with both locales inline + font.
    expect(brText + fontBytes).toBeLessThan(34_617);
    expect(gzText + fontBytes).toBeLessThan(39_000);
  });
});
