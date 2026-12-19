import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright-core";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const siteDir = join(root, "site");
const shotDir = process.env.SITE_SCREENSHOT_DIR || "";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE = new Set([".html", ".css", ".js", ".svg", ".txt"]);

const sitePatterns = execFileSync("bun", ["build", "scripts/site-patterns.js", "--format=iife"], {
  cwd: root,
  encoding: "utf8",
}).trim();

function startStaticServer() {
  return new Promise((resolveStart, rejectStart) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0] || "/";
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const filePath = resolve(siteDir, rel);
      if (filePath !== siteDir && !filePath.startsWith(siteDir + sep)) {
        res.writeHead(403).end();
        return;
      }
      try {
        const ext = extname(filePath);
        const raw = readFileSync(filePath);
        const accept = String(req.headers["accept-encoding"] || "");
        const useGz = COMPRESSIBLE.has(ext) && /\bgzip\b/i.test(accept);
        const body = useGz ? gzipSync(raw, { level: 9 }) : raw;
        const headers = {
          "Content-Type": MIME[ext] || "application/octet-stream",
          "Cache-Control": "no-store",
          Vary: "Accept-Encoding",
          "Content-Length": String(body.length),
        };
        if (useGz) headers["Content-Encoding"] = "gzip";
        res.writeHead(200, headers);
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    server.on("error", rejectStart);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectStart(new Error("Failed to resolve server port"));
        return;
      }
      resolveStart({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function attachErrorCollectors(page) {
  const errors = [];
  page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });
  page.on("requestfailed", (req) => {
    errors.push(`requestfailed: ${req.url()} (${req.failure()?.errorText || "unknown"})`);
  });
  await page.addInitScript(() => {
    window.__cls = 0;
    window.__clsEntries = [];
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations.push(`${event.violatedDirective}: ${event.blockedURI}`);
    });
    if ("PerformanceObserver" in window) {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput) {
            window.__cls += entry.value;
            window.__clsEntries.push({
              value: entry.value,
              sources: (entry.sources || []).map((s) => {
                const el = s.node;
                if (!el) return "unknown";
                return `${el.tagName}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.split(/\s+/).join(".")}` : ""}`;
              }),
            });
          }
        }
      });
      observer.observe({ type: "layout-shift", buffered: true });
    }
  });
  return errors;
}

async function checkViewport(browser, baseUrl, options) {
  const { width, height, colorScheme, locale, label, runFlows, screenshotName, slowNetwork } =
    options;
  const isHttp = baseUrl.startsWith("http");
  const context = await browser.newContext({ viewport: { width, height }, colorScheme, locale });
  const page = await context.newPage();
  const errors = await attachErrorCollectors(page);
  let wireBytes = 0;
  let reqCount = 0;
  let cdp;
  if (slowNetwork) {
    cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 400,
      downloadThroughput: 500000 / 8,
      uploadThroughput: 250000 / 8,
    });
    cdp.on("Network.loadingFinished", (ev) => {
      wireBytes += ev.encodedDataLength || 0;
      reqCount += 1;
    });
  }

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);

  const expectedLang = locale.toLowerCase().startsWith("pt") ? "pt-BR" : "en";
  const metrics = await page.evaluate(() => ({
    lang: document.documentElement.lang,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    cls: window.__cls || 0,
    clsEntries: window.__clsEntries || [],
    cspViolations: window.__cspViolations || [],
    title: document.title,
  }));

  assert.equal(metrics.lang, expectedLang, `${label}: expected auto-detected lang ${expectedLang}`);
  assert(metrics.title.includes("Relembra Studio"), `${label}: unexpected title ${metrics.title}`);
  assert.equal(
    metrics.cspViolations.length,
    0,
    `${label}: CSP violations ${JSON.stringify(metrics.cspViolations)}`,
  );
  assert(
    metrics.scrollWidth <= metrics.innerWidth,
    `${label}: horizontal overflow ${metrics.scrollWidth} > ${metrics.innerWidth}`,
  );
  assert.equal(
    metrics.cls,
    0,
    `${label}: initial CLS=${metrics.cls} ${JSON.stringify(metrics.clsEntries)}`,
  );

  if (screenshotName && shotDir) {
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, screenshotName), fullPage: true });
  }

  if (runFlows) {
    // Check @ui-sdk/core tabs pattern on #workflow-tablist
    await page.evaluate(sitePatterns);
    await page.evaluate(() => globalThis.verifySiteTabs());

    // Bilingual PT <-> EN toggle + URL sync on HTTP
    const otherLang = expectedLang === "pt-BR" ? "en" : "pt-BR";
    await page.click(`[data-set-lang="${otherLang}"]`);
    assert.equal(await page.evaluate(() => document.documentElement.lang), otherLang);
    assert.equal(await page.getAttribute(`[data-set-lang="${otherLang}"]`, "aria-pressed"), "true");
    if (isHttp) {
      assert(
        page.url().includes(`lang=${otherLang}`),
        `${label}: URL missing lang=${otherLang}: ${page.url()}`,
      );
    }
    const switchedTitle = await page.evaluate(() => document.title);
    assert(
      otherLang === "en"
        ? switchedTitle.includes("second brain")
        : switchedTitle.includes("segundo cérebro"),
      `${label}: title did not switch for ${otherLang}: ${switchedTitle}`,
    );
    // Switch back to pt-BR for deterministic assertions below
    await page.click('[data-set-lang="pt-BR"]');
    assert.equal(await page.evaluate(() => document.documentElement.lang), "pt-BR");

    // Mobile/tablet navigation disclosure check (<= 1020px)
    if (width <= 1020) {
      await page.click("#mobile-nav > summary");
      assert.equal(await page.getAttribute("#mobile-nav", "open"), "");
      await page.keyboard.press("Escape");
      assert.equal(await page.getAttribute("#mobile-nav", "open"), null);
    }

    // Theme toggle round-trip
    await page.click("#theme-toggle");
    const afterToggle = await page.getAttribute('meta[name="color-scheme"]', "content");
    assert(afterToggle === "dark" || afterToggle === "light", `${label}: theme toggle failed`);
    await page.click("#theme-toggle");
    const afterReset = await page.getAttribute('meta[name="color-scheme"]', "content");
    assert.equal(afterReset, "light dark", `${label}: theme toggle revert failed`);

    // Hero layer buttons
    await page.click('[data-layer="2"]');
    assert((await page.textContent("#layer-t"))?.includes("Camada 2"));
    await page.click('[data-layer="3"]');
    assert((await page.textContent("#layer-t"))?.includes("Camada 3"));
    await page.click('[data-layer="1"]');

    // Bad input: short --why
    await page.fill("#sim-why", "curto");
    await page.click('#sim-form button[type="submit"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "blocked");
    assert((await page.textContent("#sim-v-title"))?.includes("--why"));

    // Preset: SSRF Tailscale CGNAT block
    await page.click('[data-preset="ssrf"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "blocked");
    assert((await page.textContent("#sim-v-detail"))?.includes("100.64.0.0/10"));

    // Preset: SPDX AGPL-3.0 fail-closed block
    await page.click('[data-preset="agpl"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "blocked");
    assert((await page.textContent("#sim-v-title"))?.includes("SPDX"));

    // Preset: Draft capture requires doc:* modality
    await page.check("#sim-as-draft");
    await page.selectOption("#sim-kind", "web");
    await page.fill("#sim-source", "https://example.org/post");
    await page.fill("#sim-why", "Testar bloqueio de draft fora de doc:*");
    await page.click('#sim-form button[type="submit"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "blocked");
    assert((await page.textContent("#sim-v-title"))?.includes("doc:*"));

    // Preset: Draft capture -> hidden from keyword search until owner publishes
    await page.click('[data-preset="draft"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "draft");
    await page.fill("#sim-search", "checklist-release");
    assert.equal(await page.locator("#sim-results .sim-empty").count(), 1);
    await page.fill("#sim-search", "");

    // Agent scope isolation: cliente/acme hidden & owner-only publish blocked
    await page.click('[data-principal="agent"]');
    const agentText = await page.textContent("#sim-results");
    assert(!agentText?.includes("contrato Acme"), `${label}: agent leaked cliente/acme`);
    await page.locator('#sim-results button:has-text("Publicar rascunho")').first().click();
    assert((await page.textContent("#sim-r-title"))?.includes("403"));

    // Owner publishes draft -> searchable -> promotes -> purges in 4 stages
    await page.click('[data-principal="owner"]');
    await page.locator('#sim-results button:has-text("Publicar rascunho")').first().click();
    assert((await page.textContent("#sim-r-title"))?.includes("Rascunho publicado"));
    await page.fill("#sim-search", "checklist-release");
    assert.equal(await page.locator("#sim-results .sim-item").count(), 1);
    await page
      .locator('#sim-results button:has-text("Aprovar fato para Camada 3")')
      .first()
      .click();
    assert((await page.textContent("#sim-r-body"))?.includes("<memory "));
    await page.locator('#sim-results button:has-text("Purgar em 4 etapas")').first().click();
    assert((await page.textContent("#sim-r-body"))?.includes("[0, 0, 0]"));
    await page.click("#sim-reset");

    // Tabs click + ArrowRight keyboard check
    await page.click("#tab-capturar");
    await page.focus("#tab-capturar");
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.getAttribute("#tab-docs", "aria-selected"), "true");

    // FAQ expand all / collapse all
    const faqToggle = page.locator('[command="--toggle-all"][commandfor="faq-list"]');
    await faqToggle.click();
    assert.equal(await faqToggle.getAttribute("aria-expanded"), "true");
    await faqToggle.click();
    assert.equal(await faqToggle.getAttribute("aria-expanded"), "false");

    // Copy button executes (may report ok or failed in headless context without crashing)
    const mcpCopyBtn = page.locator('button[command="--copy"][commandfor="cmd-mcp-cfg"]');
    await mcpCopyBtn.click();
    await page.waitForTimeout(80);
    const copyTip = await mcpCopyBtn.locator("xpath=following-sibling::span").textContent();
    assert(copyTip && copyTip.trim().length > 0, `${label}: copy button produced no feedback`);

    const postMetrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      cls: window.__cls || 0,
      clsEntries: window.__clsEntries || [],
      cspViolations: window.__cspViolations || [],
    }));
    assert.equal(postMetrics.cspViolations.length, 0, `${label}: post-flow CSP violations`);
    assert(
      postMetrics.scrollWidth <= postMetrics.innerWidth,
      `${label}: post-flow overflow ${postMetrics.scrollWidth} > ${postMetrics.innerWidth}`,
    );
    assert.equal(
      postMetrics.cls,
      0,
      `${label}: post-flow CLS=${postMetrics.cls} ${JSON.stringify(postMetrics.clsEntries)}`,
    );
  }

  assert.equal(errors.length, 0, `${label}: runtime errors ${JSON.stringify(errors)}`);
  await context.close();
  return {
    label,
    locale,
    lang: metrics.lang,
    scrollWidth: metrics.scrollWidth,
    innerWidth: metrics.innerWidth,
    cls: metrics.cls,
    wireBytes,
    reqCount,
  };
}

const server = await startStaticServer();
const browser = await chromium.launch({ channel: "chrome" });
try {
  const results = [];
  results.push(
    await checkViewport(browser, server.url, {
      width: 1440,
      height: 900,
      colorScheme: "light",
      locale: "pt-BR",
      label: "http-desktop-light-pt",
      runFlows: true,
      slowNetwork: true,
      screenshotName: "desktop-pt.png",
    }),
  );
  results.push(
    await checkViewport(browser, server.url, {
      width: 1440,
      height: 900,
      colorScheme: "light",
      locale: "en-US",
      label: "http-desktop-light-en",
      runFlows: true,
      slowNetwork: true,
      screenshotName: "desktop-en.png",
    }),
  );
  results.push(
    await checkViewport(browser, server.url, {
      width: 1440,
      height: 900,
      colorScheme: "dark",
      locale: "pt-BR",
      label: "http-desktop-dark-pt",
      runFlows: false,
      slowNetwork: false,
      screenshotName: "desktop-dark.png",
    }),
  );
  results.push(
    await checkViewport(browser, server.url, {
      width: 375,
      height: 812,
      colorScheme: "light",
      locale: "pt-BR",
      label: "http-mobile-light-pt",
      runFlows: true,
      slowNetwork: true,
      screenshotName: "mobile-pt.png",
    }),
  );
  results.push(
    await checkViewport(browser, server.url, {
      width: 375,
      height: 812,
      colorScheme: "light",
      locale: "en-US",
      label: "http-mobile-light-en",
      runFlows: false,
      slowNetwork: true,
      screenshotName: "mobile-en.png",
    }),
  );
  const fileUrl = pathToFileURL(join(siteDir, "index.html")).href;
  results.push(
    await checkViewport(browser, fileUrl, {
      width: 1440,
      height: 900,
      colorScheme: "light",
      locale: "pt-BR",
      label: "file-desktop-light-pt",
      runFlows: true,
      slowNetwork: false,
      screenshotName: "",
    }),
  );
  console.log(JSON.stringify({ ok: true, results }));
} finally {
  await browser.close();
  await server.close();
}
