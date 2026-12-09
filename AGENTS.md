# Relembra Studio — Clean-Room MIT Contributor Contract

- Clean-room MIT codebase. Never copy AGPL or proprietary source code into this repository.
- Zero third-party runtime npm dependencies (`dependencies` holds only `"relembra": "file:../relembra"`).
- All SQLite connections MUST enforce `PRAGMA foreign_keys = ON`, `PRAGMA recursive_triggers = ON`, `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, and `PRAGMA secure_delete = ON`.
- Every outbound fetch passes through `resolveAndPinFetch` (atomic IP-pinning blocking RFC1918, loopback, Tailscale CGNAT `100.64.0.0/10`, ULA `fc00::/7`, IPv4-mapped/translated, NAT64, `.ts.net`, `.local`, userinfo `@`, obscure IPs, and redirects).
- Client scopes (`client/*`) are strictly locked to local-only extraction (`allow_external_fetch = 0`, `allow_external_apis = 0`).
- Verification commands: `bun run typecheck`, `bun run lint`, `bun run build`, `bun test`, `bun run test:node`, `gitleaks git`.
