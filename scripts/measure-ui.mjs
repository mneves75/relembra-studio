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

const samples = Number(process.argv[2] ?? 3);
assert(Number.isInteger(samples) && samples > 0);
const patterns = execFileSync("bun", ["build", "scripts/ui-patterns.js", "--format=iife"], {
  encoding: "utf8",
});
const browser = await chromium.launch({ channel: "chrome" });
const tabs = ["inbox", "search", "dossiers", "promotion", "governance", "eval"];

async function measure(width, run) {
  const dir = mkdtempSync(join(tmpdir(), "studio-ui-"));
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  const tokenStore = new TokenPolicyStore();
  const token = generateCsprngToken();
  const scopes = ["research/global"];
  tokenStore.register(token, {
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
  });
  const srv = await startStudioHttpServer({
    hub: new StudioHub({ studioDb }),
    tokenStore,
    host: "127.0.0.1",
    port: 0,
  });
  const page = await browser.newPage({ viewport: { width, height: width < 600 ? 812 : 900 } });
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
    cdp.on("Network.requestWillBeSent", ({ request }) => {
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
    const record = async () => {
      const entry = await page.evaluate(() => ({
        ms: Math.round(performance.now()),
        overflow: document.documentElement.scrollWidth - innerWidth,
        shifts: window.shifts.splice(0),
      }));
      const total = (key) => [...sockets].reduce((sum, socket) => sum + socket[key], 0);
      const received = total("bytesWritten");
      const sent = total("bytesRead");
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
    await record();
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
    await page.locator("#artifacts-tbody button").first().waitFor({ timeout: 12000 });
    await settle();
    phase = "zoom";
    await page
      .locator("#artifacts-tbody")
      .getByRole("button", { name: "Abrir", exact: true })
      .first()
      .click();
    await page.locator("#zoom-dialog[open]").waitFor();
    await click("#zoom-close-btn");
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
    await click("#purge-cancel-btn");
    await settle();
    await navigate("overview");
    await settle();
    const paint = await page.evaluate(
      () => performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
    );
    console.log(JSON.stringify({ width, run, paint, checkpoints, requests, errors }));
    // Drive the SDK's keyboard and ARIA checks after the measured flow.
    if (width > 900) {
      await page.evaluate(patterns);
      await page.evaluate(() => globalThis.verifyWorkspace());
      assert.equal(await page.getByRole("tab", { selected: true }).count(), 1);
    }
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
    assert.deepEqual(errors, []);
  } finally {
    network.unsubscribe(track);
    await page.close();
    await srv.close();
    await studioDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  for (let run = 0; run < samples; run++)
    await Promise.all([measure(375, run), measure(1440, run)]);
} finally {
  await browser.close();
}
