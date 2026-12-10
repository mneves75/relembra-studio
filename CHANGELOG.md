# Changelog

All notable changes to **Relembra Studio** are documented in this file.

## [0.2.0] - 2026-12-09

- Add single-use CSPRNG `GET /auth/launch` loopback launch codes (60 s TTL, `timingSafeEqual`, `Host` check, `Referrer-Policy: no-referrer`) and `--open [--browser chrome]` CLI flags without passing persistent Bearer tokens in argv.
- Add `--use-relembra` CLI flag connecting to `$RELEMBRA_HOME/relembra.db` while keeping snapshots/keys isolated inside `~/.relembra-studio/vault`.
- Add `discoverOwnerScopes()` so pre-existing Layer 3 `memories` and `artifact` scopes are exposed strictly to the authenticated human owner while confining `mcpAgentToken` to explicit agent scopes.
- Add `GET /api/relembra/stats`, structured `results` on `POST /api/relembra/find`, and unified Hub + Layer 3 search with `#search-scope` and `hashchange` handling in the Web UI.
- Fix responsive header wrapping (`overflow-x: clip`, `min-width: 0`, `flex-wrap: wrap`) and singular/plural UI status formatting.
- Harden security boundaries from clean-context adversarial review (`gpt-6.2-sol`): strict fail-closed `PERMISSIVE_SPDX_ALLOWLIST` without `package.json` fallback, immutable per-revision `item.clean_room_tier`, loopback `startSsrfPinningProxy` for `git`/`yt-dlp`, async `executePurge` with 16-hex nonce + Layer 3 redaction + vault shred + final WAL truncate, rolled-back ingest envelope shredding, `Buffer` HTML snapshot secret redaction, `redactUrlSecrets`, unified `escapeCaMeLValue` across MCP, port-exact `Host`/`Origin` validation, distinct `ownerToken` vs `mcpAgentToken`, and `STUDIO_VERSION` parity check.

## [0.1.0] - 2026-12-09

- Release initial clean-room MIT second-brain and AI agent research hub built on `relembra` (`file:../relembra`).
- Add SQLite v3.1 schema with strict PRAGMAs, AES-256-GCM vault with one-shot 120 s attachment tickets, multi-modal ingestion connectors, MCP `2026-07-28` (`stdio` + Streamable HTTP/SSE), 6-workspace Vanilla UI, and deterministic 40-question × 13-category `eval` suite.
