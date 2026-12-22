// A browser may paint while a page is still arriving. Stop the HTML at many points, let the browser
// paint, send the rest, and require that nothing already on screen moves.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const CUTS = 12;
const PAGES_AT_ONCE = 6;
const PAINT_LIMIT_MS = 1500;

/** Evenly spaced element starts, plus every group in the top bar, where the parser once yielded. */
function cutPoints(html) {
  const body = html.indexOf("<body");
  const starts = [
    ...html.matchAll(/<(?:div|section|header|main|button|article|nav|h1|h2|p|form)\b/g),
  ]
    .map((match) => match.index)
    .filter((index) => index > body);
  const spaced = Array.from(
    { length: CUTS },
    (_, i) => starts[Math.floor((i * starts.length) / CUTS)],
  );
  const bar = [...html.matchAll(/<fieldset class="theme-switch"/g)].map((match) => match.index);
  assert(spaced.length === CUTS && bar.length === 2);
  return [...spaced, ...bar];
}

async function openPage(browser) {
  const page = await browser.newPage({ locale: "pt-BR" });
  await page.addInitScript(() => {
    // A stored session is the usual start, and here the server refuses it.
    sessionStorage.setItem("studio-bearer-token", "x".repeat(43));
    window.shifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        window.shifts.push([
          entry.value,
          ...entry.sources.map(({ node }) => node?.id || node?.className || node?.nodeName),
        ]);
    }).observe({ type: "layout-shift", buffered: true });
  });
  return page;
}

/** Send the first part, wait until it is on screen, send the rest, then read what moved. */
async function loadInTwoParts(page, url, width, sendRest) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(url, { waitUntil: "commit" });
  const painted = await page
    .waitForFunction(() => performance.getEntriesByName("first-contentful-paint").length, null, {
      polling: 25,
      timeout: PAINT_LIMIT_MS,
    })
    .then(() => true)
    .catch(() => false);
  sendRest(url);
  await page.waitForLoadState("load");
  // The console has handled the refused session once the restoring mark is gone.
  if (url.includes("/index?"))
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-restoring"));
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  return { painted, shifts: await page.evaluate(() => window.shifts) };
}

export async function checkPartialPages(browser, { expectShifts = false } = {}) {
  const pages = new Map(
    ["index", "manual"].map((name) => {
      const html = readFileSync(new URL(`../dist/ui/${name}.html`, import.meta.url), "utf8");
      // The control removes the guard: without it the same cuts must move the page.
      return [name, expectShifts ? html.replace(/<link rel="expect"[^>]*>/, "") : html];
    }),
  );
  const waiting = new Map();
  const sendRest = (url) => waiting.get(new URL(url).search)();
  const server = createServer((req, res) => {
    const { pathname, search, searchParams } = new URL(req.url, "http://localhost");
    const html = pages.get(pathname.slice(1));
    if (!html) {
      res.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"unauthorized"}');
      return;
    }
    const cut = Number(searchParams.get("cut"));
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.write(html.slice(0, cut));
    waiting.set(search, () => res.end(html.slice(cut)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    // The control only needs the cuts inside the top bar, which cutPoints puts last.
    const cases = [...pages].flatMap(([name, html]) =>
      cutPoints(html)
        .slice(expectShifts ? -2 : 0)
        .flatMap((cut) => [375, 1440].map((width) => ({ name, cut, width }))),
    );
    const moved = [];
    let paintedEarly = 0;
    let next = 0;
    await Promise.all(
      Array.from({ length: PAGES_AT_ONCE }, async () => {
        const page = await openPage(browser);
        while (next < cases.length) {
          const { name, cut, width } = cases[next++];
          const url = `http://127.0.0.1:${server.address().port}/${name}?cut=${cut}&case=${name}-${width}`;
          const { painted, shifts } = await loadInTwoParts(page, url, width, sendRest);
          if (painted) paintedEarly += 1;
          if (shifts.length) moved.push({ name, cut, width, shifts });
        }
        await page.close();
      }),
    );
    console.log(
      JSON.stringify({
        partialPages: cases.length,
        paintedEarly,
        moved: moved.length,
        expectShifts,
      }),
    );
    if (expectShifts) {
      assert(moved.length > 0, "the control did not move");
      return;
    }
    assert(paintedEarly > 0, "nothing was on screen before the rest arrived");
    assert.deepEqual(moved, []);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
