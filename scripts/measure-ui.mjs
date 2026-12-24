// Drives the built console and manual in Chrome on a slow connection with the cache off. Every flow
// has its own server, vault and page, so all of them run at once.
// Usage: UI_SEED_COUNT=100 node scripts/measure-ui.mjs [samples]
// UI_FLOWS=english runs only the flows whose name starts that way.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { openStudioDatabase } from "../dist/db/database.js";
import { createStudioHub } from "../dist/db/hub.js";
import { generateCsprngToken, TokenPolicyStore } from "../dist/security/policy.js";
import { startStudioHttpServer } from "../dist/server/http.js";
import { checkPartialPages, HANG_MS } from "./partial-page.mjs";

const seedCount = Number(process.env.UI_SEED_COUNT ?? 0);
assert(Number.isInteger(seedCount) && seedCount >= 0 && seedCount <= 100);
const samples = Number(process.argv[2] ?? 3);
assert(Number.isInteger(samples) && samples > 0);
const patterns = execFileSync("bun", ["build", "scripts/ui-patterns.js", "--format=iife"], {
  encoding: "utf8",
});
const browser = await chromium.launch({ channel: "chrome" });

const WIDTHS = [375, 1440];
const isPhone = (width) => width < 900;
const SCOPES = ["research/global"];
const OWNER = {
  id: "fixture",
  readable: SCOPES,
  writable: SCOPES,
  owned: SCOPES,
  promotable: SCOPES,
  pinnable: SCOPES,
  trustCeiling: "owner",
  cleanRoomMode: "standard",
  actorKind: "human",
  provenance: { agent: "fixture", harness: "browser", model: "fixture", host: "local" },
};
const AGENT = {
  ...OWNER,
  id: "agent",
  owned: [],
  promotable: [],
  pinnable: [],
  trustCeiling: "agent",
  actorKind: "agent",
};

const webArticle = (url, title) => ({
  scope: SCOPES[0],
  opId: url,
  modality: "web_article",
  canonicalKey: `url:${url}`,
  rawSubmittedRef: url,
  whySaved: "Initial collection",
  title,
  items: [{ itemKind: "web_article", text: `Synthetic text of ${title}` }],
});

function seed(hub, count) {
  for (let i = 0; i < count; i++) {
    const url = `https://example.org/source/${i}`;
    hub.ingestExtractedArtifact(OWNER, webArticle(url, `Archive ${i}`));
  }
}

/** Record every shift with the elements that moved and where they went. */
function observeShifts() {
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
}

/** Start one Studio and one slow page, run `flow`, and require a page without errors. */
async function withStudio({ width, seeds = seedCount, locale = "pt-BR", principal = OWNER }, flow) {
  const dir = mkdtempSync(join(tmpdir(), "studio-ui-"));
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  const tokenStore = new TokenPolicyStore();
  const token = generateCsprngToken();
  tokenStore.register(token, principal);
  const hub = createStudioHub({ studioDb });
  seed(hub, seeds);
  const srv = await startStudioHttpServer({ hub, tokenStore, host: "127.0.0.1", port: 0 });
  const page = await browser.newPage({
    viewport: { width, height: isPhone(width) ? 812 : 900 },
    locale,
  });
  page.setDefaultTimeout(HANG_MS);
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
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (r) => {
      if (!r.ok()) errors.push([r.status(), new URL(r.url()).pathname]);
    });
    await page.addInitScript(observeShifts);
    const total = (key) => [...sockets].reduce((sum, socket) => sum + socket[key], 0);
    const studio = {
      page,
      srv,
      token,
      sockets,
      errors,
      requests,
      phase: "boot",
      checkpoints: [],
    };
    cdp.on("Network.requestWillBeSent", ({ request }) => {
      if (request.url.startsWith(srv.url))
        requests.push([studio.phase, new URL(request.url).pathname]);
    });
    const click = (selector) => page.locator(selector).first().click();
    const readWindow = () =>
      page.evaluate(() => ({
        ms: Math.round(performance.now()),
        overflow: Math.max(
          0,
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
          document.body.scrollWidth - document.body.clientWidth,
        ),
        shifts: window.shifts.splice(0),
      }));
    Object.assign(studio, {
      click,
      async open() {
        await page.goto(`${srv.url}/#token=${token}`);
        await page.locator('#sse-indicator[data-state="online"]').waitFor({ state: "attached" });
        const streams = requests.filter(([, path]) => path === "/api/events");
        assert.equal(streams.length, 1, "the live stream needed more than one attempt");
        await page.locator("#stat-artifacts").filter({ hasText: /[0-9]/ }).waitFor();
      },
      async navigate(name) {
        studio.phase = name;
        if (!(await page.locator(`#tab-${name}`).isVisible())) await click("#nav-toggle");
        await click(`#tab-${name}`);
        await page.locator(`#panel-${name}`).waitFor();
      },
      async record() {
        const received = total("bytesWritten");
        const sent = total("bytesRead");
        assert(received > 0 && sent > 0);
        const { phase } = studio;
        studio.checkpoints.push({
          phase,
          received,
          sent,
          count: requests.length,
          ...(await readWindow()),
        });
      },
      async settle() {
        await page.waitForTimeout(1050);
        await studio.record();
      },
      async assertStill(label) {
        const { overflow, shifts } = await readWindow();
        assert.equal(overflow, 0, `${label} overflow`);
        assert.deepEqual(shifts, [], `${label} shifts`);
      },
      async fillNote(title, text) {
        await page.selectOption("#ingest-modality", "agent_note");
        await page.fill("#ingest-title", title);
        await page.fill("#ingest-text", text);
        await page.fill("#ingest-why", "Para validar a tela do Studio");
      },
      /** A second writer: the page learns about this note only through the live stream. */
      writeNote: (title) =>
        srv.runner.submitAndWait(OWNER, {
          scope: SCOPES[0],
          opId: title,
          modality: "agent_note",
          title,
          text: `${title} arrived from another writer.`,
          whySaved: "Exercise the live stream",
        }),
      async writeFromAnotherProcess(title) {
        const other = openStudioDatabase({
          dbPath: join(dir, "studio.db"),
          vaultDir: join(dir, "vault"),
        });
        const url = `https://example.org/${encodeURIComponent(title)}`;
        createStudioHub({ studioDb: other }).ingestExtractedArtifact(OWNER, webArticle(url, title));
        await other.close();
      },
      note: (title) =>
        page.locator("#artifacts-tbody").getByText(title, { exact: true }).first().waitFor(),
    });
    await flow(studio);
    assert.deepEqual(errors, []);
    for (const entry of studio.checkpoints) {
      assert.equal(entry.overflow, 0, entry.phase);
      assert.deepEqual(entry.shifts, [], entry.phase);
    }
  } finally {
    network.unsubscribe(track);
    await page.close();
    await srv.close();
    await studioDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every panel once, with byte, request and first-paint numbers. */
const consoleFlow = (width) =>
  withStudio({ width }, async (studio) => {
    const { page, click, navigate, settle, checkpoints, requests } = studio;
    // The page asks for its panel code one second after the first render. On a slow runner that is
    // before the start is measured, so the server gets the request only afterwards.
    const booted = Promise.withResolvers();
    await page.route("**/panels.js", async (route) => {
      await booted.promise;
      await route.continue();
    });
    await studio.open();
    assert.equal(
      await page.textContent("#stat-artifacts"),
      seedCount === 100 ? "100+" : String(seedCount),
    );
    await studio.record();
    booted.resolve();
    const bootRequests = requests.filter(([, path]) => path !== "/panels.js").length;
    if (process.env.UI_SHOTS)
      await page.screenshot({ path: `${process.env.UI_SHOTS}/${width}.png` });

    await navigate("inbox");
    await settle();
    studio.phase = "invalid";
    await click("#ingest-form button[type=submit]");
    await page.locator("#err-ingest-text").waitFor();
    await settle();
    studio.phase = "capture";
    await studio.fillNote("Test note", "Jacaranda botanical sample from the orchard.");
    await click("#ingest-form button[type=submit]");
    await studio.note("Test note");
    await settle();
    studio.phase = "zoom";
    await page.getByRole("button", { name: "Abrir", exact: true }).first().click();
    await page.locator("#zoom-dialog[open]").waitFor();
    // Native modal dismissal requires a trusted browser key, not a synthetic DOM event.
    await page.getByRole("dialog", { name: "Evidência completa" }).waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#zoom-dialog").waitFor({ state: "hidden" });
    await settle();
    for (const name of ["search", "dossiers", "promotion", "governance", "reuse", "inbox"]) {
      await navigate(name);
      if (name === "search") {
        await page.fill("#search-query", "Jacaranda");
        await click("#search-form button[type=submit]");
        await page.locator("#search-results-list article").first().waitFor();
      }
      await settle();
    }
    studio.phase = "purge-plan";
    await page.getByRole("button", { name: "Apagar", exact: true }).first().click();
    await page.locator("#purge-dialog[open]").waitFor();
    await page.getByRole("dialog", { name: "Apagar de forma verificável" }).waitFor();
    await click("#purge-cancel-btn");
    await settle();
    await navigate("overview");
    // Captured while this area was hidden.
    await page.locator("#overview-recent").getByText("Test note", { exact: true }).waitFor();
    await settle();

    const paint = await page.evaluate(
      () => performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
    );
    console.log(JSON.stringify({ flow: "console", width, seedCount, paint, checkpoints }));
    const boot = checkpoints[0];
    const end = checkpoints.at(-1);
    assert(bootRequests <= 4 && boot.sent + boot.received < 27000);
    // Nothing changed since the page last read it, so going back costs no request.
    assert.deepEqual(
      requests.filter(([step]) => step === "overview"),
      [],
    );
    assert(
      end.sent + end.received < (seedCount ? 85000 : 60000),
      "console transfer budget exceeded",
    );
  });

/** Keyboard, themes, bad input and dialogs, with the page still after each one. */
const interactionFlow = (width) =>
  withStudio({ width }, async (studio) => {
    const { page, click, navigate, assertStill } = studio;
    await studio.open();
    await page.evaluate(patterns);
    if (isPhone(width)) {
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
    await assertStill("tabs-and-themes");

    await navigate("inbox");
    await page.fill("#ingest-url", "ftp://bad");
    await click("#ingest-form button[type=submit]");
    await page.locator("#err-ingest-url").waitFor();
    await assertStill("invalid-url");
    await page.fill("#ingest-url", "");

    // Two submits before the first answer must send one capture.
    let captures = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/ingest")) captures += 1;
    });
    await studio.fillNote("Double submit", "One press or two, one capture.");
    await page.evaluate(() => {
      const form = document.getElementById("ingest-form");
      form.requestSubmit();
      form.requestSubmit();
    });
    await studio.note("Double submit");
    assert.equal(captures, 1, "a second submit sent a second capture");

    await navigate("search");
    assert.equal(await page.locator('#search-form [name="mode"]').count(), 0);
    await page.fill("#search-query", "");
    await click("#search-form button[type=submit]");
    await page.locator("#err-search-query").waitFor();
    await assertStill("empty-search");

    await navigate("inbox");
    const dialogHasFocus = (name) =>
      page.evaluate((id) => {
        const dialog = document.getElementById(id);
        return (
          dialog?.getAttribute("aria-modal") === "true" &&
          dialog.getAttribute("aria-labelledby") === `${id}-title` &&
          dialog.contains(document.activeElement)
        );
      }, name);
    await page.getByRole("button", { name: "Abrir", exact: true }).first().click();
    await page.locator("#zoom-dialog[open]").waitFor();
    assert(await dialogHasFocus("zoom-dialog"));
    await page.keyboard.press("Escape");
    await page.locator("#zoom-dialog").waitFor({ state: "hidden" });
    await assertStill("zoom-dialog-pattern");

    await page.getByRole("button", { name: "Apagar", exact: true }).first().click();
    await page.locator("#purge-dialog[open]").waitFor();
    assert(await dialogHasFocus("purge-dialog"));
    await click("#purge-form button[type=submit]");
    await page.locator("#err-purge-token").waitFor();
    await click("#purge-cancel-btn");
    await page.locator("#purge-dialog").waitFor({ state: "hidden" });
    await assertStill("purge-dialog-pattern");

    await navigate("reuse");
    await page.locator("#cemetery-tbody td.cell-strong").first().waitFor();
    await assertStill("reuse");

    await navigate("governance");
    // The label names the next policy, so it must follow each change there and back.
    const policy = (label) => page.getByRole("button", { name: label, exact: true }).first();
    const [now, next] = ["Mudar para Estrita (MIT)", "Mudar para Padrão"];
    await policy(now).click();
    await page
      .locator("#live-status")
      .filter({ hasText: /Política/ })
      .waitFor();
    await policy(next).click();
    await policy(now).waitFor();
    await page.waitForTimeout(300);
    await assertStill("policy-toggle");
    await navigate("overview");
    await studio.settle();
    console.log(JSON.stringify({ flow: "interaction", width, ok: true }));
  });

/** Two more clicks during a slow refresh ask for one more read, not two. */
async function checkTrailingRefresh({ page }) {
  const release = Promise.withResolvers();
  let calls = 0;
  const started = page.waitForRequest("**/api/overview");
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
    const response = page.waitForResponse("**/api/overview");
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
async function checkSplitSnapshot(studio) {
  const { page } = studio;
  const inbox = page.waitForResponse("**/api/inbox");
  let overviewReads = 0;
  const route = async (request) => {
    if (++overviewReads === 1) {
      await inbox;
      await studio.writeNote("Concurrent note");
    }
    await request.continue();
  };
  await page.route("**/api/overview", route);
  try {
    await studio.fillNote("Snapshot fixture", "An update can arrive between two reads.");
    await studio.click("#ingest-form button[type=submit]");
    const first = await inbox;
    const next = await page.waitForResponse("**/api/inbox");
    const number = (response) => Number(response.headers()["x-event-seq"].split(".")[1]);
    assert(number(next) > number(first));
    await studio.note("Concurrent note");
    assert.equal(overviewReads, 1);
  } finally {
    await page.unroute("**/api/overview", route);
  }
}

/** The page shows what another writer did, whatever happened to its stream meanwhile. */
const liveFlow = (width) =>
  withStudio({ width, seeds: 0 }, async (studio) => {
    const { page, sockets, navigate, assertStill } = studio;
    const count = (value) =>
      page
        .locator("#stat-artifacts")
        .filter({ hasText: new RegExp(`^${value}$`) })
        .waitFor();
    // Written after the overview read and before the subscription: no event is ever sent for it.
    const overview = page.waitForResponse("**/api/overview");
    await page.route(
      "**/api/events?*",
      async (request) => {
        await (await overview).finished();
        await studio.writeNote("Between read and subscription");
        await request.continue();
      },
      { times: 1 },
    );
    await studio.open();
    await count(1);

    await checkTrailingRefresh(studio);

    // Hold the next subscription so a fast retry cannot hide the offline state or receive the note.
    const reconnect = Promise.withResolvers();
    await page.route("**/api/events?*", (route) => reconnect.promise.then(() => route.continue()), {
      times: 1,
    });
    for (const socket of sockets) socket.destroy();
    try {
      await page.locator('#sse-indicator[data-state="offline"]').waitFor({ state: "attached" });
      await studio.writeNote("While disconnected");
    } finally {
      reconnect.resolve();
    }
    await page.locator('#sse-indicator[data-state="online"]').waitFor({ state: "attached" });
    await count(2);
    await assertStill("reconnect");

    // A restarted server numbers events below what the page already read.
    await page.route(
      "**/api/events?*",
      (request) =>
        request.fulfill({
          contentType: "text/event-stream",
          body: "id: restarted.1\nevent: snapshot\ndata: null\n\n",
        }),
      { times: 1 },
    );
    const reread = page.waitForRequest("**/api/overview");
    for (const socket of sockets) socket.destroy();
    await reread;
    await page.locator('#sse-indicator[data-state="online"]').waitFor({ state: "attached" });

    const opened = page.waitForResponse("**/api/inbox");
    await navigate("inbox");
    await (await opened).finished();
    await checkSplitSnapshot(studio);

    // An agent on stdio writes from its own process, which publishes no event here.
    await studio.writeFromAnotherProcess("From another process");
    await studio.note("From another process");

    // A page that only listens stays silent. A read that caused an event would loop.
    await page.waitForTimeout(1500);
    const before = studio.requests.length;
    await page.waitForTimeout(2500);
    assert.equal(studio.requests.length, before, "an idle page kept asking");
    console.log(JSON.stringify({ flow: "live", width, ok: true }));
  });

/** Nobody but the owner is told about a write of unknown scope, so opening an area always asks. */
const agentFlow = () =>
  withStudio({ width: 1440, seeds: 0, principal: AGENT }, async (studio) => {
    const { navigate, requests } = studio;
    await studio.open();
    await navigate("inbox");
    await studio.writeNote("Announced to its readers");
    await studio.note("Announced to its readers");
    await navigate("overview");
    await studio.settle();
    const before = requests.length;
    await studio.writeFromAnotherProcess("From another process");
    await studio.page.waitForTimeout(2500);
    assert.equal(requests.length, before, "an agent's page heard of a write of unknown scope");
    await navigate("inbox");
    await studio.note("From another process");
    console.log(JSON.stringify({ flow: "agent", ok: true }));
  });

const manualFlow = (width) =>
  withStudio({ width, seeds: 0 }, async (studio) => {
    const { page, srv, click, checkpoints } = studio;
    studio.phase = "manual";
    await page.goto(`${srv.url}/manual.html`);
    await studio.settle();
    studio.phase = "contents";
    if (isPhone(width)) {
      await page.evaluate(patterns);
      await page.evaluate(() => globalThis.verifyManualToc());
      if ((await page.getAttribute("#toc-toggle", "aria-expanded")) !== "true")
        await click("#toc-toggle");
      await page.keyboard.press("Escape");
      assert.equal(await page.getAttribute("#toc-toggle", "aria-expanded"), "false");
    }
    for (const href of await page
      .locator(".toc a")
      .evaluateAll((links) => links.map((a) => a.hash))) {
      if (isPhone(width)) await click("#toc-toggle");
      await click(`.toc a[href="${href}"]`);
      await page.waitForFunction((hash) => location.hash === hash, href);
      const top = await page.locator(href).evaluate((el) => el.getBoundingClientRect().top);
      assert(top >= (isPhone(width) ? 70 : 0), href);
    }
    await studio.settle();
    console.log(JSON.stringify({ flow: "manual", width, checkpoints }));
    assert(checkpoints[0].received + checkpoints[0].sent < 22000);
  });

/** Static texts of the page that the English dictionary does not have. */
async function untranslated() {
  const { TEXT } = await import("/i18n-en.js");
  const html = await (await fetch("/")).text();
  const { body } = new DOMParser().parseFromString(html, "text/html");
  for (const node of body.querySelectorAll("script, svg")) node.remove();
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const missing = [];
  while (walker.nextNode()) {
    const text = walker.currentNode.nodeValue.trim().replace(/\s+/g, " ");
    if (/\p{L}/u.test(text) && !TEXT.has(text)) missing.push(text);
  }
  return missing;
}

const englishFlow = (width) =>
  withStudio({ width, seeds: 2, locale: "en-US" }, async (studio) => {
    const { page, srv, assertStill } = studio;
    const shows = (selector, text) =>
      page.locator(selector).first().filter({ hasText: text }).waitFor();
    // Another language has other widths, so only the first view must not move.
    const switchBothWays = async (selector, pt, en) => {
      await shows(selector, en);
      await assertStill(en);
      await page.click('[data-lang-choice="pt-BR"]');
      await shows(selector, pt);
      await page.click('[data-lang-choice="en"]');
      await shows(selector, en);
      assert.equal(await page.evaluate(() => document.documentElement.lang), "en");
    };
    await page.goto(srv.url);
    await switchBothWays("#h-connect", "Entre no Studio", "Sign in to Studio");
    assert.deepEqual(await page.evaluate(untranslated), []);
    await page.goto(`${srv.url}/manual.html`);
    await switchBothWays("h1", "Manual do usuário", "User manual");
    await studio.open();
    for (const name of [
      "overview",
      "inbox",
      "search",
      "dossiers",
      "promotion",
      "governance",
      "reuse",
    ]) {
      await studio.navigate(name);
      await studio.settle();
    }
    console.log(JSON.stringify({ flow: "english", width, ok: true }));
  });

/** Off loopback, a link never signs anyone in, and an owner token never leaves the browser. */
const tokenFlow = () =>
  withStudio({ width: 1440, seeds: 0 }, async (studio) => {
    const { page, srv, token, errors, requests, navigate } = studio;
    const submit = async (value) => {
      await page.fill("#bearer-token-input", value);
      await page.click("#auth-form button[type=submit]");
    };
    const signedIn = () => page.locator("#stat-artifacts").filter({ hasText: /[0-9]/ }).waitFor();
    const panels = Promise.withResolvers();
    await page.route("**/panels.js", async (route) => {
      await panels.promise;
      await route.continue();
    });
    // A path that starts with two slashes looks like another host to a relative URL.
    await page.goto(`${srv.url}//elsewhere/#token=${token}`);
    await signedIn();
    assert.equal(await page.evaluate(() => location.hash), "", "the token stayed in the address");

    // This read and this action wait for their code. The next session must not run them.
    const drafts = page.locator(
      "#ingest-form :is([type=text], [type=url], textarea), #search-query",
    );
    const typed = () => drafts.evaluateAll((fields) => fields.map((field) => field.value).join(""));
    await drafts.evaluateAll((fields) => {
      for (const field of fields) field.value = "Unsent draft";
    });
    assert.notEqual(await typed(), "");
    await navigate("dossiers");
    await navigate("inbox");
    // Only a valid note would reach the server if the next session ran it.
    await page.evaluate(() => document.getElementById("ingest-form").reset());
    await studio.fillNote("Late note", "Written by the session that ends.");
    await page.click("#ingest-form button[type=submit]");
    await page.click("#btn-sign-out");
    await submit(token);
    await signedIn();
    assert.equal(await typed(), "", "the next session saw an unsent draft");
    assert.equal(await page.getAttribute("#ingest-form button[type=submit]", "aria-busy"), null);
    panels.resolve();
    const reuse = page.waitForResponse("**/api/cemetery");
    await navigate("reuse");
    await reuse;
    for (const old of ["/api/ingest", "/api/dossiers"])
      assert(!requests.some(([, path]) => path === old), `the next session sent ${old}`);

    const publicUrl = "https://studio.example.test";
    const sent = [];
    await page.route(`${publicUrl}/**`, async (route) => {
      const bearer = await route.request().headerValue("authorization");
      if (bearer) sent.push(bearer);
      const { pathname } = new URL(route.request().url());
      if (pathname.startsWith("/api/")) await route.fulfill({ json: {} });
      else await route.fulfill({ response: await route.fetch({ url: srv.url + pathname }) });
    });
    // Someone else's member token in a link would sign the reader into that account.
    await page.goto(`${publicUrl}/#token=${generateCsprngToken("rsm")}`);
    await page.locator("#auth-form").waitFor();
    assert.deepEqual(sent, [], "a link signed the reader in");
    await page.evaluate((owner) => sessionStorage.setItem("studio-bearer-token", owner), token);
    await page.reload();
    await submit(token);
    await page.locator("#err-token").waitFor();
    assert.deepEqual(sent, [], "an owner token left the browser");

    const member = generateCsprngToken("rsm");
    const [first] = await Promise.all([page.waitForRequest(`${publicUrl}/api/**`), submit(member)]);
    await first.response();

    assert.deepEqual([...new Set(sent)], [`Bearer ${member}`]);

    // Revoked right after /api/me accepted it: the stream says no before that answer arrives.
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(publicUrl);
    const refused = page.waitForResponse("**/api/events?*");
    await page.route("**/api/events?*", (route) => route.fulfill({ status: 401, json: {} }));
    await page.route("**/api/me", async (route) => {
      await (await refused).finished();
      await page.waitForTimeout(300);
      await route.fulfill({ json: { id: "member", readable: [], writable: [] } }).catch(() => {});
    });
    await submit(member);
    await page.locator("#err-token").waitFor();
    assert.equal(await page.getAttribute("body", "data-session"), "offline");
    assert.deepEqual(errors.splice(0), [[401, "/api/events"]]);
    console.log(JSON.stringify({ flow: "token", ok: true }));
  });

/** Code and answers that arrive late never replace what the person did or saw since. */
const lateFlow = () =>
  withStudio({ width: 1440, seeds: 2 }, async (studio) => {
    const { page, click, navigate, requests } = studio;
    const code = Promise.withResolvers();
    await page.route("**/panels.js", async (route) => {
      await code.promise;
      await route.continue();
    });
    await studio.open();
    await navigate("inbox");
    await studio.fillNote("Sent title", "First line\nSecond line");
    const capture = page.waitForRequest("**/api/ingest");
    await click("#ingest-form button[type=submit]");
    await page.fill("#ingest-title", "Typed later");
    await page.fill("#ingest-text", "Typed later");
    code.resolve();
    const { title, text } = (await capture).postDataJSON();
    assert.deepEqual([title, text], ["Sent title", "First line\nSecond line"]);
    await studio.note("Sent title");

    await navigate("search");
    const answered = Promise.withResolvers();
    const isSearch = (query) => (response) =>
      response.url().endsWith("/api/search") && response.request().postDataJSON().query === query;
    await page.route(
      "**/api/search",
      async (route) => {
        const response = await route.fetch();
        await answered.promise;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const search = async (query) => {
      await page.fill("#search-query", query);
      await click("#search-form button[type=submit]");
    };
    const results = page.locator("#search-results-list");
    const older = page.waitForResponse(isSearch("Archive"));
    await search("Archive");
    await search("Second line");
    await results.getByText("Second line").first().waitFor();
    answered.resolve();
    const firstSearch = await older;
    await firstSearch.finished();
    assert.equal("mode" in firstSearch.request().postDataJSON(), false);
    await page.waitForTimeout(300);
    assert.equal(await results.getByText("Archive").count(), 0, "an older search replaced a newer");

    // Searches change these counts without an event, so every visit asks.
    for (const visit of [1, 2]) {
      const counts = page.waitForResponse("**/api/cemetery");
      await navigate("reuse");
      await (await counts).finished();
      await navigate("search");
      assert.equal(requests.filter(([, path]) => path === "/api/cemetery").length, visit);
    }

    // A purge that could not clean the disk must not be reported as done.
    await page.route("**/api/purge/execute", async (route) => {
      const response = await route.fetch();
      const { receipt } = await response.json();
      await route.fulfill({ response, json: { receipt: { ...receipt, stateReached: "partial" } } });
    });
    await navigate("inbox");
    await page
      .locator("#artifacts-tbody tr")
      .filter({ hasText: "Sent title" })
      .getByRole("button", { name: "Apagar", exact: true })
      .click();
    await page.locator("#purge-dialog[open]").waitFor();
    const plan = await page.textContent("#purge-plan-summary");
    await page.fill("#purge-token-input", plan.split(" ").at(-1));
    await click("#purge-form button[type=submit]");
    await page.locator('#live-status[data-tone="error"]').getByText("incompleto").waitFor();
    assert.equal(await results.locator("article").count(), 0, "results still quote a purged note");
    console.log(JSON.stringify({ flow: "late", ok: true }));
  });

// A failed flow closes its page, which also rejects waits it never reached. Report the flow instead.
process.on("unhandledRejection", () => {});
const only = process.env.UI_FLOWS ?? "";
async function runAll(flows) {
  const results = await Promise.allSettled(flows.map(([, run]) => run()));
  results.forEach(({ reason }, i) => {
    if (!reason) return;
    console.error(`FAILED ${flows[i][0]}:`, reason);
    process.exitCode = 1;
  });
}
const atEachWidth = (name, flow) => WIDTHS.map((width) => [`${name} ${width}`, () => flow(width)]);
try {
  const flows = [
    ...atEachWidth("console", consoleFlow),
    ...atEachWidth("interaction", interactionFlow),
    ...atEachWidth("live", liveFlow),
    ...atEachWidth("manual", manualFlow),
    ...atEachWidth("english", englishFlow),
    ["agent", agentFlow],
    ["token", tokenFlow],
    ["late", lateFlow],
    ["partial pages", () => checkPartialPages(browser)],
    ["partial pages, control", () => checkPartialPages(browser, { expectShifts: true })],
  ].filter(([name]) => name.startsWith(only));
  assert(flows.length > 0, `no flow is named ${only}`);
  await runAll(flows);
  // More samples only add timing data, so they repeat the measured flow alone.
  for (let run = 1; run < samples && !only; run++)
    await runAll(atEachWidth("console", consoleFlow));
} finally {
  await browser.close();
}
