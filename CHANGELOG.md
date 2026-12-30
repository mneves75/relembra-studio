# Changelog

All notable changes to **Relembra Studio** are documented in this file.

## [0.12.0] - 2026-12-30

Adds unified three-layer recall with source dates and non-disclosing diagnostics, merges PR #16 council improvements (`audit`, `instructions`, supersede-aware fact review, ADR & read-only SQLite importers), and refreshes the public bilingual guide (`site/`) with `@ui-sdk/core` integration.

### Added

- Unified single-pass `kb_recall` MCP tool (17 tools total, manifest estimated at `4,391 < 4,600` tokens), CLI `recall` / `explain`, and HTTP `POST /api/recall` with strict manifest-backed validation, up to 3 `altQueries` fused via single-pass RRF (1 audit write), trust-first authority order (`<curated_memories>` -> `<canonical_docs>` -> `<dossiers>` -> `<raw_evidence>` -> `<pending_hints>`), and non-disclosing `explain: true`.
- Source/meeting date support (`--date` / `occurredAt`, strict ISO-8601 parsing with YAML frontmatter and filename `YYYY-MM-DD` extraction, per-revision `hasExplicitSourceDate` marker distinguishing explicit dates from legacy undated `sent_at = ingested_at` rows).
- `eval --suite meetings` deterministic benchmark (8/8 checks, 0 leaks) on a disposable store and `scripts/verify-consuming-agent.mjs` end-to-end MCP stdio + live agent check.
- Portable two-skill kit: `docs/skills/meeting-save-and-distill/SKILL.md` (separating raw `agent_note` evidence from `doc:*` living docs) and `docs/skills/recall-before-ask/SKILL.md`.
- Merged PR #16 council additions: `relembra-studio audit`, `relembra-studio instructions`, supersede-aware fact review (`supersedesMemoryId`) with forward recovery (`docs/formal/FactReview.tla`), exact `art_...`/`doc:...` search fast path (fused when `altQueries` are present), read-only SQLite importers (`import-db` for `etch`, `engram`, `claude-mem`, `specmem`), and `sqliteVersion`/`fts5SecureDeleteSafe` integrity reporting.

### Changed

- Public bilingual guide (`site/`) design refresh and `@ui-sdk/core` integration: `announce`, `prepareAnnouncements`, and `isComposing` at runtime; native `popover` compact nav (Escape, outside press, focus return); `light-dark()` tokens with `--edge` >= 3:1 borders and >= 4.44:1 hero focus ring; `kb_recall` added to the tool list (`6 + 11 = 17`); expanded `checkPattern` checks (`tabs`, compact nav `disclosure`, FAQ toggle) across `1440×900`, `768×1024`, `375×812`, and `file://`; non-destructive focus preservation after simulator promotion.
- Tightened `src/mcp/manifest.ts` descriptions so all 17 tools stay under the `4,600` token regression ceiling (`4,391` tokens).

### Fixed

- MCP `initialize` / `server/discover` advertise `capabilities.tasks: { cancel: {} }` instead of booleans for strict client schema compatibility.
- Clean-room pre-filtering across Layer 1/2/3, bridges, pending counts, and orphan `pending_fact_promotion` rows (`running`/`pending`/`failed` with explicit `orphanMemoryId` exclusion before ranking).
- Shared egress filtering across structured output, rendered XML, and `explain.authorizedNearMisses`, covering `canonicalKey`, `repoFullName`, `repoCommitSha`, and `licenseSpdx` with filtered citation rebuilding so masked SHA prefixes never leak.
- HTTP `POST /api/recall` validates all fields against `STUDIO_TOOL_MANIFEST` and rejects invalid enums, non-integer numbers, out-of-range `maxPerArtifact` (1–20), and explicitly empty `scopes` / `altQueries` arrays with HTTP `400`.
- Non-vacuous injection and abstention assertions in `src/eval/meetings-recall.ts` and `scripts/verify-consuming-agent.mjs`.

## [0.11.0] - 2026-12-24

The console starts from one document, keeps its live updates after a dropped connection, and does not move while it loads. Numbers and causes are in [docs/performance.md](docs/performance.md).

### Breaking

- The package entry no longer exports `createEncryptedSparsebundle`, `attachEncryptedSparsebundle`, `detachSparsebundle`, `runGitleaksDirScan`, `buildFfmpegKeyframeArgs` and `validateSpdxExpression`. Nothing in Studio called them. `createEncryptedSparsebundle` never passed the password it asked for.
- `X-Event-Seq` and the ids of the live stream are now `<run>.<number>`, for example `3f9c2ab1.42`, instead of a plain number. The run changes when the server restarts. Compare only numbers of the same run.
- A capture that combines `url` with the text of a note or a local document is refused. Such a job stored the text and could never finish.
- The server serves only the built pages in `dist/ui`. `/app.js`, `/styles.css`, `/theme-init.js`, `/manual.css` and `/manual.js` no longer exist, because each page carries its own CSS and JS.

### Added

- `docs/formal/LiveStream.tla` models the stream between server and page, for the owner and for everyone else. Its four controls each bring back one way of losing an update.
- The build inlines each page's CSS and JS. The Content Security Policy allows those exact bytes by SHA-256 hash and still has no `unsafe-inline`.
- Browser checks now cover reconnection, writes missed before the subscription, writes by another process, sign-in tokens off loopback, a token revoked during sign-in, and pages that arrive in pieces.

### Changed

- The first render needs 4 requests instead of 7 and 21% fewer bytes. Panel code loads after it. For the connected owner, Overview, Capture and Dossiers open again without a request when nothing changed.
- Pages reconnect to the live stream on their own and read only what they missed.
- Every pressed control answers, with reduced motion too. Tabs and the manual index switch at once, and dialogs close faster than they open.
- CI runs tests, console and guide as three jobs.
- A search saves its usage and audit rows in one transaction instead of up to 16. A Markdown export reads the current text of each document instead of its whole history.
- The English console translates every fixed text. Text that arrives with your data stays in Portuguese.
- On the console, the manual and the guide only position, scale and opacity are animated, and only when the system allows motion.
- The MCP instructions and tool descriptions say what each tool returns, its default limits, and when to use the memory tools or the `kb_*` tools.
- `bun run dev` builds before it starts.

### Fixed

- The live stream never reconnected after a drop. A write between the first read and the subscription, by another process, or over MCP never reached an open page. The owner's page now hears of writes by another process or over MCP. Other pages find them when an area opens.
- `X-Event-Seq` and the stream's event numbers counted every scope, so an agent or a member could tell from the gaps that others were active. Only the owner receives them now.
- A capture whose operation id had already proposed a draft was reported as saved, and its text was lost. It is now a conflict.
- A capture cancelled at the last moment could be stored anyway. The job and what it captured are now saved together.
- `relembra-studio mcp` could exit before the captures it had accepted were stored.
- Citations of a PDF counted text blocks and skipped blank pages, so they could name the wrong page. References captured before this version keep the old numbers until you capture the PDF again.
- Revalidating a video compared its transcript with the web page and always called it out of date.
- `import-dir` let a file replace another one when both names led to the same document path. It now stops before writing. Its dry run predicts the revision that the import creates.
- A purge that could not clean every copy on disk was reported as done. The console and the command line now say it is incomplete, and the manual explains how to finish it.
- The audit history called a purge complete even when it was not. It now says `partially purged`, and only changes to `purged`, together with the purge record, after the last cleanup is confirmed. A resumed purge or a replay after a backup restore that cannot finish the cleanup is recorded as `partial`.
- A replay after a backup restore called itself complete when an encrypted copy could not be destroyed. It now counts these in `envelopesFailed`, and running it again finishes the work.
- Text typed in the capture or search form and never sent stayed there after signing out. Every form is now emptied when a session ends.
- A web server that kept sending a few bytes at a time could hold a capture open for ever, and with it the shutdown. A whole fetch, redirects included, now ends after 2 minutes.
- A purge or an approval that failed after its first write left the open page with old data.
- Text typed after sending a capture, while the page was still loading its code, was sent instead of what was submitted.
- An older search could replace the results of a newer one, and results kept quoting a purged reference.
- A page read that was waiting for its code when someone signed out ran in the next session.
- Submitting the capture form twice in a row stored the capture twice.
- `main` could shift the top bar when Chrome painted a page that was still arriving. English readers saw the Portuguese page first.
- Evidence cards ran up to 234 px off a phone screen. Counts of one read as plurals. The queue showed raw error class names.
- `note`, `supersede`, `kb_doc` and `kb_promote_candidate` no longer claim to be idempotent. In the first three `opId` is optional, and without one a repeated `note` or `kb_doc` `put` writes again. Every `propose` adds a new candidate.
- `kb_compare` and `kb_dossier` now say that `upsert` and `compile` replace the whole matrix or dossier, so whatever the caller leaves out is deleted.

## [0.10.0] - 2026-12-20

### Polish Passes (`break-ui` -> `fix-layout-shift` -> `mobile-native` -> `review-animations` -> `emil-design-eng`), `cccc` Simplification & Cross-Model Review Fixes

- **`/break-ui`:** Fixed `+61 px` (`375 px`) / `+46 px` (`390 px`) horizontal overflow on long unbroken URLs in `site/assets/site.css` (`min-inline-size: 0` + `overflow-wrap: anywhere`), switched 9 UI controls/inputs from headings-only `var(--font)` subset to `var(--sans)`, and fixed singular/plural formatting for stringified `Intl.NumberFormat` counts (`n === "1"`) in `site/assets/site.js`.
- **`/fix-layout-shift`:** Eliminated **all** load and post-interaction layout shifts (raw `[]` incl. `hadRecentInput: true` on `400 ms` RTT / `500 kbit/s` cold cache) across `375`/`390`/`1440 px` on both console and public guide (peak `0.345 -> 0`), plus `0` `<dl>` shift at `768 px` tablet (`dlDelta: 0`): grid-stacked `.i18n-slot` reservation on `.top-nav a`/`.hero h1`/`.hero-lead`/`.hero-specs`, fixed-height `.layer-btn` (`86 px`, `align-content: start`), reserved heights for `.layer-out` (`324`/`504 px`, `p` `4.5em`), `.verdict` (`124`/`192 px`), `.sim-meta` (`2.9em`/`4.5em`), `.receipt` (`124`/`140 px`), scrollable `.sim-list` (`32rem` desktop / `24rem` mobile), and fixed console `.search-trigger` (`260 px` / `44 px` mobile) & `#btn-capture-shortcut` (`7.75rem` / `44 px`).
- **`/mobile-native`:** Added `interactive-widget=resizes-content` on `site/index.html`, `overscroll-behavior-y: none` (preserving back/forward swipe), `min-block-size: 100dvh`, `summary`/`.check-row` `user-select: none` & `touch-action: manipulation`, scrollable `.mobile-nav-panel` (`max-block-size: calc(100dvh - 80px)`), capability-gated `@media (pointer: coarse)` `16 px` inputs and `44×44` `.lang-seg` & tablet `.theme-switch` targets, and `meta[name="theme-color"]` sync in `site/assets/site.js`, `site/assets/boot.js`, and `src/ui/manual.js`.
- **`/review-animations`:** Moved console `.skip-link` (`top -> transform: translateY`) and `.skeleton` (`background-position -> opacity` pulse) to compositor-only GPU animations, tightened `--ease` / `--ease-out` to `cubic-bezier(0.23, 1, 0.32, 1)`, adjusted `dialog` entry scale to `0.96`, unified `scale(0.97)` press feedback strictly inside `@media (prefers-reduced-motion: no-preference)` across both site and console (verified `0s` / `none` under `reducedMotion: "reduce"`), and set `transform-origin: top right` on `.mobile-nav-panel`.
- **`/emil-design-eng`:** Raised dark-hero `.btn-ghost` border contrast (`0.14 -> 0.30`, hover `0.48`), matched `.seg-btn` concentric radius (`9 px -> 10 px`), and set mobile `.stage .surface` radius to `14 px` inside `18 px` `.stage`.
- **Complexity (`cccc 1.8.0`) & `mneves-prune-tests`:** Reduced total cognitive complexity across `src/`, `site/assets/site.js`, and `site/assets/boot.js` from `5,236` (`p90=13`, `p95=23`) to `5,151` (`-85`, `p90=12`, `p95=22`, `cyclomatic.p95` `19 -> 18`, `0` parse errors) by splitting `boot.js` (`maxFn 40 -> 8`), replacing duplicated `ssrfMsg` ternaries with `Object.hasOwn`-guarded `ssrfErr` + callback `replace("{d}", () => detail)` and `OWNER_ACTIONS` table in `site.js` (`maxFn 26 -> 11`), splitting `i18n-en.js` (`maxFn 32 -> 7`), and extracting `view` object + section builders in `doc-inspector.js` (`maxFn 46 -> 18`). Removed 3 misplaced implementation-coupled SSE source-grep assertions in `test/ui-console.test.ts` (server header covered by `test/ui-assets.test.ts:223`, client two-writer sequencing covered by `scripts/measure-ui.mjs:51-79`); zero security/TLA+/E2E tests weakened.
- **Cross-model review fixes (`Standards` `claude-opus-5-5` + `Spec` `gpt-6.3-astra`):** Zero Blocker/High; fixed `ssrfText` `$&` callback replacement + `Object.hasOwn`, widened compact nav breakpoint from `1060 px` to `1180 px` (fixing `1061 px` `"Proof"` / `EN` overlap), stabilized `768 px` tablet `.layer-out p`, moved console `.skip-link` / `:active` strictly inside `prefers-reduced-motion: no-preference`, switched root `overscroll-behavior` to `y`-only, shortened mobile `.sim-list` to `24rem`, completed `44×44` coarse touch targets, and removed redundant `reduce` rule in `site.css`.
- **Verified budgets:** `120/120` tests (`14,713 expect()`, `4.61 s`), `6/6` Node v26 smoke tests (`2.34 s`), console `100`-source cold boot median `32,975 B` (`< 33,000 B`, `0` CLS, `0` overflow), `site/` Brotli-11 `33,758 B` (`26,610 B` text + `7,148 B` display font, `-51.2%` vs `v0.8.1` `69,234 B` gzip baseline), `bun audit` `0/40`, `gitleaks` `0` leaks on `origin/main..HEAD`/`dist`/`site`.

## [0.9.0] - 2026-12-19

### Bilingual `pt-BR` / `en-US`, Wire-Byte Hillclimb, `relembra@1.0.0-beta.22` & Formal Verification

- Add automatic browser/OS language detection (`?lang=` → `localStorage` → `navigator.languages`/`navigator.language`) and `PT`/`EN` switchers across the public guide (`site/`, `189` paired `pt-BR`/`en` spans, `boot.js`, CSS-only `.i18n-slot` zero-CLS switching), Studio console (`src/ui/`, lazy `/i18n-en.js`, `3.22 KB`, reversible `WeakMap` text/attribute maps), and user manual (`/manual.html`, lazy `/manual-en.js`, `3.10 KB`).
- Fix `bun build` multi-entrypoint root resolution in `package.json` by adding `--root src/ui` so `@ui-sdk/core` bundles cleanly into `dist/ui/app.js` alongside lazy `/i18n-en.js` and `/manual-en.js`; fix `DOMStringMap` hyphen key bug in `src/ui/i18n-en.js`; use semantic `<fieldset>` for `Idioma` switchers; remove dead `.stage-tools`/`.row-badge` rules in `src/ui/styles.css`; fix `375 px` mobile topbar overflow in both `src/ui/styles.css` (`7 px -> 0`) and `site/assets/site.css` (`449 -> 375`).
- Rewrite `site/` (`site/index.html` `923 -> 594` lines, `site/assets/site.css` `1,798 -> 497` lines), extract shared pure logic to `src/site/logic.ts`, replace `bun build` CSS minification with a deterministic zero-dep minifier in `scripts/build-site.mjs` (fixing cross-Bun-version CI mismatch), and subset `site/assets/fonts/inter-tight.woff2` to static `wght=600` display headings (`44,916 B -> 7,148 B`, `-84.1%`, skipped on `saveData`/`slow-2g|2g|3g`). Brotli-11 total with display font dropped from `69,234 B` (`v0.8.1` gzip baseline) to `33,208 B` (`-52.0%`; `37,032 B` gzip-9, `26,060 B` text-only Brotli-11 `-62.4%`).
- Upgrade runtime dependency `relembra` from `1.0.0-beta.15` to `1.0.0-beta.22` (`bun.lock` SRI `sha512-DwbuYSwDWfupQO43t1lu1RJ9XVV+5aYAf5EU1KrYWy8PZIKGQllDdckbZnkFPIlWgeD0aOwxAmGp8UNwmLvz1A==`, aggregate `dist` SHA-256 `020effcaa430dc6c68695965bcffe55a35318c319a39bce6f025e8807a457e8a`).
- Add `SitePreferences` (`540` generated / `108` distinct, depth `3`) and `SiteSimulator` (`204` generated / `40` distinct, depth `6`) EveryState TLA+ models plus 4 negative controls (`10/10` models PASS, `19/19` negative controls fire exit `12`/`13`), and add mutation-proven seeded property tests in `test/properties-hub.test.ts`.
- Add `scripts/site-patterns.js` (`@ui-sdk/core/testing` `checkPattern` tabs check), upgrade `scripts/measure-site.mjs` (gzip HTTP, CDP `400 ms`/`500 kbit/s`/`250 kbit/s` uncached, `pt-BR`/`en-US`, light/dark, `file://`, `PT <-> EN` toggle + URL sync), fix 2 APG tabs findings (`aria-controls` + `tabindex`), expand `scripts/measure-ui.mjs` `checkEnglishLocale()` with `EN -> PT -> EN` round-trips, and run `measure:site` in parallel in `.github/workflows/ci.yml`.
- Cut standalone static guide + `.github/workflows/pages.yml` (manual SHA-gated OIDC GitHub Pages deploy), `DESIGN.md`, `site/.well-known/security.txt`, and `site/.nojekyll` from PR #11 into `v0.9.0`.

## [0.8.1] - 2026-12-19

### Security Audit Trail, Private Export Permissions, Strict MCP Validation & Hardening

- Serve discovery (`tools/list`, `server/discover`) and runtime validation (`validateToolArguments`, `additionalProperties: false`) from the single authoritative `STUDIO_TOOL_MANIFEST` across all 16 MCP tools (`note`, `find`, `brief`, `wake`, `retract` + 11 Studio tools), rejecting non-object `arguments`, unknown keys such as `asDraft` on `kb_ingest`/`kb_doc`, invalid types, and blank/whitespace `minLength: 1` fields such as `docPath` on both MCP (`kb_ingest`, `kb_doc`) and HTTP `POST /api/ingest` (`SEC-11`).
- Pre-flight export targets (`assertExportTargetsWritable`) before writing any file or recording audit rows, tighten pre-existing export directories and subdirectories to mode `0700` (excluding `/` and `tmpdir()`), document the OS-level `--out` ancestor symlink trust boundary (`NV-02`), and write `audit_read` `action = 'export'` rows (`status=in_progress ...`) **before** the first file write — finalizing to counts-only on success or `status=partial_error written=<n>/<total> ...` on mid-write failure (`SEC-18`, `NV-02`).
- Record `audit_read` `action = 'shred'` and `security_audit_event` `draft_orphan_discarded` atomically inside `discardDocumentDraft`'s transaction (and `draft_discarded` for non-orphan discards) strictly without draft text, title, path, or canary values, then run best-effort `walCheckpointTruncate()` after post-commit vault envelope shredding (`SEC-18`, `NV-03`).
- Write/tighten exported Markdown files and `manifest.json` with mode `0600` (`NV-01`), rejecting non-directory/symlink intermediate segments and non-file leaf targets.
- Redact secrets in `input.tags` via `scanAndRedactSecrets` before persisting `capture_event.tags_json` in both `ingestExtractedArtifact` and `proposeDocumentDraft`.
- Catch `URIError` in HTTP path segment decoding (`segmentBetween` and `/tickets/`) and return HTTP `400` (`RangeError`) instead of `500` on malformed percent-encoding.

## [0.8.0] - 2026-12-19

### Living Documents, Diffs, Drafts, Rollback & Portable Markdown Sync

- Add versioned living documents addressed by normalized NFC POSIX paths (`doc:<path>` in `src/docs/path.ts`) sharing one canonical `project_doc` head regardless of modality (`local_doc` or `agent_note`), with optimistic concurrency (`expectedRevision` -> HTTP `409` / `OpConflictError`) and case-sensitive `substr` prefix filtering.
- Add bounded line-based unified diffs (`src/docs/diff.ts`, `MAX_DIFF_LINES = 4_000`, `MAX_LCS_CELLS = 1_600_000`) and PR-style agent/member draft proposals (`branch_status = 'draft'`, zero `span` rows so unapproved drafts stay invisible to live and `asOf` search, capped at `20` open drafts per document and `100` per scope with precomputed `addedLines`/`removedLines`).
- Restrict draft publishing and forward rollback (`doc:*` artifacts only, preserving target revision title and trust level) to the human scope owner; discard soft-deletes drafts and hard-deletes orphan rev-0 artifacts with post-commit vault envelope shredding to keep verifiable purge intact; keep retired draft metadata (`draftState`, `text: null`) in revision history.
- Expose `supersede` and `kb_doc` via MCP (`16` total tools), CLI (`add --path/--expected-rev/--draft`, `doc list|put|history|diff|propose|drafts|publish|discard|rollback`, `export`, `import-dir`, `supersede`), HTTP (`/api/docs`, `/api/artifacts/:id/revisions|diff|rollback`, `/api/drafts`, `/api/drafts/:itemId/publish|discard`, `/api/relembra/supersede`), and Web UI (`#ingest-doc-path`, `#ingest-as-draft`, `#drafts-stage`, lazy `/doc-inspector.js` + `/doc-inspector.css`).
- Add CLI-only portable Markdown `export` (single-segment collision-safe scope/dossier dirs, `> 500` pagination, NFC + case/`ß`/`ς`/file-dir collision rejection before writing `manifest.json`, symlink refusal) and idempotent `import-dir` (post-redaction SHA-256 skip, `expectedRevision` guard, random `opId` so transient failures never block retries, head hash/revision verification).

### Hardening, UI Polish & Formal Verification

- Preserve exact `v0.7.1` 13-element `requestHash` retry identity when `docPath`/`expectedRevision` are omitted; reject non-integer `expectedRevision`, non-boolean `asDraft`, non-string `docPath`, values on boolean CLI flags, binary `add --draft --file`, dangling `export --out` symlinks, and blank document text before opening SQLite/vault.
- Complete 5 mobile/UI polish passes (`viewport-fit=cover`, dual `theme-color`, `overscroll-behavior`, consolidated hover gating, `16 px` coarse inputs, safe-area insets, reduced-motion opacity transitions, `:active` press feedback) and move draft rows + purge dialog controller into lazy `/doc-inspector.js` to keep cold boot under `33,000` bytes without weakening budgets.
- Add `DocumentWorkflow.tla` plus 3 negative-control configs (`docs/formal/DocumentWorkflow*.cfg`), mutation-verified property test in `test/properties-hub.test.ts`, and regression suites in `test/living-documents.test.ts` covering Round-1 and Round-2 Claude Opus 5.5 review findings.
- Extract shared private `commitCanonicalRevision` helper (`src/db/hub.ts`) with pre-seal `capture_event` `(principal_id, op_id)` conflict checks (`OpConflictError`, HTTP `409`).
- Zero new runtime npm dependencies (`relembra@1.0.0-beta.15` only) and zero changes to `sql/schema.sql`.

## [0.7.1] - 2026-12-18

- Keep the latest successful event sequence for each console resource. A newer badge response no longer hides a concurrent capture from the inbox. An old session's completion cannot release the next session's pending refresh.
- Add a two-writer browser check, a seeded test for mixed response sequences and the bounded `SnapshotCoverage` model with two negative controls.
- Update CI to Bun 1.5.0 and refresh the pinned Bun types, UI SDK, Playwright Core and TypeScript. Keep the runtime on the published Relembra beta.15.

## [0.7.0] - 2026-12-16

### Performance & Wire Bytes

- Negotiate Brotli (`q=4`) and gzip compression on API JSON payloads (`Vary: Accept-Encoding`, compressing at `>= 256` bytes or when `identity;q=0` forbids uncompressed responses and returning `406` when no acceptable encoding exists) and lazily compress and cache static UI assets (`BROTLI_MODE_TEXT` quality 11 / gzip level 9) in memory on first request (`src/server/assets.ts`), reducing 100-source Chrome flow wire transfers from `146,059 B` to `63,076 B` (`-56.8%` total, `-64.0%` rx).
- Cache prepared SQLite statements per connection in `StudioDatabase`, project slim summary rows for `/api/overview` and `/api/inbox` without loading unrendered item/span bodies, pass `includeText: false` on structured search queries, and coalesce self-triggered SSE refreshes using monotonic `id:` / `X-Event-Seq` watermarks (`26 -> 25` requests) without dropping concurrent external updates.

### UI, Accessibility & Zero Layout Shifts

- Integrate `@ui-sdk/core` primitives (`prepareAnnouncements`, `announce`, `bindLayer`, `isComposing`, `matchesShortcut`) across workspace tabs, mobile navigation disclosure, IME-safe shortcuts, and live screen-reader announcements; verify ARIA/keyboard behavior across workspace tabs and mobile drawers (`scripts/ui-patterns.js`).
- Add native `<dialog>` transitions via `@starting-style`, `transition-behavior: allow-discrete`, and `overlay` behind `prefers-reduced-motion`.
- Eliminate all measured CLS shifts across load, slow-network hydration, and interactions at `375 px` and `1440 px` (`scrollbar-gutter: stable` on scroll containers, reserved 2-line validation track under `#purge-token-input`, pre-rendered 8-slot `#eval-summary`, `visibility: hidden` count badge reservation, `font-variant-numeric: tabular-nums`, and top-aligned search bar); fix `measure-ui.mjs` overflow calculation to clamp classic 15 px `scrollbar-gutter: stable` gutters against `clientWidth` and `document.body.scrollWidth - document.body.clientWidth`.

### Formal Verification, Properties & Maintainability

- Formalize `IngestJob`, `PurgeLifecycle`, and `MemberAccess` TLA+ state machines alongside existing models and verify all 6 models plus negative controls with EveryState `0.4.12`; harden state-transition SQL guards, cancel-vs-commit races, member grant refresh before commit, and `wal_scrub` checkpoint ordering (`docs/formal/README.md`).
- Deduplicate repetitive HTTP route/header parsing, UI async action handlers, and DB helper logic (`src/server/http.ts`, `src/ui/app.js`, `src/db/hub.ts`), and add mutation-verified property tests in `test/properties-hub.test.ts` documented in `docs/bug-properties.md`.
- Update dev tooling and CI (`@biomejs/biome` `2.6.11`, `actions/setup-node` `v7.2.0`) and tighten UI transfer budgets (`docs/performance.md`).

## [0.6.1] - 2026-12-15

- Print the installed Studio version with `--version` or `-v` without opening a database or vault.
- Delay store initialization until the CLI recognizes the command and checks its required arguments. A typo or an incomplete organization command could previously create or migrate a database before reporting an error.

## [0.6.0] - 2026-12-14

- Apply an explicit `--scope` to both search and brief. Refuse missing option values before opening the store. Keep the chosen vault in generated MCP settings.
- Compare request hashes on ingestion retries. Reusing an operation ID for different input or an unverifiable legacy job now reports a conflict. Replaying a matching job finds the original artifact even after 200 newer captures.
- Cite the commit recorded on each Git revision. Keep historical evaluation queries anchored to the seeded corpus on subsequent runs.
- Close both SQLite connections if initialization fails. Report failed integrity checks through JSON and a nonzero exit from `init` and `doctor`.
- Add `--git-scope` for local capture, search, brief and stdio MCP using the installed Relembra CLI.

## [0.5.0] - 2026-12-12

- Add scoped console reads for the overview and inbox. Send six recent references and totals for the overview, and just the displayed columns for the inbox. Keep the existing detail endpoints. Start the event stream alongside the initial summary.
- Allocate revisions above drafts and hidden rows, keep the final primary item canonical when a capture repeats a kind, and exclude drafts from historical search. Add seeded properties and a bounded [revision model](docs/formal/README.md) with three counterexamples. Existing records are unchanged.
- Keep the mobile toolbar stable as the connection changes. Increase touch targets, use 16px form controls on mobile, align stat labels and size scope badges to content.
- Exercise the mobile menu with UI SDK, check native dialog dismissal, and measure [populated and empty workspaces](docs/performance.md). Run the Studio suite, Node smoke and populated browser check concurrently after build in CI.

## [0.4.0] - 2026-12-12

- Batch read-only policy, matrix and dossier queries while retaining scope filters, ordering and confidence precision.
- Reserve each promotion across asynchronous writes. Return a specific HTTP 409 for conflicting decisions and prevent duplicate notes after a lost acknowledgement. Document owner recovery and preserve old operation references for purge.
- Bundle browser scripts, minify CSS, serve compressed static assets with revalidation and send small change notifications to the console. Refresh visible data and shared counts, including a queued refresh after a failed request.
- Reserve form, table and loading space, use system fonts and tabular numbers, and overlay mobile menus so navigation and the manual stay in place. Add [measured browser budgets](docs/performance.md), UI SDK keyboard checks, property tests and bounded EveryState models.
- Update development dependencies and run the suite in four workers. Add CI with Chrome, Node and Bun.

- Reserve `rsm_` for member tokens. Local owner and agent tokens with this prefix must be replaced before starting Studio. CLI options now consume values once, including inline values. For repeated value options the first supplied value wins.

- Redesign the web console with grouped navigation (Acervo / Curadoria / Controle), a new `Visão geral` area, loading and error states, a collapsible mobile menu, stacked tables under 620px, and light/dark themes under the same strict CSP.
- Add a detailed pt-BR user manual at `/manual.html` (`manual.html`, `manual.css`, `manual.js`) covering owner and member access, every area, MCP, company mode, the remote proxy check, shortcuts, troubleshooting, CLI and glossary; linked from the console and the sign-in screen.
- Add opt-in `serve --public-ui` (requires `--public-origin`, off by default): serves the static console and manual on the public origin for member tokens. Owner/agent tokens still get `403` there and `/auth/launch` still `404`. The console adapts to the role from `GET /api/me`, which now also returns `displayName` for members (`null` for the owner); server-side gates are unchanged.
- Refuse `#token=` fragment handoff off loopback (`src/ui/session-handoff.js`): on the public origin a link carrying a token is stripped and ignored with a notice, so nobody can sign a member into another account (login CSRF); the loopback `serve --open` launch flow is unchanged.
- Close the pre-merge security gate findings on `--public-ui`: off loopback the console sends only member-shaped tokens (`rsm_` + 43 base64url characters, `isTokenAllowedOnHost`), checked both in the sign-in form and on every token read (`getToken`), so an owner or agent token never reaches the reverse proxy before the server's `403`; the fragment cleanup rebuilds the URL from `location.href`, so a `//host` path cannot make `history.replaceState` throw and keep the token in the URL; and a boolean CLI flag no longer counts when it is the value of another option (`--token --public-ui` sets the token, not the public UI), parsed left to right over every value option of `main.ts` and `org.ts`. Regression tests in `test/ui-console.test.ts`.
- Change the documented proxy check in `docs/company-mode.md` from "`/` must 404" to `GET /auth/launch?code=teste` answering `{"error":"not_found"}`, which stays valid with `--public-ui`.
- Add `test/ui-console.test.ts`: static asset whitelist and CSP on loopback, `404` on the public origin without the flag, member-only access with the flag, the proxy check, startup/CLI rejection of `--public-ui` without `--public-origin`, and markup contracts (every `app.js` ID exists once, no inline script/style, manual anchors resolve).

## [0.3.3] - 2026-12-10

- Switch runtime dependency in `package.json` (`bun.lock`) from local workspace path to published npm `relembra@1.0.0-beta.15` for standalone public installation, add public GitHub repository metadata (`mneves75/relembra-studio`), sanitize example Tailnet test vectors and local workstation paths in docs/tests, and stabilize the `F-01` microbenchmark timing assertion under high host load (`P-1`).

## [0.3.2] - 2026-12-10

- Fix `HN-02`, `HN-03` & `compileDossier` non-oracle validation (`src/db/hub.ts`): validate referenced `artifactId`, `itemId`, and `spanId` rows inside the target writable scope and check liveness before inserting facts, comparison cells, or dossier claims, returning identical `MemoryNotFoundError` (`404`) responses for foreign-scope and nonexistent IDs instead of distinct SQL trigger vs FK `500` or `403` errors.
- Sync `docs/company-mode.md`, `SECURITY.md`, `AGENTS.md`, `README.md`, `package.json`, and `src/version.ts` for `v0.3.2`, including accurate documentation of additive `org_token` expiry migration for pre-`v0.3.1` databases.

## [0.3.1] - 2026-12-10

- Fix `SEC-03`: add mandatory absolute expiry (`expires_at`, default `90` days, max `365` via `--ttl-days`) and idle timeout (`idle_ttl_ms` + `last_used_at`, default `30` days via `--idle-days`) to `org_token`, with idempotent in-place backfill for pre-v0.3.1 databases, automatic `401` and open SSE stream closure on expiry without extending idle timeouts during passive SSE revalidation (`touchLastUsed: false`), `activeTokens` expiry filtering in `stats()`, and expiry metadata in `org token issue|list`.
- Fix `HN-01`: eliminate `403` vs `404` object existence oracle across `approveFactToRelembra`, `rejectFactCandidate`, `planPurge`, and `executePurge` by checking owner capability before DB lookup and returning `MemoryNotFoundError` (`404`) for out-of-scope IDs.
- Fix `F-01` (`SEC-11`, CWE-1333): replace quadratic `upper.slice(i)` + per-whitespace regex splitting in `src/security/policy.ts` and backtracking trailing regex in `src/connectors/github.ts` (`extractInlineSpdxIdentifiers`) with a single-pass `O(n)` SPDX tokenizer and recursive-descent parser capped at `MAX_SPDX_EXPRESSION_LENGTH = 256`, `64` tokens, and paren depth `16`, plus linear comment-closer stripping emitting fail-closed `"__SPDX_OVERSIZED__"` on oversized inline headers.
- Fix `H-03` & sync security policy docs: replace the absolute-path `../relembra/dist` hash in `SECURITY.md` with the reproducible relative-path aggregate SHA-256 (`1f98b8f5c15a3637b013298a0e69cc4ced1be88e0f153642cd7bd213e7d84f5b` via `(cd ../relembra && find dist -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256)`) and document `v0.3.1` Company Mode member-token / `--public-origin` security boundaries.
- Add `O(n)` adversarial SPDX tests (`test/ssrf-and-canon.test.ts`, `test/connectors.test.ts`) and `SEC-03` / `HN-01` regression tests (`test/org-company-mode.test.ts`).

## [0.3.0] - 2026-12-10

- Add company mode: a member directory (`org_member`, `org_team`, `org_team_member`, `org_grant`, `org_token`, `org_event`, `org_state`) created in place on existing databases by idempotent DDL, with teams, exact-scope `read`/`write` grants, and per-person `rsm_…` bearer tokens stored only as SHA-256 hashes.
- `serve` always attaches the directory, so the first `serve` after upgrading adds the seven empty `org_*` tables to the database it opens, including `~/.relembra/relembra.db` under `--use-relembra`. Existing tables and rows are left untouched; this is deliberate, so members added from the CLI work without restarting the server.
- Resolve member tokens against the directory on every request, so disabling a member, revoking a token, or changing a grant applies on the next call from any process. Offboarding revokes every token of the member, voids their pending attachment tickets, and ends their open SSE streams; a revoked grant narrows open streams.
- Keep members out of every owner surface: a member principal owns, promotes, and pins nothing, so scope policies, purge, Layer 3 approval and rejection, and `eval` stay owner-only over HTTP and MCP.
- Restrict `GET /api/audit` for non-owners to the rows they caused; scope owners still see every reader's trail.
- Add `relembra-studio org` commands (`member add|import|list|disable|enable|remove`, `team add|list|join|leave`, `grant`, `revoke`, `grants`, `token issue|list|revoke`, `access`, `stats`, `events`) with JSON output and CSV roster import.
- Add `serve --public-origin https://host` for a TLS reverse proxy in front of the loopback server: the public `Host` admits member tokens only, refuses owner and agent tokens with `403`, hides `/auth/launch` and the owner web UI, and pairs only with the public `Origin`.
- Close the gaps found by the independent review and the pre-merge security audit: an attachment ticket is redeemable only while its scope is still readable by the redeemer (`StudioHub.consumeAttachmentTicket` now takes the principal instead of its id); dossier and matrix lookups by id or slug resolve only inside the caller's readable scopes, so a foreign slug answers `not_found` and cannot shadow the caller's own; an ingest job in flight re-resolves its submitter right before committing (`IngestJobRunner` `refreshPrincipal`, `OrgDirectory.refresh`) and fails without writing once the member is offboarded or loses `write`; and with `--public-origin` a loopback `Host` that arrives with forwarding headers is refused with `403 forwarded_request_on_loopback_host`.
- Record the two public-origin refusals on the owner's security event trail under the trail's own per-type rate limit (`StudioHub.recordSecurityEvent`, 10 rows per type per minute): a forwarded request on a loopback `Host` is a `host_origin_denied` event with detail `forwarded_request_on_loopback_host`, and an owner or agent token presented at the public `Host` is a `local_credential_on_public_origin` event that is rate-limited but never pruned with the anonymous denials, so a flood of those cannot hide it and no refused request costs one database write each.
- Add `test/org-company-mode.test.ts`, `test/org-requirements.test.ts` (written by the independent review) and `test/org-scale.test.ts`, plus the 3,000-member evidence report in `docs/evidence/company-scale-3000.json` and the operator guide in `docs/company-mode.md`.

## [0.2.0] - 2026-12-10

- Add single-use 24-byte CSPRNG `GET /auth/launch` loopback launch codes (60 s TTL, `timingSafeEqual`, `Host` check, `Referrer-Policy: no-referrer`) and `--open [--browser chrome]` CLI flags without passing persistent Bearer tokens in argv.
- Add `--use-relembra` CLI flag connecting to `$RELEMBRA_HOME/relembra.db` while keeping snapshots/keys isolated inside `~/.relembra-studio/vault`.
- Add `discoverOwnerScopes()` so pre-existing Layer 3 `memories` and `artifact` scopes are exposed strictly to the authenticated human owner while confining `mcpAgentToken` to explicit agent scopes.
- Add `GET /api/relembra/stats`, structured `results` on `POST /api/relembra/find`, and unified Hub + Layer 3 search with `#search-scope` and `hashchange` handling in the Web UI.
- Fix responsive header wrapping (`overflow-x: clip`, `min-width: 0`, `flex-wrap: wrap`) and singular/plural UI status formatting.
- Harden security boundaries from `mneves-security` deploy-gate audits (`gpt-6.2-sol`) and add `SECURITY.md` local privacy, retention, pinned host-binary/dependency inventory, and incident-response documentation:
  - Isolate `git`, `yt-dlp`, `mlx_whisper`, and `pdftotext` subprocesses behind explicit allowlist `buildMinimalSubprocessEnv` (`PATH`, `LANG`/`LC_*`, `TZ`, `TMPDIR`) plus Git credential/config zeroing (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `HOME=/nonexistent`, `-c credential.helper=`, `-c core.askPass=`, `GIT_SSH_COMMAND=false`, `--no-recurse-submodules`, `core.bigFileThreshold=1m`) and uniform `startSsrfPinningProxy` routing across `clone`, bounded `ls-tree` + `--literal-pathspecs checkout`, and `ls-remote` (`H-01`, `M-01`).
  - Fail closed on clean-room enforcement via pre-checkout tree-wide `git ls-tree -r -l --full-tree -z HEAD` license discovery (rejecting symlinks, missing root, >25,000 entries, or unrecognized notices), full-file `SPDX-License-Identifier:` inspection without 40-line/80-char cutoffs, whole-expression `validateSpdxExpression` validation before `OR` ranking, `raw.githubusercontent.com`, URL overrides, redirects, mixed copyleft+permissive notices, and `v_clean_room_items` / `StudioHub` items with `clean_room_tier = 'unknown'` under `standard` and `strict_mit` (`M-02`, `SEC-11`).
  - Fence concurrent `ingestExtractedArtifact` (`OpConflictError`), persist `{ opId, principalId }` inside `pending_fact_promotion`, persist recovery metadata before destructive phases in `executePurge`, downgrade `deletion_ledger` to `'partial'` if final WAL truncation fails, cover interrupted `'running'` `owner_purge` rows in `resumePartialPurges(owner)` / `POST /api/purge/resume` and `exportErasureTombstones(owner)`, and support `replayErasures(owner, tombstones)` after backup restores (`M-03`, `CMP-06`).
  - Replace nested PDF literal regexes with an `O(n)` single-pass linear parser capped at 4 MiB / 10,000 `BT..ET` blocks (`M-04`) and enforce `%PDF-` header / non-binary upload validation (`isValidPdfHeader`) before invoking parsers or `pdftotext` (`SEC-14`).
  - Unconditionally call `clearProtectedViews()` (including clearing `#bearer-token-input`), abort in-flight requests, bump `sessionEpoch`, gate owner-only `/api/eval/runs`, and reset SSE/dialogs on every `#auth-form` and `#token=` transition (`M-05`).
  - Unify `canPrincipalViewJob` visibility across `getJob`, `listJobs`, MCP `tasks/get`, and live SSE `SseBroker` filtering (`SEC-07`, `SEC-17`), bound MCP stdio frames at 4 MiB with strict JSON-RPC envelope validation (`SEC-11`), unify `sanitizeDiagnosticMessage` across HTTP/job/MCP error paths (`M-06`, `SEC-12`), bound denial writes + prioritize owner events in `security_audit_event` (`SEC-18`), remove `--print-token` from the default quickstart (`R-02`), document lost-device runbook + dual-handle SQLite PRAGMAs in `SECURITY.md`, share `IngestRateLimitError` concurrency caps across `submit*` and `refreshArtifact`, cap `startSsrfPinningProxy` with hard `tunnelMaxWallClockMs` deadlines (`M-07`), and enforce token trimming + `formatTokenHint` (`L-01`).

## [0.1.0] - 2026-12-09

- Release initial clean-room MIT second-brain and AI agent research hub built on `relembra`.
- Add SQLite v3.1 schema with strict PRAGMAs, AES-256-GCM vault with one-shot 120 s attachment tickets, multi-modal ingestion connectors, MCP `2026-07-28` (`stdio` + Streamable HTTP/SSE), 6-workspace Vanilla UI, and deterministic 40-question × 13-category `eval` suite.
