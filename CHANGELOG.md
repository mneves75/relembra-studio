# Changelog

All notable changes to **Relembra Studio** are documented in this file.

## [0.3.0] - 2026-12-10

- Add company mode: a member directory (`org_member`, `org_team`, `org_team_member`, `org_grant`, `org_token`, `org_event`, `org_state`) created in place on existing databases by idempotent DDL, with teams, exact-scope `read`/`write` grants, and per-person `rsm_…` bearer tokens stored only as SHA-256 hashes.
- `serve` always attaches the directory, so the first `serve` after upgrading adds the seven empty `org_*` tables to the database it opens, including `~/.relembra/relembra.db` under `--use-relembra`. Existing tables and rows are left untouched; this is deliberate, so members added from the CLI work without restarting the server.
- Resolve member tokens against the directory on every request, so disabling a member, revoking a token, or changing a grant applies on the next call from any process. Offboarding revokes every token of the member, voids their pending attachment tickets, and ends their open SSE streams; a revoked grant narrows open streams.
- Keep members out of every owner surface: a member principal owns, promotes, and pins nothing, so scope policies, purge, Layer 3 approval and rejection, and `eval` stay owner-only over HTTP and MCP.
- Restrict `GET /api/audit` for non-owners to the rows they caused; scope owners still see every reader's trail.
- Add `relembra-studio org` commands (`member add|import|list|disable|enable|remove`, `team add|list|join|leave`, `grant`, `revoke`, `grants`, `token issue|list|revoke`, `access`, `stats`, `events`) with JSON output and CSV roster import.
- Add `serve --public-origin https://host` for a TLS reverse proxy in front of the loopback server: the public `Host` admits member tokens only, refuses owner and agent tokens with `403`, hides `/auth/launch` and the owner web UI, and pairs only with the public `Origin`.
- Close the gaps found by the independent review and the pre-merge security audit: an attachment ticket is redeemable only while its scope is still readable by the redeemer (`StudioHub.consumeAttachmentTicket` now takes the principal instead of its id); dossier and matrix lookups by id or slug resolve only inside the caller's readable scopes, so a foreign slug answers `not_found` and cannot shadow the caller's own; an ingest job in flight re-resolves its submitter right before committing (`IngestJobRunner` `refreshPrincipal`, `OrgDirectory.refresh`) and fails without writing once the member is offboarded or loses `write`; and with `--public-origin` a loopback `Host` that arrives with forwarding headers is refused with `403 forwarded_request_on_loopback_host`.
- Add `test/org-company-mode.test.ts`, `test/org-requirements.test.ts` (written by the independent review) and `test/org-scale.test.ts`, plus the 3,000-member evidence report in `docs/evidence/company-scale-3000.json` and the operator guide in `docs/company-mode.md`.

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
