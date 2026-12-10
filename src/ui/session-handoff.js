// The loopback launch flow (`serve --open` -> /auth/launch) hands the token to the console in
// `#token=<tok>`. That handoff only exists on loopback. On a public origin (`--public-ui`) a
// fragment token would let anyone send a member a link that silently signs them into another
// account, so off loopback the fragment is reported but never adopted.

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** @param {string} hostname */
export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname);
}

/**
 * Owner and agent tokens are loopback-only, and the server refuses them on the public origin, but
 * by then the browser has already sent the bearer through the reverse proxy. Off loopback the
 * console therefore only sends member tokens (`rsm_` + 43 base64url characters, as issued).
 * @param {string} token
 * @param {string} hostname `location.hostname`
 */
export function isTokenAllowedOnHost(token, hostname) {
  return isLoopbackHost(hostname) || /^rsm_[A-Za-z0-9_-]{43}$/.test(token);
}

/**
 * @param {string} hash `location.hash`
 * @param {string} hostname `location.hostname`
 * @returns {{ present: boolean, token: string | null }}
 */
export function handoffTokenFromHash(hash, hostname) {
  if (!hash.startsWith("#token=")) return { present: false, token: null };
  if (!isLoopbackHost(hostname)) return { present: true, token: null };
  const raw = hash.slice("#token=".length);
  try {
    return { present: true, token: decodeURIComponent(raw) };
  } catch {
    return { present: true, token: raw };
  }
}
