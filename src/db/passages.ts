import { formatMmSs, utf8Bytes } from "../text.js";

/** Part of a source that belongs together, with its place in it. */
export interface Passage {
  readonly text: string;
  /** Where it comes from, in words. Searched together with the text. */
  readonly contextHeader: string;
  readonly sectionPath?: string;
  readonly timeStartMs?: number;
  readonly timeEndMs?: number;
  readonly pageNumber?: number;
  readonly filePath?: string;
  readonly symbolName?: string;
}

const SPAN_BYTES = 1_200;
const MAX_CUE_GROUP_MS = 45_000;
const HEADING_RE = /^(#{1,6})\s+(\S.*)$/;
/** As in "## Notes ##". The one in "C#" belongs to the word. */
const CLOSING_MARKS_RE = /(?<!\S)#+$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

const encoder = new TextEncoder();
const room = new Uint8Array(SPAN_BYTES);

/**
 * The pieces a passage is stored in. Cuts at a paragraph, a line or a word when one ends in the
 * second half of what fits. Remove secrets first: a cut through one would hide it from the scan.
 */
export function cut(text: string): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > SPAN_BYTES || utf8Bytes(rest) > SPAN_BYTES) {
    const fits = rest.slice(0, encoder.encodeInto(rest, room).read);
    const end =
      ["\n\n", "\n", " "]
        .map((mark) => fits.lastIndexOf(mark))
        .find((at) => at >= Math.floor(fits.length * 0.45)) ?? fits.length;
    pieces.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (rest !== "") pieces.push(rest);
  return pieces;
}

/** One passage per heading. A `#` inside a code block is not a heading. */
export function markdownPassages(title: string, text: string): Passage[] {
  const passages: Passage[] = [];
  const headings: string[] = [];
  let sectionPath = title;
  let body: string[] = [];
  let fence: string | undefined;

  const flush = () => {
    passages.push({
      text: body.join("\n"),
      contextHeader: `${title} | ${sectionPath}`,
      sectionPath,
    });
    body = [];
  };

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const [, mark, rest = ""] = FENCE_RE.exec(line) ?? [];
    if (mark && !fence) fence = mark;
    else if (mark && fence && mark.startsWith(fence) && rest.trim() === "") fence = undefined;

    const [, hashes, words = ""] = (!fence && HEADING_RE.exec(line)) || [];
    const heading = words.trimEnd().replace(CLOSING_MARKS_RE, "").trimEnd();
    if (hashes && heading) {
      flush();
      headings.length = hashes.length - 1;
      headings[hashes.length - 1] = heading;
      sectionPath = headings.filter(Boolean).join(" > ");
    }
    body.push(line);
  }
  flush();
  return passages;
}

export interface VideoCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

/** Captions joined into passages of up to 45 seconds, each found again by its start. */
export function transcriptPassages(title: string, cues: readonly VideoCue[]): Passage[] {
  const groups: { start: number; end: number; text: string }[] = [];
  for (const cue of cues) {
    const text = cue.text.replace(/\s+/g, " ").trim();
    if (text === "") continue;
    const end = Math.max(cue.startMs, cue.endMs);
    const group = groups.at(-1);
    const joined = `${group?.text} ${text}`;
    if (group && utf8Bytes(joined) <= SPAN_BYTES && cue.startMs - group.start <= MAX_CUE_GROUP_MS) {
      group.text = joined;
      group.end = Math.max(group.end, end);
    } else {
      groups.push({ start: cue.startMs, end, text });
    }
  }
  return groups.map(({ start, end, text }) => {
    const sectionPath = `@${formatMmSs(start)}`;
    const contextHeader = `${title} | ${sectionPath}`;
    return { text, contextHeader, sectionPath, timeStartMs: start, timeEndMs: end };
  });
}

export interface RepoSymbol {
  readonly filePath: string;
  readonly symbolName: string;
  readonly signature: string;
  readonly kind: string;
  readonly lineNumber: number;
}

/** The symbols of each file, as many to a passage as fit. */
export function symbolPassages(repoAtCommit: string, symbols: readonly RepoSymbol[]): Passage[] {
  return [...Map.groupBy(symbols, (symbol) => symbol.filePath)].flatMap(([filePath, inFile]) => {
    const groups: { symbolName: string; text: string }[] = [];
    for (const symbol of inFile) {
      const line = `${symbol.kind} ${symbol.symbolName} (L${symbol.lineNumber}): ${symbol.signature}`;
      const group = groups.at(-1);
      const joined = `${group?.text}\n${line}`;
      if (group && utf8Bytes(joined) <= SPAN_BYTES) group.text = joined;
      else groups.push({ symbolName: symbol.symbolName, text: line });
    }
    return groups.map((group) => {
      const sectionPath = `${filePath}#${group.symbolName}`;
      return { ...group, contextHeader: `${repoAtCommit}:${sectionPath}`, sectionPath, filePath };
    });
  });
}

export function pagePassages(
  title: string,
  pages: readonly { readonly pageNumber: number; readonly text: string }[],
): Passage[] {
  return pages.map(({ pageNumber, text }) => {
    const sectionPath = `#p.${pageNumber}`;
    return { text, contextHeader: `${title} | ${sectionPath}`, sectionPath, pageNumber };
  });
}
