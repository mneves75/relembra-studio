import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { openStudioDatabase } from "../dist/db/database.js";
import { StudioHub } from "../dist/db/hub.js";
import { generateCsprngToken, TokenPolicyStore } from "../dist/security/policy.js";
import { startStudioHttpServer } from "../dist/server/http.js";
import { checkPartialPages } from "./partial-page.mjs";

const seedCount = Number(process.env.UI_SEED_COUNT ?? 0);
assert(Number.isInteger(seedCount) && seedCount >= 0 && seedCount <= 100);
const samples = Number(process.argv[2] ?? 3);
assert(Number.isInteger(samples) && samples > 0);
const patterns = execFileSync("bun", ["build", "scripts/ui-patterns.js", "--format=iife"], {
  encoding: "utf8",
});
const browser = await chromium.launch({ channel: "chrome" });
const tabs = ["inbox", "search", "dossiers", "promotion", "governance", "eval"];

async function checkTrailingRefresh(page) {
  const started = page.waitForRequest("**/api/overview", { timeout: 5000 });
  const release = Promise.withResolvers();
  let calls = 0;
  const route = async (req) => {
    if (++calls > 1) return req.continue();
    await release.promise;
    await req.abort();
  };
  await page.route("**/api/overview", route);
  const button = page.locator("#btn-refresh-overview");
  try {
    await button.click();
    await started;
    await button.click();
    await button.click();
    const response = page.waitForResponse("**/api/overview", { timeout: 5000 });
    release.resolve();
    assert((await response).ok());
    assert.equal(calls, 2);
  } finally {
    release.resolve();
    await page.unroute("**/api/overview", route);
  }
}

// A second writer changes the inbox after its snapshot but before the badge snapshot.
// The newer overview must neither suppress the inbox refresh nor reload itself.
async function checkSplitSnapshot(page, srv, owner) {
  const inbox = page.waitForResponse("**/api/inbox", { timeout: 8000 });
  let overviewReads = 0;
  const route = async (request) => {
    if (++overviewReads === 1) {
      await inbox;
      await srv.runner.submitAndWait(owner, {
        scope: "research/global",
        opId: "concurrent-note",
        modality: "agent_note",
        title: "Concurrent note",
        text: "This arrived after the first inbox read.",
        whySaved: "Exercise the split snapshot",
      });
    }
    await request.continue();
  };
  await page.route("**/api/overview", route);
  try {
    await page.selectOption("#ingest-modality", "agent_note");
    await page.fill("#ingest-title", "Snapshot fixture");
    await page.fill("#ingest-text", "An independent update can arrive between reads.");
    await page.fill("#ingest-why", "Para testar eventos simultâneos");
    await page.click("#ingest-form button[type=submit]");
    const first = await inbox;
    const next = await page.waitForResponse("**/api/inbox", { timeout: 8000 });
    assert(Number(next.headers()["x-event-seq"]) > Number(first.headers()["x-event-seq"]));
    await page.locator("#artifacts-tbody").getByText("Concurrent note", { exact: true }).waitFor();
    assert.equal(overviewReads, 1);
  } finally {
    await page.unroute("**/api/overview", route);
  }
}

async function measure(width, run) {
  const dir = mkdtempSync(join(tmpdir(), "studio-ui-"));
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  const tokenStore = new TokenPolicyStore();
  const token = generateCsprngToken();
  const scopes = ["research/global"];
  const owner = {
    id: "fixture",
    readable: scopes,
    writable: scopes,
    owned: scopes,
    promotable: scopes,
    pinnable: scopes,
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "fixture", harness: "browser", model: "fixture", host: "local" },
  };
  tokenStore.register(token, owner);
  const hub = new StudioHub({ studioDb });
  for (let i = 0; i < seedCount; i++) {
    const url = `https://example.org/source/${i}`;
    hub.ingestExtractedArtifact(owner, {
      scope: scopes[0],
      opId: `seed-${i}`,
      modality: "web_article",
      canonicalKey: `url:${url}`,
      rawSubmittedRef: url,
      whySaved: "Initial collection",
      title: `Archive ${i}`,
      extractorUsed: "fixture",
      ssrfPolicyOk: true,
      items: [{ itemKind: "web_article", text: `Synthetic source ${i}`, spans: [] }],
    });
  }
  const srv = await startStudioHttpServer({
    hub,
    tokenStore,
    host: "127.0.0.1",
    port: 0,
  });
  const page = await browser.newPage({
    viewport: { width, height: width < 600 ? 812 : 900 },
    locale: "pt-BR",
  });
  // Include HTTP headers and the still-open SSE stream without recording their contents.
  const sockets = new Set();
  const network = channel("http.server.request.start");
  const track = ({ socket }) => {
    if (socket.localPort === srv.port) sockets.add(socket);
  };
  network.subscribe(track);
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 400,
      downloadThroughput: 500000 / 8,
      uploadThroughput: 250000 / 8,
    });
    const errors = [];
    const requests = [];
    let phase = "boot";
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (r) => {
      if (!r.ok()) errors.push([r.status(), new URL(r.url()).pathname]);
    });
    // The on-demand panels load one second after the first render. On a slow runner that can land
    // inside the boot window, so their response is reported apart from what the start needed.
    const preload = { id: "", bytes: 0 };
    cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
      if (requestId === preload.id) preload.bytes = encodedDataLength;
    });
    cdp.on("Network.requestWillBeSent", ({ request, requestId }) => {
      if (request.url === `${srv.url}/panels.js`) preload.id = requestId;
      if (request.url.startsWith(srv.url)) requests.push([phase, new URL(request.url).pathname]);
    });
    await page.addInitScript(() => {
      window.shifts = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries())
          window.shifts.push({
            at: Math.round(e.startTime),
            value: e.value,
            recent: e.hadRecentInput,
            sources: e.sources.map((s) => ({
              id:
                s.node?.id ||
                s.node?.getAttribute?.("aria-labelledby") ||
                s.node?.parentElement?.id ||
                s.node?.nodeName,
              from: s.previousRect.toJSON(),
              to: s.currentRect.toJSON(),
            })),
          });
      }).observe({ type: "layout-shift", buffered: true });
    });
    const checkpoints = [];
    const total = (key) => [...sockets].reduce((sum, socket) => sum + socket[key], 0);
    let previousSent = 0;
    let previousReceived = 0;
    const record = async () => {
      const entry = await page.evaluate(() => ({
        ms: Math.round(performance.now()),
        overflow: Math.max(
          0,
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
          document.body.scrollWidth - document.body.clientWidth,
        ),
        shifts: window.shifts.splice(0),
      }));
      const received = total("bytesWritten") - previousReceived;
      const sent = total("bytesRead") - previousSent;
      assert(received > 0 && sent > 0);
      checkpoints.push({ phase, received, sent, count: requests.length, ...entry });
    };
    const click = (selector) => page.locator(selector).first().click();
    const navigate = async (name) => {
      phase = name;
      if (!(await page.locator(`#tab-${name}`).isVisible())) await click("#nav-toggle");
      await click(`#tab-${name}`);
      await page.locator(`#panel-${name}`).waitFor();
    };
    const settle = async () => {
      await page.waitForTimeout(1050);
      await record();
    };
    await page.goto(`${srv.url}/#token=${token}`);
    await page
      .locator('#sse-indicator[data-state="online"]')
      .waitFor({ timeout: 20000, state: "attached" });
    await page.locator("#stat-artifacts").filter({ hasText: /[0-9]/ }).waitFor();
    assert.equal(
      await page.textContent("#stat-artifacts"),
      seedCount === 100 ? "100+" : String(seedCount),
    );
    await record();
    const bootPreload = preload.bytes;
    const bootRequests = requests.filter(([, path]) => path !== "/panels.js").length;
    if (process.env.UI_SHOTS)
      await page.screenshot({ path: `${process.env.UI_SHOTS}/${width}.png` });
    await navigate("inbox");
    await settle();
    phase = "invalid";
    await click("#ingest-form button[type=submit]");
    await page.locator("#err-ingest-text").waitFor();
    await settle();
    phase = "capture";
    await page.selectOption("#ingest-modality", "agent_note");
    await page.fill("#ingest-title", "Test note");
    await page.fill("#ingest-text", "Jacaranda botanical sample from the orchard.");
    await page.fill("#ingest-why", "Para validar a pesquisa do Studio");
    await click("#ingest-form button[type=submit]");
    await page
      .locator("#artifacts-tbody")
      .getByText("Test note", { exact: true })
      .first()
      .waitFor({ timeout: 12000 });
    await settle();
    phase = "zoom";
    await page
      .locator("#artifacts-tbody")
      .getByRole("button", { name: "Abrir", exact: true })
      .first()
      .click();
    await page.locator("#zoom-dialog[open]").waitFor();
    // Native modal dismissal requires a trusted browser key, not a synthetic DOM event.
    await page.getByRole("dialog", { name: "Evidência completa" }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#zoom-dialog").waitFor({ state: "hidden" });
    await settle();
    for (const name of tabs.slice(1).concat("inbox")) {
      await navigate(name);
      if (name === "search") {
        await page.fill("#search-query", "Jacaranda");
        await click("#search-form button[type=submit]");
        await page.locator("#search-results-list article").first().waitFor();
      }
      await settle();
    }
    phase = "purge-plan";
    await page.getByRole("button", { name: "Apagar", exact: true }).first().click();
    await page.locator("#purge-dialog[open]").waitFor();
    await page.getByRole("dialog", { name: "Apagar de forma verificável" }).waitFor();
    await click("#purge-cancel-btn");
    await settle();
    await navigate("overview");
    await settle();
    const paint = await page.evaluate(
      () => performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
    );
    console.log(
      JSON.stringify({ width, run, seedCount, paint, bootPreload, checkpoints, requests, errors }),
    );
    const boot = checkpoints[0];
    const end = checkpoints.at(-1);
    assert(bootRequests <= 4 && boot.sent + boot.received - bootPreload < 27000);
    assert(requests.some(([step, path]) => step === "overview" && path === "/api/overview"));
    assert(
      end.sent + end.received < (seedCount ? 85000 : 60000),
      "console transfer budget exceeded",
    );
    for (const entry of checkpoints) {
      assert.equal(entry.overflow, 0, entry.phase);
      assert.equal(entry.shifts.length, 0, entry.phase);
    }
    phase = "keyboard";
    if (run === 0) await checkTrailingRefresh(page);
    await page.evaluate(patterns);
    // Drive the SDK's keyboard and ARIA checks after the measured flow.
    if (width < 900) {
      await page.evaluate(() => globalThis.verifyMenu());
      if (!(await page.locator("#tab-overview").isVisible())) await click("#nav-toggle");
    }
    await page.evaluate(() => globalThis.verifyWorkspace());
    assert.equal(await page.getByRole("tab", { selected: true }).count(), 1);
    for (const theme of ["dark", "light", "system"]) {
      const choice = page.locator(`[data-theme-choice=${theme}]`);
      await choice.press("Space");
      assert.equal(await choice.getAttribute("aria-pressed"), "true");
    }
    assert.equal(
      await page.locator("button:visible").count(),
      (await page.getByRole("button", { name: /\S/ }).count()) +
        (await page.getByRole("tab", { name: /\S/ }).count()),
    );
    const assertCleanWindow = async (label) => {
      const check = await page.evaluate(() => ({
        overflow: Math.max(
          0,
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
          document.body.scrollWidth - document.body.clientWidth,
        ),
        shifts: window.shifts.splice(0),
      }));
      assert.equal(check.overflow, 0, `${label} overflow`);
      assert.deepEqual(check.shifts, [], `${label} shifts`);
    };
    await assertCleanWindow("tabs-and-themes");

    // Verify zero layout shifts across form validation, modal patterns, eval execution, and policy toggles.
    const opened = page.waitForResponse("**/api/inbox");
    await navigate("inbox");
    await (await opened).finished();
    if (run === 0) {
      await checkSplitSnapshot(page, srv, owner);
      await page.waitForTimeout(300);
    }
    await page.fill("#ingest-url", "ftp://bad");
    await click("#ingest-form button[type=submit]");
    await page.locator("#err-ingest-url").waitFor();
    await assertCleanWindow("invalid-url");
    await page.fill("#ingest-url", "");

    await navigate("search");
    await page.waitForTimeout(250);
    await page.fill("#search-query", "");
    await click("#search-form button[type=submit]");
    await page.locator("#err-search-query").waitFor();
    await assertCleanWindow("empty-search");

    await navigate("inbox");
    await page.waitForTimeout(250);
    const zoomTrigger = page
      .locator("#artifacts-tbody")
      .getByRole("button", { name: "Abrir", exact: true })
      .first();
    await zoomTrigger.click();
    await page.locator("#zoom-dialog[open]").waitFor();
    assert(
      await page.evaluate(() => {
        const d = document.getElementById("zoom-dialog");
        return (
          d?.getAttribute("aria-modal") === "true" &&
          d?.getAttribute("aria-labelledby") === "zoom-dialog-title" &&
          Boolean(d?.contains(document.activeElement))
        );
      }),
    );
    await page.keyboard.press("Escape");
    await page.locator("#zoom-dialog").waitFor({ state: "hidden" });
    await assertCleanWindow("zoom-dialog-pattern");

    await page.getByRole("button", { name: "Apagar", exact: true }).first().click();
    await page.locator("#purge-dialog[open]").waitFor();
    assert(
      await page.evaluate(() => {
        const d = document.getElementById("purge-dialog");
        return (
          d?.getAttribute("aria-modal") === "true" &&
          d?.getAttribute("aria-labelledby") === "purge-dialog-title" &&
          Boolean(d?.contains(document.activeElement))
        );
      }),
    );
    await click("#purge-form button[type=submit]");
    await page.locator("#err-purge-token").waitFor();
    await click("#purge-cancel-btn");
    await page.locator("#purge-dialog").waitFor({ state: "hidden" });
    await assertCleanWindow("purge-dialog-pattern");

    await navigate("eval");
    await page.waitForTimeout(250);
    await click("#btn-run-eval");
    await page.locator("#eval-runs-tbody td.cell-mono").first().waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    await assertCleanWindow("run-eval");

    await navigate("governance");
    await page.waitForTimeout(250);
    const policyBtn = page.locator("#policies-tbody button").first();
    await policyBtn.waitFor();
    await policyBtn.click();
    await page
      .locator("#live-status")
      .filter({ hasText: /Política/ })
      .waitFor();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/policies/") && r.ok()),
      policyBtn.click(),
    ]);
    await page.waitForTimeout(300);
    await assertCleanWindow("policy-toggle");

    await navigate("overview");
    await settle();
    const keyboard = checkpoints.at(-1);
    console.log(JSON.stringify({ width, run, keyboard }));
    assert.equal(keyboard.shifts.length, 0);
    assert.equal(keyboard.overflow, 0);
    assert.deepEqual(errors, []);
    await page.goto("about:blank");
    // HTTP keep-alive sockets can also serve the next document.
    previousSent = total("bytesRead");
    previousReceived = total("bytesWritten");
    requests.length = 0;
    checkpoints.length = 0;
    phase = "manual";
    await page.goto(`${srv.url}/manual.html`);
    await page.evaluate(() => document.fonts.ready);
    await settle();
    if (run === 0) {
      phase = "contents";
      if (width < 900) {
        await page.evaluate(patterns);
        await page.evaluate(() => globalThis.verifyManualToc());
        if ((await page.getAttribute("#toc-toggle", "aria-expanded")) !== "true") {
          await click("#toc-toggle");
        }
        await page.keyboard.press("Escape");
        assert.equal(await page.getAttribute("#toc-toggle", "aria-expanded"), "false");
      }
      for (const href of await page
        .locator(".toc a")
        .evaluateAll((links) => links.map((a) => a.hash))) {
        if (width < 900) await click("#toc-toggle");
        await click(`.toc a[href="${href}"]`);
        await page.waitForFunction((hash) => location.hash === hash, href);
        const top = await page.locator(href).evaluate((el) => el.getBoundingClientRect().top);
        assert(top >= (width < 900 ? 70 : 0), href);
      }
      await settle();
    }
    console.log(JSON.stringify({ width, run, manual: checkpoints, requests, errors }));
    assert(checkpoints[0].received + checkpoints[0].sent < 30000);
    assert.deepEqual(errors, []);
    for (const entry of checkpoints) {
      assert.equal(entry.overflow, 0, entry.phase);
      assert.equal(entry.shifts.length, 0, entry.phase);
    }
  } finally {
    network.unsubscribe(track);
    await page.close();
    await srv.close();
    await studioDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
async function checkEnglishLocale() {
  const dir = mkdtempSync(join(tmpdir(), "rst-ui-en-"));
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  const tokenStore = new TokenPolicyStore();
  tokenStore.register(generateCsprngToken(), {
    id: "owner",
    scopes: ["research/global"],
    readable: ["research/global"],
    writable: ["research/global"],
    owned: ["research/global"],
    promotable: ["research/global"],
    pinnable: ["research/global"],
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "fixture", harness: "browser", model: "fixture", host: "local" },
  });
  const srv = await startStudioHttpServer({
    hub: new StudioHub({ studioDb }),
    tokenStore,
    host: "127.0.0.1",
    port: 0,
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  try {
    const errs = [];
    page.on("pageerror", (e) => errs.push(e.message));
    await page.addInitScript(() => {
      window.enShifts = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) if (!e.hadRecentInput) window.enShifts.push(e.value);
      }).observe({ type: "layout-shift", buffered: true });
    });
    await page.goto(srv.url, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.documentElement.lang === "en");
    await page.waitForFunction(
      () => document.getElementById("h-connect")?.textContent === "Sign in to Studio",
    );
    await page.click('[data-lang-choice="pt-BR"]');
    await page.waitForFunction(() => document.documentElement.lang === "pt-BR");
    await page.waitForFunction(
      () => document.getElementById("h-connect")?.textContent === "Entre no Studio",
    );
    await page.click('[data-lang-choice="en"]');
    await page.waitForFunction(
      () => document.getElementById("h-connect")?.textContent === "Sign in to Studio",
    );
    assert.deepEqual(await page.evaluate(() => window.enShifts), []);
    await page.goto(`${srv.url}/manual.html`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => document.querySelector("h1")?.textContent === "User manual");
    await page.click('[data-lang-choice="pt-BR"]');
    await page.waitForFunction(
      () => document.querySelector("h1")?.textContent === "Manual do usuário",
    );
    await page.click('[data-lang-choice="en"]');
    await page.waitForFunction(() => document.querySelector("h1")?.textContent === "User manual");
    assert.deepEqual(errs, []);
    console.log(JSON.stringify({ localeCheck: "en-US", ok: true }));
  } finally {
    await page.close();
    await srv.close();
    await studioDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  for (let run = 0; run < samples; run++)
    await Promise.all([measure(375, run), measure(1440, run)]);
  await Promise.all([
    checkEnglishLocale(),
    checkPartialPages(browser),
    checkPartialPages(browser, { expectShifts: true }),
  ]);
} finally {
  await browser.close();
}
