# Changelog

All notable changes to **Relembra Studio** are documented in this file.

## [0.2.0] - 2026-12-09

- Add single-use CSPRNG `GET /auth/launch` loopback launch codes (60 s TTL, `timingSafeEqual`, `Host` check, `Referrer-Policy: no-referrer`) and `--open [--browser chrome]` CLI flags without passing persistent Bearer tokens in argv.
- Add `--use-relembra` CLI flag connecting to `$RELEMBRA_HOME/relembra.db` while keeping snapshots/keys isolated inside `~/.relembra-studio/vault`.
- Add `discoverOwnerScopes()` so pre-existing Layer 3 `memories` and `artifact` scopes are exposed strictly to the authenticated human owner while confining `mcpAgentToken` to explicit agent scopes.
- Add `GET /api/relembra/stats`, structured `results` on `POST /api/relembra/find`, and unified Hub + Layer 3 search with `#search-scope` and `hashchange` handling in the Web UI.
- Fix responsive header wrapping (`overflow-x: clip`, `min-width: 0`, `flex-wrap: wrap`) and singular/plural UI status formatting.
- Harden security boundaries from `mneves-security` deploy-gate audits (`gpt-6.2-sol`) and add `SECURITY.md` local privacy, retention, dependency, and incident-response documentation:
  - Isolate `git`, `yt-dlp`, `mlx_whisper`, and `pdftotext` subprocesses behind explicit allowlist `buildMinimalSubprocessEnv` (`PATH`, `LANG`/`LC_*`, `TZ`, `TMPDIR`) plus Git credential/config zeroing (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `HOME=/nonexistent`, `-c credential.helper=`, `-c core.askPass=`, `GIT_SSH_COMMAND=false`, `--no-recurse-submodules`, `core.bigFileThreshold=1m`) and uniform `startSsrfPinningProxy` routing across `clone`, `sparse-checkout set`, and `ls-remote` (`H-01`, `M-01`).
  - Fail closed on clean-room enforcement across root + subdirectory `LICENSE`/`COPYING` files, inline `SPDX-License-Identifier:` headers (`extractInlineSpdxIdentifiers`), `raw.githubusercontent.com`, explicit web/link modality overrides on GitHub URLs, post-redirect GitHub targets, mixed copyleft+permissive notices, and `v_clean_room_items` / `StudioHub` items with `clean_room_tier = 'unknown'` under `standard` and `strict_mit` (`M-02`).
  - Fence concurrent `ingestExtractedArtifact` on the purging `(scope, canonicalKey)` (`OpConflictError`), track `pending_fact_promotion` durably inside `deletion_ledger`, preserve failed rollback redactions with `reconcilePendingPromotions(owner)`, and converge `executePurge` through soft-hide, redaction, hard delete, post-commit vault shred, `VACUUM`, and final `WAL` truncate (`M-03`).
  - Replace nested PDF literal regexes with an `O(n)` single-pass linear parser capped at 4 MiB / 10,000 `BT..ET` blocks (`M-04`).
  - Unconditionally call `clearProtectedViews()` (including clearing `#bearer-token-input`), abort in-flight requests, bump `sessionEpoch`, and reset SSE/dialogs on every `#auth-form` and `#token=` transition (`M-05`).
  - Sanitize URLs/secrets inside error strings and persisted `ingest_job.error_detail` (`redactUrlForError`, `redactUrlsInText`), restrict `getJob`/`listJobs` of agent vs owner jobs (`M-06`), enforce bounded job concurrency (`IngestRateLimitError` -> HTTP `429`), cap `startSsrfPinningProxy` `CONNECT` tunnel concurrency/timeout/`maxTunnelBytes`, and bound repository checkout/file walks (`M-07`), plus custom token trimming/validation and masked `formatTokenHint` (`L-01`).

## [0.1.0] - 2026-12-09

- Release initial clean-room MIT second-brain and AI agent research hub built on `relembra` (`file:../relembra`).
- Add SQLite v3.1 schema with strict PRAGMAs, AES-256-GCM vault with one-shot 120 s attachment tickets, multi-modal ingestion connectors, MCP `2026-07-28` (`stdio` + Streamable HTTP/SSE), 6-workspace Vanilla UI, and deterministic 40-question × 13-category `eval` suite.
