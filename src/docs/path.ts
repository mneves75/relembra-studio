const MAX_DOC_PATH_LENGTH = 240;
const CONTROL_OR_UNSEEN_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
const DOC_KEY_PREFIX = "doc:";

/**
 * Normalizes and strictly validates a portable relative POSIX document path
 * (for example, `editorial/newsletter.md`). Rejects traversal, absolute paths,
 * backslashes, drive prefixes, `.git` segments, empty segments, and control chars.
 */
export function normalizeDocPath(rawPath: string): string {
  if (typeof rawPath !== "string") {
    throw new RangeError("docPath must be a string");
  }
  const trimmed = rawPath.trim().normalize("NFC");
  if (trimmed === "") {
    throw new RangeError("docPath cannot be empty");
  }
  if (trimmed.length > MAX_DOC_PATH_LENGTH) {
    throw new RangeError(`docPath exceeds ${MAX_DOC_PATH_LENGTH} characters`);
  }
  if (CONTROL_OR_UNSEEN_RE.test(trimmed)) {
    throw new RangeError("docPath contains forbidden control or invisible characters");
  }
  if (trimmed.includes("\\") || trimmed.includes(":")) {
    throw new RangeError("docPath must use POSIX forward slashes without drive prefixes");
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/")) {
    throw new RangeError("docPath must be relative with no leading or trailing slash");
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new RangeError("docPath contains an empty, dot, or traversal segment");
    }
    if (seg.toLowerCase() === ".git") {
      throw new RangeError("docPath cannot target a .git segment");
    }
  }
  return segments.join("/");
}

/** Builds the canonical key (`doc:<normalizedPath>`) for a living document. */
export function docCanonicalKey(docPath: string): string {
  return `${DOC_KEY_PREFIX}${normalizeDocPath(docPath)}`;
}

/** Extracts the normalized path from a `doc:` canonical key, or `null` for other keys. */
export function docPathFromCanonicalKey(canonicalKey: string): string | null {
  if (!canonicalKey.startsWith(DOC_KEY_PREFIX)) return null;
  const raw = canonicalKey.slice(DOC_KEY_PREFIX.length);
  return raw === "" ? null : raw;
}
