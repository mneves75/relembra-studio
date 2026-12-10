# Relembra Studio (`v0.2.0`) — Clean-Room MIT Contributor Contract

- Clean-room MIT codebase. Never copy AGPL or proprietary source code into this repository.
- Single source of truth for versioning: `STUDIO_VERSION` in `src/version.ts` and `"version"` in `package.json` must match cleanly (`test/e2e-cli-and-browser.test.ts` asserts parity).
- Zero third-party runtime npm dependencies (`dependencies` holds only `"relembra": "file:../relembra"`).
- All SQLite connections MUST enforce `PRAGMA foreign_keys = ON`, `PRAGMA recursive_triggers = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, and `PRAGMA secure_delete = ON`.
- Outbound fetches use `resolveAndPinFetch` (atomic IP-pinning blocking RFC1918, loopback, Tailscale CGNAT `100.64.0.0/10`, ULA `fc00::/7`, IPv4-mapped/translated, NAT64, `.ts.net`, `.local`, userinfo `@`, obscure IPs, and redirects); external subprocesses (`git`, `yt-dlp`) MUST route through the loopback CONNECT/HTTP proxy `startSsrfPinningProxy`.
- Clean-room SPDX firewall (`PERMISSIVE_SPDX_ALLOWLIST`) fails closed to `"unknown"` on unrecognized expressions without falling back to `package.json`, and persists `license_spdx` + `clean_room_tier` immutably per `item` revision.
- Owner vs agent boundary: `discoverOwnerScopes()` expands pre-existing `memories` and `artifact` scopes ONLY for the human owner principal; `mcpAgentToken` remains strictly confined to explicit agent scopes (`research/global` by default), with HTTP Host/Origin checked per bound port, `/auth/launch` single-use 60s codes, unified CaMeL XML escaping (`escapeCaMeLValue`), and async 4-state `executePurge` (`VACUUM` + Layer 3 redaction + vault shred + final WAL truncate).
- Verification commands: `env -u NODE_OPTIONS bun run build`, `env -u NODE_OPTIONS bun run typecheck`, `env -u NODE_OPTIONS bun run lint`, `env -u NODE_OPTIONS bun test`, `env -u NODE_OPTIONS bun run test:node`, and `gitleaks git .`.
