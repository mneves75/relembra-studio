import { randomUUID } from "node:crypto";
import { documentTerms, MAX_QUERY_TERMS } from "relembra";
import { sha256Hex } from "../text.js";
import type { BuiltSpan } from "./chunker.js";
import type { Sql } from "./sql.js";

// Words and stems come from relembra, so a search here ranks like a search in its memories. The
// index keeps each term as often as it occurs, in no particular order: enough to count, not to read.

interface TermCount {
  readonly all: number;
  readonly kept: number;
}

const repeat = (terms: ReadonlyMap<string, TermCount>, count: keyof TermCount) =>
  [...terms].flatMap(([term, n]) => Array<string>(n[count]).fill(term)).join(" ");

function indexed(contextHeader: string, text: string) {
  const { exact, stems, lengthKept, lengthAll } = documentTerms(`${contextHeader} ${text}`);
  return {
    words: repeat(exact, "all"),
    stems: repeat(stems, "kept"),
    termCount: Math.max(1, lengthKept || lengthAll),
  };
}

export interface QueryTerm {
  readonly word: string;
  readonly stem: string;
}

/** The terms of a query, in order. Stop words count only when it has nothing else. */
export function queryTerms(query: string): QueryTerm[] {
  const { exact, lengthKept } = documentTerms(query);
  return [...exact]
    .filter(([, count]) => lengthKept === 0 || count.kept > 0)
    .slice(0, MAX_QUERY_TERMS)
    .map(([word]) => ({
      word,
      stem: documentTerms(word).stems.keys().next().value ?? word,
    }));
}

const addTerms = "INSERT INTO span_fts(rowid, words, stems) VALUES (?, ?, ?)";

export function insertSpans(sql: Sql, itemId: string, spans: readonly BuiltSpan[]): void {
  for (const [ordinal, span] of spans.entries()) {
    const { words, stems, termCount } = indexed(span.contextHeader, span.text);
    const seq = sql.insert("span", {
      id: `spn_${randomUUID()}`,
      item_id: itemId,
      ordinal,
      term_count: termCount,
      page_number: span.pageNumber,
      time_start_ms: span.timeStartMs,
      time_end_ms: span.timeEndMs,
      section_path: span.sectionPath,
      file_path: span.filePath,
      symbol_name: span.symbolName,
      context_header: span.contextHeader,
      text: span.text,
    });
    sql.run(addTerms, seq, words, stems);
  }
}

/** Changes when a release of relembra splits or stems words differently. */
const TERMS_VERSION = sha256Hex(
  JSON.stringify(
    [
      documentTerms(
        "Os relatórios d'água da L'Oréal: running searches, C++ v1.2 e wal_checkpoint 東京",
      ),
    ].map(({ exact, stems }) => [[...exact], [...stems]]),
  ),
);

/** Fills the index again when it was written with other term rules, or not at all. */
export function refreshIndex(sql: Sql): void {
  const written = "SELECT value FROM schema_meta WHERE key = 'search_terms'";
  if (sql.get<{ value: string }>(written)?.value === TERMS_VERSION) return;
  sql.transaction(() => {
    sql.run("INSERT INTO span_fts(span_fts) VALUES ('delete-all')");
    type Stored = { seq: number; contextHeader: string; text: string };
    const page = `SELECT seq, context_header AS contextHeader, text FROM span
                  WHERE seq > ? ORDER BY seq LIMIT 500`;
    let last = 0;
    let rows: Stored[];
    do {
      rows = sql.all<Stored>(page, last);
      for (const { seq, contextHeader, text } of rows) {
        const { words, stems, termCount } = indexed(contextHeader, text);
        sql.run("UPDATE span SET term_count = ? WHERE seq = ?", termCount, seq);
        sql.run(addTerms, seq, words, stems);
        last = seq;
      }
    } while (rows.length > 0);
    sql.run(
      `INSERT INTO schema_meta(key, value) VALUES ('search_terms', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      TERMS_VERSION,
    );
  });
}
