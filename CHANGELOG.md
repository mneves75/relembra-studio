# Changelog

All notable changes to **Relembra Studio** are documented in this file.

## [0.2.0] - 2026-12-09

- Add single-use CSPRNG `GET /auth/launch` loopback launch codes (60 s TTL, `timingSafeEqual`, `Host` check, `Referrer-Policy: no-referrer`) and `--open [--browser chrome]` CLI flags without passing persistent Bearer tokens in argv.
- Add `--use-relembra` CLI flag connecting to `$RELEMBRA_HOME/relembra.db` while keeping snapshots/keys isolated inside `~/.relembra-studio/vault`.
- Add `discoverOwnerScopes()` so pre-existing Layer 3 `memories` and `artifact` scopes are exposed strictly to the authenticated human owner while confining `mcpAgentToken` to explicit agent scopes.
- Add `GET /api/relembra/stats`, structured `results` on `POST /api/relembra/find`, and unified Hub + Layer 3 search with `#search-scope` and `hashchange` handling in the Web UI.
- Fix responsive header wrapping (`overflow-x: clip`, `min-width: 0`, `flex-wrap: wrap`) and singular/plural UI status formatting.
- Harden security boundaries from `mneves-security` deploy-gate audits (`gpt-6.2-sol`):
  - Isolate `git` subprocesses (`buildIsolatedGitEnv`, `ISOLATED_GIT_CONFIG_ARGS`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `HOME=/nonexistent`, `-c credential.helper=`, `-c core.askPass=`, `GIT_SSH_COMMAND=false`) and pass SSRF-pinning HTTP proxy config uniformly across `clone`, `sparse-checkout set`, and `ls-remote` (`H-01`, `M-01`).
  - Fail closed on clean-room enforcement across `raw.githubusercontent.com`, explicit web/link modality overrides on GitHub URLs, post-redirect GitHub targets, mixed copyleft+permissive `LICENSE`/`COPYING` files, and `v_clean_room_items` / `StudioHub` item revisions with `clean_room_tier = 'unknown'` (`M-02`).
  - Converge `executePurge` with Phase 1 soft-hiding, Phase 2 re-verification of late Layer 3 citations/envelopes under `runImmediate`, and active-source rollback checks in `approveFactToRelembra` (`M-03`).
  - Replace nested PDF literal regexes with an `O(n)` single-pass linear parser capped at 4 MiB / 10,000 `BT..ET` blocks (`M-04`).
  - Guard Web UI async handlers against stale `sessionEpoch` completions after disconnect and handle empty `#token=` fragments by clearing protected views (`M-05`).
  - Trim/validate CLI custom `--token`/`--agent-token` values and mask short `formatTokenHint` outputs (`L-01`), plus strict fail-closed `PERMISSIVE_SPDX_ALLOWLIST`, `startSsrfPinningProxy`, rolled-back ingest envelope shredding, `Buffer` HTML snapshot secret redaction, `redactUrlSecrets`, unified `escapeCaMeLValue` across MCP, port-exact `Host`/`Origin` validation, and `STUDIO_VERSION` parity check.

## [0.1.0] - 2026-12-09

- Release initial clean-room MIT second-brain and AI agent research hub built on `relembra` (`file:../relembra`).
- Add SQLite v3.1 schema with strict PRAGMAs, AES-256-GCM vault with one-shot 120 s attachment tickets, multi-modal ingestion connectors, MCP `2026-07-28` (`stdio` + Streamable HTTP/SSE), 6-workspace Vanilla UI, and deterministic 40-question × 13-category `eval` suite.
