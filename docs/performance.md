# Studio performance and layout stability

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

## Why the page moved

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

## Reproduction and budgets

After a frozen install and build, run `env -u NODE_OPTIONS bun run measure:ui 3`.
Chrome must be installed. The script writes JSON lines with checkpoints, request paths,
overflow and each layout shift. It exercises all seven areas, invalid input, saving,
opening a source, search, a cancelled deletion, theme selection, and the manual contents.
It checks a failed read followed by coalesced refreshes and uses UI SDK's tab pattern
checks after measurement. The SDK is a development dependency. The browser receives
only the bundled console code. One sample per viewport runs in CI.

Budgets are 11 cold requests, 50,000 cold bytes, 111,141 full-flow bytes and 40,000
manual bytes, with zero layout shifts in the scripted paths. The mobile check uses a
narrow viewport in desktop Chrome. Real touch hardware, other engines and long-lived
sessions with large datasets remain outside this measurement.

The static file allowlist supports Brotli, gzip and conditional revalidation. The console
requests compact event signals and shares inbox and fact snapshots between panels.
The server keeps the default event payload for existing API clients. The [read benchmarks
and model bounds](formal/README.md) cover a separate in-process workload.

On the same 75-test suite, the serial run took 15.57 s and four workers took 6.74 s
with 2,074 assertions in each run. This is one local comparison. Host load varies.
