# Security, Privacy & Local Operations Policy (`relembra-studio`)

Relembra Studio (`v0.2.0`) is a **local-first, single-owner workstation service** bound strictly to loopback (`127.0.0.1`). It does not expose a public multi-tenant SaaS endpoint, accept third-party user accounts, process payments, or run telemetry/analytics SDKs.

## 1. Threat Model & Authentication Boundaries

- **Loopback & CVE-2025-66414 defense:** HTTP, SSE, and Streamable HTTP `/mcp` bind to `127.0.0.1:<port>` and enforce port-exact `Host` and browser `Origin` allowlists (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`).
- **Principal separation:**
  - `ownerToken` (`human`, `trustCeiling: "owner"`): full control over owned scopes, Layer 3 promotions (`kb_promote_candidate`), scope clean-room policies, evaluation suite (`eval`), and verifiable 4-stage purges (`purge`).
  - `mcpAgentToken` (`agent`, `trustCeiling: "agent"`): confined strictly to configured agent scopes (default `research/global`), denied Layer 3 fact promotion, `eval`, purge, and owner job diagnostics in shared scopes (`getJob` / `listJobs`).
- **One-shot UI launch codes (`GET /auth/launch`):** Single-use 32-byte CSPRNG launch codes (`60 s` TTL, verified with `timingSafeEqual`, `Host`-pinned, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`) exchange into `#token=...` fragments that `src/ui/app.js` strips immediately from the browser URL bar. Replacing or clearing credentials via `#auth-form` or `#token=` unconditionally wipes protected DOM panels, aborts in-flight fetches, increments `sessionEpoch`, closes dialogs/SSE streams, and clears the password input.
- **Unrestricted local-first defaults:** AI/agent retrieved outputs carry `CaMeL` XML escaping (`escapeCaMeLValue`) and never execute autonomous OS commands outside explicitly bounded connector routines.

## 2. Data Map, Local Privacy & Retention

| Data Store / Artifact | Location (Default) | Protection | Retention & Erasure |
|---|---|---|---|
| SQLite database (`artifact`, `item`, `span`, `memories`) | `~/.relembra/relembra.db` (or `~/.relembra-studio/studio.db`) | Host OS ACLs (`0600` files, `0700` dirs) + full-disk encryption (macOS FileVault); `PRAGMA secure_delete = ON`, `journal_mode = WAL`, `synchronous = FULL`, `foreign_keys = ON` | Retained locally until explicit `purge` or `relembra redact`; reversible backup snapshot stored before Studio table creation |
| Encrypted vault snapshots & attachment tickets | `~/.relembra-studio/vault/{keys,envelopes}` | Per-envelope AES-256-GCM encryption + isolated `.dek` keys (`0700`/`0600`) + single-use 120 s download tickets | Shredded post-commit during `executePurge`; zero plaintext archive retained outside vault |
| Pre-Studio backup | `~/.relembra-studio/backups/relembra-pre-studio-20261209.db` | POSIX mode `0600`, `PRAGMA integrity_check = ok` | Operator-managed retention; exclude/shred backup copies separately when legal erasure is required |
| Ephemeral subprocess workdirs | `$TMPDIR/rst-*` | Minimal allowlist environment (`buildMinimalSubprocessEnv`); non-ambient Git isolation (`GIT_CONFIG_GLOBAL=/dev/null`, `-c credential.helper=`, `HOME=/nonexistent`) | Deleted synchronously in `finally` blocks after extraction |

- **Verifiable 4-stage purge & crash recovery:** `executePurge` claims the confirmation plan atomically, soft-hides the artifact/items (`deleted_at`) so no concurrent ingestion (`OpConflictError`) or fact promotion can attach, reconciles and redacts bridged/orphan Layer 3 memories under `deletion_ledger`, hard-deletes rows, shreds encrypted vault envelopes post-commit, runs `VACUUM` and `PRAGMA wal_checkpoint(TRUNCATE)` down to `[0, 0, 0]`, and exposes `hub.reconcilePendingPromotions(owner)` to clear any promotion interrupted mid-flight.
- **Clean-room license gate:** Strict SPDX allowlist (`PERMISSIVE_SPDX_ALLOWLIST`), root + subdirectory `LICENSE`/`COPYING` inspection, inline `SPDX-License-Identifier` header inspection across indexed docs/code files, fail-closed `item.clean_room_tier`, and enforcement across URLs, `raw.githubusercontent.com`, redirects, and `ingest_job` routing.

## 3. Dependency & Runtime Binary Inventory

- **Runtime dependencies (`package.json`):** only local workspace package `relembra` (`file:../relembra`, audited sibling version `1.0.0-beta.15`, zero third-party npm runtime packages).
- **Development/build dependencies:** `@biomejs/biome`, `typescript`, `@types/bun`, `@types/node`.
- **Host CLI executables invoked opportunistically via `buildMinimalSubprocessEnv`:**
  - `git` (sparse shallow clone without submodules, `core.bigFileThreshold=1m`, pinned through `startSsrfPinningProxy` with max tunnel byte and concurrency bounds)
  - `yt-dlp` and `mlx_whisper` (video caption/ASR fallback routed through `startSsrfPinningProxy`, temp media deleted in `finally`)
  - `pdftotext` (optional local fallback behind the linear `O(n)` native PDF text scanner)
  - `gitleaks` (repository secret history verification during release gating)
- **Resource bounds:** `IngestJobRunner` limits uploads (`4 MiB`), global concurrent jobs (`4`), and per-principal concurrent jobs (`2`, mapped to HTTP `429`), while `startSsrfPinningProxy` caps `CONNECT` concurrency (`16`), idle/transfer lifetime (`60 s`), and tunnel transfer size (`32 MiB`).

## 4. Incident Response, Token Rotation & Backup Restore

- **Rotate compromised tokens immediately:** Stop the local daemon (`Ctrl-C` / `SIGTERM`), confirm the old PID exited, and restart `relembra-studio serve`; fresh 32-byte CSPRNG `ownerToken` and `mcpAgentToken` values are generated on every start (and never reuse `--token` flags passed previously). Wait > 60 s or restart to invalidate any pending `/auth/launch` codes.
- **Inspect audit trail & purge leaked content:** Query `/api/audit` (or `audit_read`) and `relembra doctor`; run `relembra-studio purge <artifactId>` and `hub.reconcilePendingPromotions(owner)` if untrusted/secret-bearing content must be shredded from DB + vault + WAL.
- **Restore verified database backup:** Stop the daemon cleanly (`SIGTERM`), run `cp ~/.relembra-studio/backups/relembra-pre-studio-20261209.db ~/.relembra/relembra.db && chmod 0600 ~/.relembra/relembra.db`, and run `relembra doctor`.
- **Host disk encryption requirement:** Keep macOS FileVault (or equivalent full-disk encryption) enabled on the workstation holding `~/.relembra/`, `~/.relembra-studio/`, and backup files.

## 5. Disclosure & Ownership

- **Operator & security contact:** `mneves75` (local workstation owner / maintainer). Report vulnerabilities directly to the owner or via private GitHub Security Advisories once an upstream private repository remote is configured.
