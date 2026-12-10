# Changelog

All notable changes to **Relembra Studio** are documented in this file.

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

- Release initial clean-room MIT second-brain and AI agent research hub built on `relembra` (`file:../relembra`).
- Add SQLite v3.1 schema with strict PRAGMAs, AES-256-GCM vault with one-shot 120 s attachment tickets, multi-modal ingestion connectors, MCP `2026-07-28` (`stdio` + Streamable HTTP/SSE), 6-workspace Vanilla UI, and deterministic 40-question × 13-category `eval` suite.
