import { formatMmSs, utf8Bytes } from "../text.js";

/** A passage to store. Its place in the list is its order in the source. */
export interface BuiltSpan {
  readonly text: string;
  /** Where the passage comes from, in words. Searched together with the text. */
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
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

const encoder = new TextEncoder();
const span = new Uint8Array(SPAN_BYTES);

/** Cuts at a paragraph, a line or a word when one ends in the second half of what fits. */
function split(text: string): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > SPAN_BYTES || utf8Bytes(rest) > SPAN_BYTES) {
    const fits = rest.slice(0, encoder.encodeInto(rest, span).read);
    const cut =
      ["\n\n", "\n", " "]
        .map((mark) => fits.lastIndexOf(mark))
        .find((at) => at >= Math.floor(fits.length * 0.45)) ?? fits.length;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== "") parts.push(rest);
  return parts;
}

export function chunkStructuredMarkdown(input: {
  readonly title: string;
  readonly text: string;
}): BuiltSpan[] {
  const spans: BuiltSpan[] = [];
  const headings: string[] = [];
  let sectionPath = input.title;
  let body: string[] = [];
  let fence: string | undefined;

  const flush = () => {
    const contextHeader = `${input.title} | ${sectionPath}`;
    for (const text of split(body.join("\n"))) spans.push({ text, contextHeader, sectionPath });
    body = [];
  };

  for (const line of input.text.replace(/\r\n?/g, "\n").split("\n")) {
    const [, mark, rest = ""] = FENCE_RE.exec(line) ?? [];
    if (mark && !fence) fence = mark;
    else if (mark && fence && mark.startsWith(fence) && rest.trim() === "") fence = undefined;

    const [, hashes, heading] = (!fence && HEADING_RE.exec(line)) || [];
    if (hashes && heading) {
      flush();
      headings.length = hashes.length - 1;
      headings[hashes.length - 1] = heading;
      sectionPath = headings.filter(Boolean).join(" > ");
    }
    body.push(line);
  }
  flush();
  return spans;
}

export interface VideoCueInput {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export function chunkVideoTranscript(input: {
  readonly title: string;
  readonly cues: readonly VideoCueInput[];
}): BuiltSpan[] {
  const groups: { start: number; end: number; text: string }[] = [];
  for (const cue of input.cues) {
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
  return groups.flatMap(({ start, end, text }) => {
    const sectionPath = `@${formatMmSs(start)}`;
    const contextHeader = `${input.title} | ${sectionPath}`;
    const place = { contextHeader, sectionPath, timeStartMs: start, timeEndMs: end };
    return split(text).map((piece) => ({ text: piece, ...place }));
  });
}

export interface RepoSymbolInput {
  readonly filePath: string;
  readonly symbolName: string;
  readonly signature: string;
  readonly kind: string;
  readonly lineNumber: number;
}

export function chunkRepoSymbols(input: {
  readonly repoFullName: string;
  readonly commitSha: string;
  readonly symbols: readonly RepoSymbolInput[];
}): BuiltSpan[] {
  const repo = `${input.repoFullName}@${input.commitSha.slice(0, 7)}`;
  return [...Map.groupBy(input.symbols, (symbol) => symbol.filePath)].flatMap(
    ([filePath, symbols]) => {
      const groups: { first: string; text: string }[] = [];
      for (const symbol of symbols) {
        const line = `${symbol.kind} ${symbol.symbolName} (L${symbol.lineNumber}): ${symbol.signature}`;
        const group = groups.at(-1);
        const joined = `${group?.text}\n${line}`;
        if (group && utf8Bytes(joined) <= SPAN_BYTES) group.text = joined;
        else groups.push({ first: symbol.symbolName, text: line });
      }
      return groups.flatMap(({ first, text }) => {
        const sectionPath = `${filePath}#${first}`;
        const place = { contextHeader: `${repo}:${sectionPath}`, sectionPath, filePath };
        return split(text).map((piece) => ({ text: piece, ...place, symbolName: first }));
      });
    },
  );
}

export function chunkPdfPages(input: {
  readonly title: string;
  readonly pages: readonly { readonly pageNumber: number; readonly text: string }[];
}): BuiltSpan[] {
  return input.pages.flatMap(({ pageNumber, text }) => {
    const sectionPath = `#p.${pageNumber}`;
    const place = { contextHeader: `${input.title} | ${sectionPath}`, sectionPath, pageNumber };
    return split(text.replace(/\r\n?/g, "\n")).map((piece) => ({ text: piece, ...place }));
  });
}
