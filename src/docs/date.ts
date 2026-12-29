const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FRONTMATTER_DATE_FIELD_RE = /^(?:date|occurred_at)\s*:\s*(.+)$/i;
const FILENAME_DATE_RE = /(?:^|[^\d])(\d{4}-\d{2}-\d{2})(?!\d)/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/**
 * Parses a strict ISO-8601 calendar date (`YYYY-MM-DD`) or timestamp with explicit timezone
 * (`YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:MM)`) into UTC epoch milliseconds. Rejects impossible
 * calendar dates (e.g. `2026-02-30`), missing timezones, and loose natural-language strings.
 */
export function parseStrictIsoDateToMs(raw: string): number {
  const errMsg = "occurredAt must be a valid ISO-8601 date (YYYY-MM-DD) or timestamp";
  if (typeof raw !== "string") throw new RangeError(errMsg);
  const trimmed = raw.trim();
  if (trimmed === "") throw new RangeError(errMsg);

  const dateMatch = ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    if (!isValidCalendarDate(year, month, day)) throw new RangeError(errMsg);
    const out = new Date(0);
    out.setUTCFullYear(year, month - 1, day);
    return out.getTime();
  }

  const tsMatch = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!tsMatch) throw new RangeError(errMsg);

  const year = Number(tsMatch[1]);
  const month = Number(tsMatch[2]);
  const day = Number(tsMatch[3]);
  const hour = Number(tsMatch[4]);
  const minute = Number(tsMatch[5]);
  const second = Number(tsMatch[6]);
  if (!isValidCalendarDate(year, month, day)) throw new RangeError(errMsg);
  if (hour > 23 || minute > 59 || second > 59) throw new RangeError(errMsg);

  const tz = tsMatch[8] as string;
  if (tz !== "Z") {
    const offHour = Number(tsMatch[10]);
    const offMin = Number(tsMatch[11]);
    if (offHour > 23 || offMin > 59) throw new RangeError(errMsg);
  }

  const ms = Date.parse(trimmed);
  if (!Number.isSafeInteger(ms)) throw new RangeError(errMsg);
  return ms;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/**
 * Extracts an explicit source date from optional leading YAML frontmatter (`date:` / `occurred_at:`)
 * or a `YYYY-MM-DD` token in `docPath`'s basename. Invalid candidates are ignored rather than
 * aborting bulk imports. Never falls back to filesystem `mtime` or current clock time.
 */
export function extractDocumentDateMs(text: string, docPath?: string): number | undefined {
  const fmMatch = FRONTMATTER_RE.exec(text);
  if (fmMatch) {
    const body = fmMatch[1] ?? "";
    for (const line of body.split(/\r?\n/)) {
      const fieldMatch = FRONTMATTER_DATE_FIELD_RE.exec(line.trim());
      if (!fieldMatch) continue;
      const candidate = stripMatchingQuotes(fieldMatch[1] ?? "");
      try {
        return parseStrictIsoDateToMs(candidate);
      } catch {
        // Ignore invalid frontmatter date and fall through to filename check.
      }
    }
  }

  if (docPath) {
    const slash = docPath.lastIndexOf("/");
    const base = slash >= 0 ? docPath.slice(slash + 1) : docPath;
    const nameMatch = FILENAME_DATE_RE.exec(base);
    if (nameMatch?.[1]) {
      try {
        return parseStrictIsoDateToMs(nameMatch[1]);
      } catch {
        return undefined;
      }
    }
  }

  return undefined;
}

export function formatIsoDateUtc(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
