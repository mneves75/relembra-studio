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
        close: () => {
          const closed = new Promise((r) => server.close(() => r()));
          server.closeAllConnections();
          return closed;
        },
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

// body clips sideways overflow, so scrollWidth alone cannot see a control pushed off the screen.
async function checkLayout(page, label) {
  const found = await page.evaluate(() => {
    const coarse = matchMedia("(pointer: coarse)").matches;
    const wide = document.documentElement.clientWidth;
    const inScroller = (el) => el.closest("pre, .tablist, .sim-list, .tbl-wrap");
    const problems = [];
    const bar = document.querySelector(".topbar-in");
    if (bar.scrollWidth > bar.clientWidth) problems.push("header runs past the page margin");
    for (const el of document.querySelectorAll("body *")) {
      if (!el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) continue;
      if (el.closest(".sr, .skip, .sprite, [data-ui-sdk-announcer]")) continue;
      const box = el.getBoundingClientRect();
      const name = `${el.tagName}.${el.className} "${el.textContent.trim().slice(0, 30)}"`;
      if (box.width && !inScroller(el) && (box.left < -0.5 || box.right > wide + 0.5)) {
        problems.push(`off screen (${box.left}..${box.right}): ${name}`);
      }
      if (!coarse || !el.matches("a, button, summary, select, input:not([type=checkbox])"))
        continue;
      if (box.height < 43.5 || box.width < 43.5) {
        problems.push(`small target (${box.width}x${box.height}): ${name}`);
      }
      if (el.matches("select, input") && Number.parseFloat(getComputedStyle(el).fontSize) < 16) {
        problems.push(`input under 16px zooms on iOS: ${name}`);
      }
    }
    return problems;
  });
  assert.deepEqual(found, [], `${label}: layout`);
}

async function announced(page, text, label) {
  await page
    .waitForFunction(
      (t) =>
        [...document.querySelectorAll("[data-ui-sdk-announcer]")].some((el) =>
          el.textContent.includes(t),
        ),
      text,
      { timeout: 2000 },
    )
    .catch(() => assert.fail(`${label}: "${text}" was not announced`));
}

async function checkViewport(browser, baseUrl, options) {
  const { width, height, colorScheme, locale, label, runFlows, screenshotName, slowNetwork } =
    options;
  const touch = width < 1000;
  const isHttp = baseUrl.startsWith("http");
  const context = await browser.newContext({
    viewport: { width, height },
    colorScheme,
    locale,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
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

  await checkLayout(page, label);

  if (screenshotName && shotDir) {
    mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: join(shotDir, screenshotName), fullPage: true });
  }

  if (runFlows) {
    // Roles, names, states and keys of every composite control, checked by @ui-sdk/core
    await page.evaluate(sitePatterns);
    const patterns = [
      ["#workflow-tablist", "tabs"],
      ["#perguntas", "disclosure"],
      ...(width <= 1180 ? [["#mobile-nav", "disclosure"]] : []),
    ];
    for (const [selector, pattern] of patterns) {
      await page.evaluate(([s, p]) => globalThis.checkSitePattern(s, p), [selector, pattern]);
    }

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

    // Compact navigation: Escape returns focus, an outside press and a chosen link close it
    if (width <= 1180) {
      const navBtn = page.locator("#mobile-nav > button");
      const navIs = async (open, how) => {
        assert.equal(await page.isVisible("#nav-panel"), open, `${label}: nav after ${how}`);
        assert.equal(await navBtn.getAttribute("aria-expanded"), String(open), `${label}: ${how}`);
      };
      await navBtn.focus();
      await page.keyboard.press("Enter");
      await navIs(true, "Enter");
      await checkLayout(page, `${label} nav`);
      await page.keyboard.press("Tab");
      assert(
        await page.evaluate(() => document.activeElement?.closest("#nav-panel")),
        `${label}: Tab did not enter the nav`,
      );
      await page.keyboard.press("Escape");
      await navIs(false, "Escape");
      assert(await navBtn.evaluate((el) => el === document.activeElement), `${label}: nav focus`);
      await navBtn.click();
      await page.mouse.click(20, height - 20);
      await navIs(false, "outside press");
      await navBtn.click();
      await page.click('#nav-panel a[href="#agentes"]');
      await navIs(false, "link");
    }

    // Theme toggle round-trip
    await page.click("#theme-toggle");
    // The system changing its own theme never clears an explicit choice.
    const chosen = await page.getAttribute('meta[name="color-scheme"]', "content");
    assert(chosen === "dark" || chosen === "light", `${label}: theme toggle failed`);
    for (const scheme of [colorScheme === "dark" ? "light" : "dark", colorScheme]) {
      await page.emulateMedia({ colorScheme: scheme });
      assert.equal(await page.getAttribute('meta[name="color-scheme"]', "content"), chosen);
    }
    await page.click("#theme-toggle");
    const afterReset = await page.getAttribute('meta[name="color-scheme"]', "content");
    assert.equal(afterReset, "light dark", `${label}: theme toggle revert failed`);

    // Hero layer buttons: the panel and the page keep their height
    const heroHeight = () => page.evaluate(() => document.querySelector(".hero").offsetHeight);
    const before = await heroHeight();
    for (const n of ["2", "3", "1"]) {
      await page.click(`[data-layer="${n}"]`);
      assert.equal(await page.locator("[data-pane]:visible").getAttribute("data-pane"), n);
      assert.equal(await heroHeight(), before, `${label}: hero height changed on layer ${n}`);
    }
    await announced(page, "Camada 1", label);
    await page.click('[data-set-lang="en"]');
    assert.equal(await heroHeight(), before, `${label}: hero height changed with the language`);
    await page.click('[data-set-lang="pt-BR"]');

    // Bad input: short --why
    await page.fill("#sim-why", "curto");
    await page.click('#sim-form button[type="submit"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "blocked");
    assert((await page.textContent("#sim-v-title"))?.includes("--why"));
    await announced(page, "motivo insuficiente", label);

    // Bad input: empty fields, a wall of text, markup and every blocked path answer in both languages
    const wall = "x".repeat(4000);
    for (const [kind, source, why] of [
      ["web", "", "Motivo com tamanho válido"],
      ["web", "javascript:alert(1)", "Motivo com tamanho válido"],
      ["web", "http://user:pw@example.org", "Motivo com tamanho válido"],
      ["web", "http://[::1]/", "Motivo com tamanho válido"],
      ["web", `http://${"a".repeat(60)}.local/`, "Motivo com tamanho válido"],
      ["doc", "doc:../segredo", "Motivo com tamanho válido"],
      ["doc", wall, "Motivo com tamanho válido"],
      ["web", "https://example.org/a", "   "],
    ]) {
      await page.selectOption("#sim-kind", kind);
      await page.fill("#sim-source", source);
      await page.fill("#sim-why", why);
      await page.click('#sim-form button[type="submit"]');
      assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "blocked", source);
      await checkLayout(page, `${label} ${source.slice(0, 20)}`);
    }
    await page.selectOption("#sim-kind", "web");
    await page.fill("#sim-source", `https://example.org/${wall}`);
    await page.fill("#sim-why", `<img src=x> ${wall} 日本語 🧠`);
    await page.click('#sim-form button[type="submit"]');
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "ok");
    assert.equal(await page.locator("#sim-results img").count(), 0, `${label}: markup rendered`);
    await checkLayout(page, `${label} long capture`);
    await page.click('[data-set-lang="en"]');
    assert((await page.textContent("#sim-v-title"))?.includes("Captured"));
    await checkLayout(page, `${label} long capture en`);
    await page.click('[data-set-lang="pt-BR"]');
    await page.locator("#sim-results button.btn-danger").first().click();
    await page.click("#sim-reset");
    assert.equal(await page.getAttribute("#sim-verdict", "data-state"), "idle");
    assert((await page.innerText("#sim-v-title")) === "Pronto para testar");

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
    await announced(page, "0 registros visíveis", label);
    await page.fill("#sim-search", "");

    // An unfinished word from an input method does not search until it is committed
    const rows = () => page.locator("#sim-results .sim-item").count();
    const all = await rows();
    const compose = (type, isComposing) =>
      page.evaluate(
        ([t, c]) => {
          const el = document.querySelector("#sim-search");
          el.value = "acme";
          el.dispatchEvent(
            t === "input"
              ? new InputEvent(t, { isComposing: c, bubbles: true })
              : new CompositionEvent(t, { bubbles: true }),
          );
        },
        [type, isComposing],
      );
    await compose("input", true);
    assert.equal(await rows(), all, `${label}: searched during composition`);
    await compose("compositionend", false);
    assert.equal(await rows(), 1, `${label}: committed word was not searched`);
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
    assert(
      await page.evaluate(() => document.activeElement?.closest("#sim-results")),
      `${label}: focus fell to the page after publishing`,
    );
    await page.fill("#sim-search", "checklist-release");
    assert.equal(await page.locator("#sim-results .sim-item").count(), 1);
    await page
      .locator('#sim-results button:has-text("Aprovar fato para Camada 3")')
      .first()
      .click();
    assert((await page.textContent("#sim-r-body"))?.includes("<memory "));
    assert(
      await page.evaluate(
        () =>
          Boolean(document.activeElement?.closest("#sim-results")) &&
          !document.activeElement?.classList.contains("btn-danger"),
      ),
      `${label}: promoting moved focus to the destructive Purge button or outside results`,
    );
    await page.locator('#sim-results button:has-text("Purgar em 4 etapas")').first().click();
    assert((await page.textContent("#sim-r-body"))?.includes("[0, 0, 0]"));
    await page.click("#sim-reset");

    // Tabs: arrows, wrap-around, Home and End, and each panel fits
    await page.click("#tab-capturar");
    for (const [key, id] of [
      ["ArrowRight", "docs"],
      ["End", "exportar"],
      ["ArrowRight", "capturar"],
      ["ArrowLeft", "exportar"],
      ["ArrowLeft", "camada3"],
      ["ArrowLeft", "pesquisar"],
      ["Home", "capturar"],
    ]) {
      await page.keyboard.press(key);
      assert.equal(
        await page.getAttribute(`#tab-${id}`, "aria-selected"),
        "true",
        `${label}: ${key}`,
      );
      assert.equal(await page.locator('.tab-panels > [role="tabpanel"]:not([hidden])').count(), 1);
      await checkLayout(page, `${label} tab ${id}`);
    }

    // FAQ expand all / collapse all
    const faqToggle = page.locator('[command="--toggle-all"][commandfor="faq-list"]');
    await faqToggle.click();
    assert.equal(await faqToggle.getAttribute("aria-expanded"), "true");
    await faqToggle.click();
    assert.equal(await faqToggle.getAttribute("aria-expanded"), "false");

    // One question opens and closes from the keyboard
    await page.focus("#faq-list summary");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#faq-list > details[open]").count(), 1);
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#faq-list > details[open]").count(), 0);

    // Copy button executes (may report ok or failed in headless context without crashing)
    const mcpCopyBtn = page.locator('button[command="--copy"][commandfor="cmd-mcp-cfg"]');
    await mcpCopyBtn.click();
    await page.waitForTimeout(80);
    assert.equal(
      await mcpCopyBtn.getAttribute("aria-label"),
      "Copiar: Gerar configuração MCP",
      `${label}: copy button name`,
    );
    const copyTip = await mcpCopyBtn.locator("xpath=following-sibling::span").textContent();
    assert(copyTip && copyTip.trim().length > 0, `${label}: copy button produced no feedback`);
    await announced(page, copyTip.trim(), label);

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

const desktop = { width: 1440, height: 900 };
const tablet = { width: 768, height: 1024 };
const mobile = { width: 375, height: 812 };
const server = await startStaticServer();
const fileUrl = pathToFileURL(join(siteDir, "index.html")).href;
/** label, address, window, locale, theme, slow network, flows, screenshot */
const CASES = [
  ["http-desktop-light-pt", server.url, desktop, "pt-BR", "light", true, true, "desktop-pt.png"],
  ["http-desktop-light-en", server.url, desktop, "en-US", "light", true, true, "desktop-en.png"],
  ["http-desktop-dark-pt", server.url, desktop, "pt-BR", "dark", false, false, "desktop-dark.png"],
  ["http-tablet-light-pt", server.url, tablet, "pt-BR", "light", true, true, "tablet-pt.png"],
  ["http-tablet-dark-en", server.url, tablet, "en-US", "dark", false, true, "tablet-dark-en.png"],
  ["http-mobile-light-pt", server.url, mobile, "pt-BR", "light", true, true, "mobile-pt.png"],
  ["http-mobile-light-en", server.url, mobile, "en-US", "light", true, true, "mobile-en.png"],
  ["file-desktop-light-pt", fileUrl, desktop, "pt-BR", "light", false, true, ""],
  ["file-tablet-light-pt", fileUrl, tablet, "pt-BR", "light", false, true, ""],
  ["file-mobile-dark-en", fileUrl, mobile, "en-US", "dark", false, true, "mobile-dark-en.png"],
];
const only = process.env.SITE_CASES || "";
const cases = CASES.filter(([label]) => label.includes(only));
assert(cases.length > 0, `SITE_CASES=${only} matches no case`);
const started = performance.now();
const browser = await chromium.launch({ channel: "chrome" });
try {
  const settled = await Promise.allSettled(
    cases.map(([label, url, size, locale, colorScheme, slowNetwork, runFlows, screenshotName]) =>
      checkViewport(browser, url, {
        ...size,
        label,
        locale,
        colorScheme,
        slowNetwork,
        runFlows,
        screenshotName,
      }),
    ),
  );
  settled.forEach((r, i) => {
    if (r.status === "rejected") console.error(cases[i]?.[0], r.reason);
  });
  const failed = settled.filter((r) => r.status === "rejected").length;
  assert.equal(failed, 0, "failed cases, listed above");
  const results = settled.map((r) => r.value);
  const seconds = Math.round((performance.now() - started) / 1000);
  console.log(JSON.stringify({ ok: true, seconds, results }));
} finally {
  await browser.close();
  await server.close();
}
