import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildSiteCss, buildSiteJs, verifySiteReferences } from "../scripts/build-site.mjs";
import { STUDIO_VERSION } from "../src/version.js";

const root = join(import.meta.dir, "..");
const siteDir = join(root, "site");
const html = readFileSync(join(siteDir, "index.html"), "utf8");
const siteJs = readFileSync(join(siteDir, "assets", "site.js"), "utf8");
const themeInitJs = readFileSync(join(siteDir, "assets", "theme-init.js"), "utf8");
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
    for (const src of [siteJs, themeInitJs, minJs]) {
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

  test("resolves every internal anchor and commandfor target to a real id", () => {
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
  });

  test("keeps version parity with STUDIO_VERSION and leaks zero private paths or Tailnet IPs", () => {
    expect(html).toContain(`v${STUDIO_VERSION}`);
    const files = collectFiles(siteDir).filter((f) => !f.endsWith(".woff2"));
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain("/Users/");
      expect(text).not.toContain("100.119.");
      expect(text).not.toContain("mac-mini");
    }
  });

  test("keeps built minified assets fresh and within byte budgets", () => {
    expect(minCss).toBe(buildSiteCss());
    expect(minJs).toBe(buildSiteJs());

    const gzipHtml = gzipSync(html).byteLength;
    const gzipCss = gzipSync(minCss).byteLength;
    const gzipJs = gzipSync(minJs).byteLength;
    const gzipTheme = gzipSync(themeInitJs).byteLength;
    const gzipIcon = gzipSync(readFileSync(join(siteDir, "assets", "favicon.svg"))).byteLength;
    const fontBytes = readFileSync(
      join(siteDir, "assets", "fonts", "inter-tight.woff2"),
    ).byteLength;

    const withoutFont = gzipHtml + gzipCss + gzipJs + gzipTheme + gzipIcon;
    const total = withoutFont + fontBytes;

    expect(withoutFont).toBeLessThan(25_000);
    expect(total).toBeLessThan(75_000);
  });
});
