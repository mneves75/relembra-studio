# Security, Privacy & Local Operations Policy (`relembra-studio`)

Relembra Studio (`v0.2.0`) is a **local-first, single-owner workstation service** bound strictly to loopback (`127.0.0.1`). It does not expose a public multi-tenant SaaS endpoint, accept third-party user accounts, process payments, or run telemetry/analytics SDKs.

## 1. Threat Model & Authentication Boundaries

- **Loopback & CVE-2025-66414 defense (accepted local transport posture):** HTTP, SSE, and Streamable HTTP `/mcp` bind to `127.0.0.1:<port>` and enforce port-exact `Host` and browser `Origin` allowlists (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`). Loopback-only plaintext HTTP is explicitly accepted by the single workstation owner while remote multi-host TLS via Tailscale Serve (`*.ts.net`) remains deferred to Phase 3.
- **Principal separation:**
  - `ownerToken` (`human`, `trustCeiling: "owner"`): full control over owned scopes, Layer 3 promotions (`kb_promote_candidate`), scope clean-room policies, evaluation suite (`eval`), security audit log (`GET /api/audit`), partial purge resume (`POST /api/purge/resume`), and verifiable 4-stage purges (`purge`).
  - `mcpAgentToken` (`agent`, `trustCeiling: "agent"`): confined strictly to configured agent scopes (default `research/global`), denied Layer 3 fact promotion, `eval`, purge, purge-resume, security-event history, and owner job diagnostics (`getJob`, `listJobs`, and live SSE `job_upsert` filtering via canonical `canPrincipalViewJob`).
- **One-shot UI launch codes (`GET /auth/launch`):** Single-use 24-byte (`192-bit` `base64url`) CSPRNG launch codes (`60 s` TTL, verified with `timingSafeEqual`, `Host`-pinned, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`) exchange into `#token=...` fragments that `src/ui/app.js` strips immediately from the browser URL bar. Replacing or clearing credentials via `#auth-form` or `#token=` unconditionally wipes protected DOM panels, aborts in-flight fetches, increments `sessionEpoch`, closes dialogs/SSE streams, and clears the password input.
- **CaMeL & error redaction:** AI/agent retrieved outputs apply `CaMeL` XML escaping (`escapeCaMeLValue`), HTTP and MCP JSON-RPC/`tools/call` error paths sanitize diagnostic text via `sanitizeDiagnosticMessage` (URL credentials/query stripping + Bearer/token secret scrubbing), and `security_audit_event` records `host_origin_denied`, `launch_code_issued`, `launch_code_redeemed`, `launch_code_denied`, `auth_denied`, `policy_updated`, `purge_resumed`, and `erasure_replayed` without raw tokens.

## 2. Data Map, Local Privacy & Retention

| Data Store / Artifact | Location (Default) | Protection | Retention & Erasure |
|---|---|---|---|
| SQLite database (`artifact`, `item`, `span`, `memories`) | `~/.relembra/relembra.db` (or `~/.relembra-studio/studio.db`) | Host OS ACLs (`0600` files, `0700` dirs) + verified macOS FileVault (`FileVault is On.`) + `screenLock delay is immediate`; `PRAGMA secure_delete = ON`, `journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON` | Retained locally until explicit `purge`, `resumePartialPurges`, or `replayErasures`; pre-Studio backup verified before schema addition |
| Encrypted vault snapshots & attachment tickets | `~/.relembra-studio/vault/{keys,envelopes}` | Per-envelope AES-256-GCM encryption + isolated `.dek` keys (`0700`/`0600`) + single-use 120 s download tickets | Shredded post-commit during `executePurge` / `replayErasures`; zero plaintext archive retained outside vault |
| Pre-Studio backup | `~/.relembra-studio/backups/relembra-pre-studio-20261209.db` | POSIX mode `0600`, verified `PRAGMA integrity_check = ok` | Operator-managed retention; after backup restore, run `replayErasures(owner, tombstones)` from `exportErasureTombstones(owner)` to clear previously purged records |
| Ephemeral subprocess workdirs | `$TMPDIR/rst-*` | Minimal allowlist environment (`buildMinimalSubprocessEnv`); non-ambient Git isolation (`GIT_CONFIG_GLOBAL=/dev/null`, `-c credential.helper=`, `HOME=/nonexistent`) | Deleted synchronously in `finally` blocks after extraction |

- **Verifiable 4-stage purge, crash recovery & backup erasure replay:** `executePurge` claims the confirmation plan atomically, soft-hides the artifact/items (`deleted_at`) so concurrent ingest (`OpConflictError`) or promotion cannot attach, reconciles orphan and crash-interrupted `running` `pending_fact_promotion` rows against `relembra`'s durable `ops(principal_id, op_id)` table, hard-deletes rows, shreds encrypted vault envelopes post-commit, runs `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)` down to `[0, 0, 0]`, and exposes `hub.reconcilePendingPromotions(owner)`, `hub.resumePartialPurges(owner)` (`POST /api/purge/resume`), and `hub.exportErasureTombstones(owner)` + `hub.replayErasures(owner, tombstones)` so post-crash partial purges and restored backups converge cleanly.
- **Clean-room license gate & upload format validation:** Strict SPDX allowlist (`PERMISSIVE_SPDX_ALLOWLIST`) with balanced-parenthesis / strict atom validation; `git clone --no-checkout` + `git ls-tree -r -l --full-tree -z HEAD` discovers tree-wide root + subdirectory `LICENSE`/`COPYING`/`UNLICENSE` files (failing closed on symlinks, missing root, >25,000 entries, or unrecognized text) BEFORE bounded blob checkout (`16 MiB` cap), full-file `SPDX-License-Identifier:` inspection (no 40-line or 80-char cutoff), and fail-closed `item.clean_room_tier` filtering. Binary `pdf_paper` uploads verify `%PDF-[12].\d` headers (`isValidPdfHeader`) before invoking `pdftotext` or scanners, and `local_doc` base64 uploads reject NUL-byte binaries.

## 3. Dependency & Runtime Binary Inventory

- **Runtime dependencies (`package.json`):** only local sibling package `relembra` (`file:../relembra`), verified version `1.0.0-beta.15` (`dist/` aggregate SHA-256 `680479fb2202dd11b545bca2af695478f0123b78d4e96ef7e0f84b4a3673b6b5`, zero third-party npm runtime packages).
- **Development/build dependencies:** `@biomejs/biome` (`2.6.7`), `typescript` (`7.0.2`), `@types/bun` (`1.4.4`), `@types/node` (`^24.0.0`).
- **Workstation CLI executables verified on `PATH` and invoked via `buildMinimalSubprocessEnv`:**
  - `git` (`2.56.1`): `--no-checkout` + `ls-tree -r -l --full-tree -z HEAD` + `--literal-pathspecs` bounded checkout without submodules, pinned through `startSsrfPinningProxy`.
  - `yt-dlp` (`2026.12.06`) & `ffmpeg` (`9.1`): caption extraction routed through `startSsrfPinningProxy`, temp media deleted in `finally`. Note: optional `mlx_whisper` local ASR is NOT installed on this workstation (`extractVideoArtifact` captions-only unless owner installs and pins a verified local model hash).
  - `pdftotext` (Poppler `26.12.0`): optional local fallback only after `%PDF-` magic-header validation and linear `O(n)` native PDF text scanner.
  - `gitleaks` (`8.30.1`): repository & build secret history verification during release gating.
- **Resource bounds:** `IngestJobRunner` enforces upload size (`4 MiB`), upload format checks, and shared global (`4`) / per-principal (`2`) concurrency caps across both `submit*` ingest and `refreshArtifact` (`IngestRateLimitError` -> HTTP `429`), while `startSsrfPinningProxy` caps `CONNECT` concurrency (`16`), socket idle timeout (`60 s`), hard wall-clock deadline (`tunnelMaxWallClockMs`, default `60 s`), and transfer budget (`32 MiB`).

## 4. Incident Response, Token Rotation & Backup Restore

- **Rotate compromised tokens immediately:** Stop the local daemon (`Ctrl-C` / `SIGTERM`), confirm the old PID exited, and restart `relembra-studio serve`; fresh 32-byte CSPRNG `ownerToken` and `mcpAgentToken` values are generated on every start (previous tokens return HTTP `401` and log `auth_denied` without secret values). Restarting clears all pending `24-byte` `/auth/launch` codes.
- **Inspect audit trail, resume partial purges & purge leaked content:** Query `GET /api/audit` (`audit` + owner-only `securityEvents`) and run `relembra doctor`; run `relembra-studio purge <artifactId>`, `POST /api/purge/resume` (`resumePartialPurges(owner)`), and `exportErasureTombstones(owner)` before destructive operations.
- **Restore verified database backup + replay erasures:** Stop the daemon cleanly (`SIGTERM`), run `cp ~/.relembra-studio/backups/relembra-pre-studio-20261209.db ~/.relembra/relembra.db && chmod 0600 ~/.relembra/relembra.db`, run `relembra doctor`, and run `hub.replayErasures(owner, tombstones)` on any previously exported erasure tombstones so purged items stay erased across backup recovery.
- **Verified host disk & screen-lock posture:** macOS `FileVault is On.` (`fdesetup status`) and `screenLock delay is immediate` (`sysadminctl -screenLock status`) verified on the operator workstation; re-verify after OS updates or workstation migration.

## 5. Disclosure & Ownership

- **Operator & security contact:** `mneves75` (single local workstation owner/maintainer). This local workstation build has no configured public Git remote; report or handle issues directly through the owner operator channel (private GitHub Security Advisories apply only if an upstream private remote is configured later).
