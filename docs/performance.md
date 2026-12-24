# Studio performance and layout stability

## 0.12.0 candidate

Run `bun scripts/measure-search.ts` on a disposable local library. It creates 200 sources
with 25 short Portuguese passages each. It checks the row count and the expected
hit counts, warms each query once and reports median process CPU over ten searches.
On December 24, 2026, a miss took 4.432 ms, a term in ten sources took 4.017 ms,
and a common term took 5.879 ms. Capture averaged 3.076 ms of CPU per source.
The checkpointed database occupied 3,641,344 bytes. The short repeated passages
make this a regression check. The original 0.11 benchmark corpus was unavailable,
so these numbers cannot establish a speedup or compression ratio against 0.11.

After building, run `UI_SEED_COUNT=100 bun run measure:ui 3` in Chrome.
The three-run medians for 375 and 1440 px respectively were 25,299 and 25,300 bytes
at first render, 59,830 and 59,824 bytes for the full walk. Neither viewport
showed overflow or layout shifts. With zero sources the full walk transferred
53,869 and 53,875 bytes respectively.

## 0.11.0 console

Both builds were measured in uncached Chrome with 400 ms round trips, 500 kbit/s down and
250 kbit/s up. Bytes count HTTP/1.1 socket traffic in both directions on the hosted CI runner,
with 100 sources.

| | 0.10.0 | 0.11.0 | Change |
| --- | ---: | ---: | ---: |
| First render, requests | 7 | 4 | -3 |
| First render, bytes | 32,542 | 25,716 | -21% |
| Panel code after the first render, bytes | 0 | 6,240 | |
| Every area once, requests | 26 | 22 | -4 |
| Every area once, bytes | 66,962 | 62,019 | -7% |
| Reopening Overview, Capture or Dossiers when nothing changed, requests | 1 or more | 0 | |
| Manual, requests | 5 | 1 | -4 |
| Manual, bytes | 24,405 | 19,663 | -19% |

Time comes from 12 alternating pairs of both builds on one machine, because separate runs on a
shared host differ more than the builds do. The new build was faster in all 12.

| Median | 0.10.0 | 0.11.0 | Change |
| --- | ---: | ---: | ---: |
| First contentful paint | 1,144 ms | 616 ms | -46% |
| Overview data visible | 2,140 ms | 1,252 ms | -41% |

These numbers are for the owner. An agent or a member is not told about writes of unknown scope, so
their page asks each time an area opens and reads the overview once more after the stream opens.

The goal was to halve the bytes. The full walk did not get there: most of what is left is the
document itself, compressed once, and the API responses.

`scripts/measure-ui.mjs` fails above 4 requests or 27,000 bytes for the first render, 60,000 bytes
for the walk on an empty workspace, or 85,000 with 100 sources. It also fails on any layout shift,
horizontal overflow, page error, or request from an idle page. The panel code is held back until the
first render is measured.

### What moved, and why

| What moved | Cause | Fix |
| --- | --- | --- |
| Top bar, score 0.0083 | Chrome painted while the HTML was still arriving | The first paint waits for the complete top bar (`<link rel="expect" blocking="render">`) |
| Capture button and session card, 0.0162 | A stored token was refused, and both disappeared | Hidden controls keep their space |
| The whole page in English | Portuguese text was painted, then translated | The page stays hidden until the language is applied |
| Content below a guide question | The answer animated its height | The answer opens at once |

`rel="expect"` works in Chromium 124 and later. Other browsers ignore it and can still paint a page
that is arriving in pieces. The check stops the HTML at 56 points across pages and widths, and
none of them moves the page afterwards. A control without the fix must still move it.

Text rendered after the page loads stays in Portuguese in the English console.

### Work on the server

One search that returns 15 references, and one export of 30 documents with 20 revisions each, on
the same machine and data:

| Median | Before | After |
| --- | ---: | ---: |
| Search | 10.3 ms | 7.8 ms |
| Markdown export | 28.4 ms | 15.5 ms |

A search committed up to 16 times, and each commit waits for the disk. An export read every old
revision to use the latest.

## 0.10.0 console, public guide & complexity

After the five sequential polish passes (`/break-ui`, `/fix-layout-shift`, `/mobile-native`,
`/review-animations`, `/emil-design-eng`), `cccc` simplification, and Standards/Spec review
fixes (incl. `1180px` compact nav, `768px` tablet `.layer-out p` reservation, `overscroll-behavior-y`,
and GPU-only reduced-motion transitions), `UI_SEED_COUNT=0 node scripts/measure-ui.mjs 3` and
`UI_SEED_COUNT=100 node scripts/measure-ui.mjs 3` measured three-run medians in uncached Chrome
(`400 ms` RTT, `500 kbit/s` down, `250 kbit/s` up); the manual median stayed at `24,521` bytes
(`< 30,000`).

| Sources | Width (px) | Cold HTTP bytes | Full HTTP bytes | Full requests | Ready (ms) | First contentful paint (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 375 | 32721 | 58922 | 26 | 19495 | 1124 |
| 0 | 1440 | 32721 | 58926 | 26 | 19239 | 1088 |
| 100 | 375 | 32973 | 67753 | 26 | 19664 | 1092 |
| 100 | 1440 | 32975 | 67764 | 26 | 19303 | 1084 |

All twelve runs recorded `0` layout shifts, `0` horizontal overflow, `0` page errors, and
`{"localeCheck":"en-US","ok":true}`. Separate post-interaction CLS probe (including
`hadRecentInput: true`) recorded raw `[]` across `375`/`390`/`1440 px` on both console and site,
and `0 px` `<dl>` shift at `768 px` tablet.

| Metric (`site/` & `cccc`) | `v0.9.0` | `v0.10.0` |
| --- | ---: | ---: |
| `site/assets/site.css` lines | 497 | 522 |
| `inter-tight.woff2` (WOFF2) | 7,148 B | 7,148 B |
| Text-only wire bytes (Brotli-11) | 26,060 B | 26,610 B |
| Total incl. display font (gzip-9) | 37,032 B | 37,685 B |
| Total incl. display font (Brotli-11) | 33,208 B | 33,758 B (**-51.2%** vs `v0.8.1`) |
| `cccc 1.8.0` `cognitive.sum` (44 files) | 5,236 (`p90=13`, `p95=23`) | **5,151** (`p90=12`, `p95=22`, **-85**) |
| `boot.js` / `site.js` / `i18n-en.js` / `doc-inspector.js` maxFn | 40 / 26 / 32 / 46 | **8 / 11 / 7 / 18** |

## 0.9.0 console & public guide

After upgrading to `relembra@1.0.0-beta.22`, adding lazy bilingual `pt-BR`/`en-US` support
across the console (`/i18n-en.js`, `3.22 KB`), manual (`/manual-en.js`, `3.10 KB`), and
`theme-init.js`, removing dead `.stage-tools`/`.row-badge` CSS rules, and passing `--root src/ui`
to `bun build`, run `bun run measure:ui 3` and `UI_SEED_COUNT=100 bun run measure:ui 3` in
uncached Chrome (`400 ms` RTT, `500 kbit/s` down, `250 kbit/s` up). Each row reports three-run
medians; the manual median stayed at `24,391` bytes (`< 30,000`).

| Sources | Width (px) | Cold HTTP bytes | Full HTTP bytes | Full requests | Ready (ms) | First contentful paint (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 375 | 32683 | 58738 | 26 | 2523 | 1116 |
| 0 | 1440 | 32683 | 58735 | 26 | 2499 | 1092 |
| 100 | 375 | 32941 | 67515 | 26 | 2560 | 1120 |
| 100 | 1440 | 32938 | 67556 | 26 | 2559 | 1124 |

All twelve runs recorded zero layout shifts, zero horizontal overflow, and zero page errors,
plus `{"localeCheck":"en-US","ok":true}` verifying automatic `en-US` detection and `EN -> PT -> EN`
round-trips on both console and manual.

### Public guide (`site/`) wire-byte hillclimb

Measured with `bun test test/site.test.ts` and `bun run measure:site` (gzip HTTP, uncached
CDP `400 ms` RTT, `500 kbit/s` down, `250 kbit/s` up, plus `file://`). The static `wght=600`
`Inter Tight` display subset (`7,148 B`, down `-84.1%` from `44,916 B`) is skipped on
`saveData`/`slow-2g|2g|3g` via `.system-type`.

| Metric | `v0.8.1` (PT only, PR #11 base) | `v0.9.0` (PT + EN inline) | Change |
| --- | ---: | ---: | ---: |
| `site/assets/site.css` lines | 1,798 | 497 | **-72.4%** |
| `site/index.html` lines | 923 | 594 | **-35.6%** |
| `inter-tight.woff2` (WOFF2) | 44,916 B | 7,148 B | **-84.1%** |
| Text-only wire bytes (Brotli-11) | 24,318 B (gz) | 26,060 B (br) | slow-3G w/o font: **-62.4%** vs total |
| Total incl. display font (gzip-9) | 69,234 B | 37,032 B | **-46.5%** |
| Total incl. display font (Brotli-11) | 69,234 B (gz baseline) | 33,208 B | **-52.0%** |
| Chrome `measure:site` (6 viewports) | 5 viewports, 0 CLS | 6 viewports (`pt-BR`/`en-US`, HTTP + `file://`), 0 CLS, 0 overflow | APG tabs pass |

## 0.8.0 console

After a frozen install and build, run `bun run measure:ui 3` and
`UI_SEED_COUNT=100 bun run measure:ui 3` in uncached Chrome with the same throttling
as `0.7.1`. Living-document draft rows and the purge dialog controller load lazily
from `/doc-inspector.js` (and `/doc-inspector.css` when inspecting revisions/drafts),
keeping cold boot under `33,000` bytes without relaxing any budget. Each row reports
three-run medians; the updated manual stayed at `24,289` bytes (`< 30,000`).

| Sources | Width (px) | Cold HTTP bytes | Full HTTP bytes | Full requests | Ready (ms) | First contentful paint (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 375 | 32601 | 59228 | 26 | 2561 | 1136 |
| 0 | 1440 | 32601 | 59232 | 26 | 2538 | 1104 |
| 100 | 375 | 32854 | 68035 | 26 | 2563 | 1128 |
| 100 | 1440 | 32853 | 68071 | 26 | 2531 | 1116 |

All twelve runs recorded zero layout shifts, zero horizontal overflow, and zero page errors.

## 0.7.1 console

After a frozen install and build with Bun 1.5.0, run `bun run measure:ui 3` and
`UI_SEED_COUNT=100 bun run measure:ui 3` in uncached Chrome. The same throttling
as 0.7.0 applies. Each row reports three-run medians. Both fixtures ran concurrently
on the same host, so small timing differences may reflect machine load.

| Sources | Width (px) | Cold HTTP bytes | Full HTTP bytes | Full requests | Ready (ms) | First contentful paint (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 375 | 31652 | 54033 | 25 | 2524 | 1084 |
| 0 | 1440 | 31652 | 54038 | 25 | 2476 | 1064 |
| 100 | 375 | 31908 | 62807 | 25 | 2533 | 1088 |
| 100 | 1440 | 31906 | 62777 | 25 | 2512 | 1064 |

All twelve runs recorded zero shifts and zero horizontal overflow. After the timed
flow, the first run at each width holds the overview request until a second writer
saves a note after the inbox snapshot. The earlier console missed that event.
The check now requires a newer inbox response, the note visible in the inbox,
and just one overview read. A response from one resource cannot acknowledge events
on behalf of another. See [SnapshotCoverage](formal/README.md).

## 0.7.0 console

Compared against the `0.6.1` baseline (`98f7425`, matching `0.5.0` on wire metrics) using the same uncached Chrome configuration (`400 ms` RTT, `500 kbit/s` down, `250 kbit/s` up, 3 runs per viewport). Each cell is the median of three runs per width.

| 100 initial sources | 0.6.1 (baseline) | 0.7.0 | Change |
| --- | ---: | ---: | ---: |
| Cold requests | 7 | 7 | 0% |
| Cold bytes sent + received (desktop) | 4,436 + 27,021 | 4,436 + 27,707 | +2.2% (`@ui-sdk/core` + SSE watermarks) |
| Full requests | 26 | 25 | -1 req |
| Full bytes sent + received (desktop) | 17,317 + 128,742 | 16,699 + 46,377 | **-56.8%** (**-64.0% rx**) |
| Full bytes sent + received (375 px) | 17,317 + 128,755 | 16,699 + 46,386 | **-56.8%** (**-64.0% rx**) |
| Ready, 375 × 812 | 2,473 ms | 2,535 ms | +62 ms |
| Ready, 1440 × 900 | 2,417 ms | 2,533 ms | +116 ms |
| First contentful paint, phone | 1,164 ms | 1,084 ms | **-6.9%** |
| First contentful paint, desktop | 1,168 ms | 1,088 ms | **-6.8%** |

An empty workspace start used `16,699 + 37,576 = 54,275` bytes (`1440 px`, down from `56,624`). The manual used `3,108 + 20,358 = 23,466` bytes (down from `25,187`).

- **Wire compression & payload slimming:** API JSON responses negotiate Brotli (`q=4`) and gzip (`Vary: Accept-Encoding`), compressing at `>= 256` bytes or when `identity;q=0` rejects uncompressed payloads and returning `406` when no acceptable encoding exists, while leaving small `/api/health` responses uncompressed by default. Static UI assets lazily compress on first request and stay cached in memory (`BROTLI_MODE_TEXT` quality 11 and gzip level 9) in [assets.ts](../src/server/assets.ts). `/api/overview` and `/api/inbox` read slim SQL summary projections without unrendered item/span bodies, and search requests pass `includeText: false` to `/api/relembra/find` when displaying structured cards.
- **SSE mutation coalescing:** Published SSE frames emit monotonic `id: <seq>` sequence numbers while panel/list `GET` endpoints return an `X-Event-Seq` snapshot header taken right before reading SQLite. During `POST /api/ingest`, `app.js` holds `activeMutations` without dropping newer sequence numbers in `pendingSseSeq`, advancing `seenSeq` from refreshed snapshots so self-triggered upserts avoid a duplicate refresh (`26 -> 25` requests) while concurrent external updates still refresh cleanly.
- **UI SDK & Modern Web standards:** `src/ui/app.js` uses `@ui-sdk/core` (`prepareAnnouncements`, `announce`, `bindLayer`, `isComposing`, `matchesShortcut`) and `checkPattern` verifies the workspace tabs, mobile navigation disclosure, and manual TOC disclosure. Dialogs use native CSS `@starting-style`, `transition-behavior: allow-discrete`, and `overlay` behind `prefers-reduced-motion`.
- **Root-cause layout-shift fixes (all recorded shifts = 0, overflow = 0):**
  - **Scrollbars & containers:** Added `scrollbar-gutter: stable` on `html`, `.stage .table-wrap`, `#search-results-list`, `#dossiers-list`, `#matrices-list`, `#facts-list`, and mobile `.manual-rail`, plus uniform scrollable heights on `.stage .table-wrap` and `#matrices-list`.
  - **Dynamic error rows (`#purge-dialog`, `.search-bar`):** Reserved a 2-line track (`minmax(2.6rem, auto)`) on `.dialog-body .field:has(#purge-token-input)` after testing caught a `0.0144` vertical jump at `375 px` when an empty confirmation token showed the validation message; aligned `.search-bar` controls with top alignment and reserved error space.
  - **Metrics & count badges (`#eval-summary`, `.stage-head .chip`):** Pre-rendered all 8 `.metric-box` slots with `–` placeholders before running evaluations so `POST /api/eval/run` updates numbers in place with 0 px vertical shift; reserved badge space with `visibility: hidden` (`min-inline-size: 3.25rem`) when `.stage-head .chip` is hidden; enforced `font-variant-numeric: tabular-nums` on badges, tables, `<kbd>`, and manual tags.

Updated budgets enforced by `scripts/measure-ui.mjs`: `7` cold requests, `33,000` cold bytes, `60,000` empty-flow bytes, `85,000` populated-flow bytes, `30,000` manual bytes, plus `0` shifts and `0` horizontal overflow across invalid URL, empty search, Zoom/Purge modal flows, live eval runs, policy toggles, and theme switches.

## 0.5.0 console

The comparison starts at `ae1bef1`. Both builds ran against new synthetic databases in
uncached Chrome with 400 ms latency, 500 kbit/s down and 250 kbit/s up. Each cell is the
median of three runs per width. The server counts HTTP/1.1 socket bytes, including headers
and the live stream, excluding TLS and TCP/IP overhead. The flow includes boot, all seven
areas, invalid input, capture, source inspection, search and cancelling a purge.

| 100 initial sources | 0.4.0 | 0.5.0 |
| --- | ---: | ---: |
| Cold requests | 10 | 7 |
| Cold bytes sent + received | 6,359 + 103,443 | 4,436 + 27,021 |
| Full requests | 36 | 26 |
| Full bytes sent + received | 23,724 + 502,992 | 17,317 + 128,755 |
| Ready, 375 × 812 | 4,190 ms | 2,473 ms |
| Ready, 1440 × 900 | 4,056 ms | 2,417 ms |
| First contentful paint, phone | 1,128 ms | 1,164 ms |
| First contentful paint, desktop | 1,132 ms | 1,168 ms |

The populated flow used **72.3% fewer bytes**. First paint was 36 ms slower at both widths
on the shared host. Ready means the overview totals and live stream are both available.
The scripted flow includes deliberate observation delays, so its elapsed time is not an
interaction latency. An empty start used 56,624 bytes over the full flow, down from 70,771.
The manual used 25,150 bytes, up from 25,071 after the mobile CSS changes.

- The overview now reads a scoped summary with a six-row preview. Counts retain the detail
  APIs’ 100-row window. The inbox receives only table fields. The console no longer builds
  invisible tables on startup. Both endpoints use the original hub access filters.
- With larger touch targets, the mobile status changing to “Ao vivo” moved the controls from
  x=141.59 to x=121 at 375 px (one entry, score 0.001608). Separate grid columns and shorter
  status labels reserve the controls’ width. Below 360 px they occupy their own row.
  Two-line stat headings align the numbers. The scope list now sizes its badge to its label.
- Final runs recorded no layout shifts or horizontal overflow, including the recent-input
  window, theme controls and manual navigation. UI SDK checks the tab list and mobile
  disclosure. Playwright sends a real Escape key to dismiss the native evidence dialog.

After a frozen install and build, run the following with Chrome installed.

```sh
env -u NODE_OPTIONS bun run measure:ui 3
env -u NODE_OPTIONS UI_SEED_COUNT=100 bun run measure:ui 3
```

The script emits JSON lines for each viewport and records source rectangles for every
shift. Keyboard checks after the user flow and the manual have separate checkpoints.
Budgets are seven cold requests, 33,000 cold bytes, 60,000 empty-flow bytes, 85,000
populated-flow bytes and 30,000 manual bytes (historical 0.5.0 budgets were 35,000 / 65,000 / 200,000 / 40,000). CI uses one populated run per width.
The fixtures use a synthetic owner. Different content lengths, member permissions,
devices and long-running sessions may change these measurements.

## 0.4.0 historical comparison

The comparison uses the redesigned console at `e383f81` and the 0.4.0 build.
Each ran three times in Chrome at 375 × 812 and 1440 × 900 with a fresh synthetic
database, cache disabled, 400 ms latency, 500 kbit/s down and 250 kbit/s up.
These are local HTTP/1.1 measurements. They exclude TLS, TCP/IP and production data.

| Console checkpoint | Before | 0.4.0 | Reduction |
| --- | ---: | ---: | ---: |
| Cold requests to live indicator | 20 | 10 | 50% |
| Cold bytes sent + received | 12,700 + 175,576 | 6,359 + 26,961 | 82.3% |
| Full flow requests | 45 | 36 | 20% |
| Full flow bytes sent + received | 29,433 + 192,849 | 23,724 + 47,034 | 68.2% |
| First contentful paint, phone median | 2,160 ms | 1,076 ms | 50.2% |
| First contentful paint, desktop median | 2,140 ms | 1,056 ms | 50.7% |
| Live indicator, phone median | 5,491 ms | 2,986 ms | 45.6% |
| Live indicator, desktop median | 5,481 ms | 2,959 ms | 46.0% |

The full flow includes startup. The server counts socket bytes in both directions,
including HTTP headers and the live event stream. The manual was measured separately.
Its cold responses fell from 127,096 to 21,963 bytes across six visits per version.
The final manual transferred 25,071 bytes including requests. The earlier manual
probe estimated request headers, so only response bytes are compared.

### Why the page moved

[The shift log](layout-shifts.csv) records all 84 console and seven manual events from
the baseline, including those within the recent-input window. Chrome provided source
rectangles in CSS pixels for the console. The manual probe captured the action and source.
These counts are raw entries. Summing their scores would not yield the browser's CLS.
The final six visits to each document recorded zero entries and no horizontal overflow.

| Observed movement | Change |
| --- | --- |
| The sign-in screen flashed before the overview, moving the first mobile section by 111 px. Font and date changes affected the header. | Choose the restoring state before first paint, validate the session before revealing data, and use system fonts with stable space for counters and connection status. |
| Toggling the mobile navigation moved the workspace by up to 551 px. | Position the menu over the content. Keep it open during arrow navigation and return focus on Escape. |
| Field errors and success messages pushed jobs, artifacts and search results down. | Reserve a shared line for hints and errors, allow two lines where needed, and put longer status messages in a bounded live region outside the layout. |
| The first row changed table columns and loading blocks moved following sections. | Use fixed column layout, reserve scrollable table regions, align placeholder heights and use tabular digits. |
| The manual shifted on font arrival and its mobile contents menu moved the article. Anchor targets were obscured. | Use the same system fonts and a floating contents menu with explicit scroll offsets. Check anchors and Escape. |

### Historical budgets

After a frozen install and build, run `env -u NODE_OPTIONS bun run measure:ui 3`.
Chrome must be installed. The script writes JSON lines with checkpoints, request paths,
overflow and each layout shift. It exercises all seven areas, invalid input, saving,
opening a source, search, a cancelled deletion, theme selection, and the manual contents.
It checks a failed read followed by coalesced refreshes and uses UI SDK's tab pattern
checks after measurement. The SDK is a development dependency. The browser receives
only the bundled console code. One sample per viewport runs in CI.

The previous budgets were 11 cold requests, 50,000 cold bytes, 111,141 full-flow bytes and 40,000
manual bytes, with zero layout shifts in the scripted paths. The mobile check uses a
narrow viewport in desktop Chrome. Real touch hardware, other engines and long-lived
sessions with large datasets remain outside this measurement.

The static file allowlist supports Brotli, gzip and conditional revalidation. The console
requests compact event signals and shares inbox and fact snapshots between panels.
The server keeps the default event payload for existing API clients. The [read benchmarks
and model bounds](formal/README.md) cover a separate in-process workload.

On the same 75-test suite, the serial run took 15.57 s and four workers took 6.74 s
with 2,074 assertions in each run. This is one local comparison. Host load varies.
