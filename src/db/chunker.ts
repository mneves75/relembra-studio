import { createHash } from "node:crypto";
import { sliceUtf8 } from "relembra";
import { utf8Bytes } from "./database.js";

export interface BuiltSpan {
  readonly ordinal: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly contextHeader: string;
  readonly textHash: string;
  readonly sectionPath: string | null;
  readonly timeStartMs: number | null;
  readonly timeEndMs: number | null;
  readonly pageNumber: number | null;
  readonly filePath: string | null;
  readonly symbolName: string | null;
  readonly keyframeAttachmentId: string | null;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function splitLongBlock(text: string, maxBytes: number): string[] {
  const parts: string[] = [];
  let remaining = text.trim();
  while (remaining !== "") {
    if (utf8Bytes(remaining) <= maxBytes) {
      parts.push(remaining);
      break;
    }
    const candidate = sliceUtf8(remaining, { offsetBytes: 0, maxBytes });
    if (candidate.text === "") {
      throw new RangeError(`maxBytes (${maxBytes}) cannot hold next UTF-8 scalar`);
    }
    let slice = candidate.text;
    const minPrefer = Math.floor(slice.length * 0.45);
    const para = slice.lastIndexOf("\n\n");
    if (para >= minPrefer) slice = slice.slice(0, para).trimEnd();
    else {
      const line = slice.lastIndexOf("\n");
      if (line >= minPrefer) slice = slice.slice(0, line).trimEnd();
      else {
        const space = slice.lastIndexOf(" ");
        if (space >= minPrefer) slice = slice.slice(0, space).trimEnd();
      }
    }
    const trimmed = slice.trim();
    if (trimmed === "") {
      parts.push(candidate.text);
      remaining = remaining.slice(candidate.text.length).trimStart();
    } else {
      parts.push(trimmed);
      remaining = remaining.slice(Math.max(1, slice.length)).trimStart();
    }
  }
  return parts;
}

export function chunkStructuredMarkdown(input: {
  readonly text: string;
  readonly title: string;
  readonly maxChunkBytes?: number | undefined;
}): BuiltSpan[] {
  const maxBytes = input.maxChunkBytes ?? 1_200;
  const normalized = input.text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const stack: string[] = [];
  let headingPath = input.title;
  let buf: string[] = [];
  const sections: { readonly sectionPath: string; readonly body: string }[] = [];

  const flush = () => {
    const body = buf.join("\n").trim();
    if (body !== "") {
      sections.push({ sectionPath: headingPath, body });
    }
    buf = [];
  };

  for (const line of lines) {
    const m = HEADING_RE.exec(line);
    if (m) {
      flush();
      const level = (m[1] as string).length;
      const heading = (m[2] as string).trim();
      stack.length = level - 1;
      stack[level - 1] = heading;
      headingPath = stack.filter(Boolean).join(" > ") || input.title;
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  flush();

  const spans: BuiltSpan[] = [];
  let ordinal = 0;
  let offset = 0;
  for (const sec of sections) {
    for (const piece of splitLongBlock(sec.body, maxBytes)) {
      const endOffset = offset + piece.length;
      spans.push({
        ordinal,
        startOffset: offset,
        endOffset,
        text: piece,
        contextHeader: `${input.title} | ${sec.sectionPath}`,
        textHash: sha256Hex(piece),
        sectionPath: sec.sectionPath,
        timeStartMs: null,
        timeEndMs: null,
        pageNumber: null,
        filePath: null,
        symbolName: null,
        keyframeAttachmentId: null,
      });
      ordinal += 1;
      offset = endOffset + 1;
    }
  }
  return spans;
}

export function formatMmSs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export interface VideoCueInput {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface VideoKeyframeInput {
  readonly slideIndex: number;
  readonly timestampMs: number;
  readonly ocrText: string;
  readonly attachmentId?: string | undefined;
}

export function chunkVideoTranscript(input: {
  readonly title: string;
  readonly cues: readonly VideoCueInput[];
  readonly maxChunkBytes?: number | undefined;
}): BuiltSpan[] {
  const maxBytes = input.maxChunkBytes ?? 1_200;
  const spans: BuiltSpan[] = [];
  let ordinal = 0;
  let offset = 0;

  let groupStart = -1;
  let groupEnd = -1;
  let groupTexts: string[] = [];

  const flush = () => {
    const joined = groupTexts.join(" ").trim();
    if (joined === "") return;
    for (const piece of splitLongBlock(joined, maxBytes)) {
      const endOffset = offset + piece.length;
      const anchor = `@${formatMmSs(Math.max(0, groupStart))}`;
      spans.push({
        ordinal,
        startOffset: offset,
        endOffset,
        text: piece,
        contextHeader: `${input.title} | ${anchor}`,
        textHash: sha256Hex(piece),
        sectionPath: anchor,
        timeStartMs: Math.max(0, groupStart),
        timeEndMs: Math.max(groupStart, groupEnd),
        pageNumber: null,
        filePath: null,
        symbolName: null,
        keyframeAttachmentId: null,
      });
      ordinal += 1;
      offset = endOffset + 1;
    }
    groupStart = -1;
    groupEnd = -1;
    groupTexts = [];
  };

  for (const cue of input.cues) {
    const clean = cue.text.replace(/\s+/g, " ").trim();
    if (clean === "") continue;
    if (groupStart === -1) groupStart = cue.startMs;
    const candidate = [...groupTexts, clean].join(" ");
    if (
      groupTexts.length > 0 &&
      (utf8Bytes(candidate) > maxBytes || cue.startMs - groupStart > 45_000)
    ) {
      flush();
      groupStart = cue.startMs;
    }
    groupTexts.push(clean);
    groupEnd = Math.max(groupEnd, cue.endMs, cue.startMs);
  }
  flush();
  return spans;
}

export function chunkVideoKeyframes(input: {
  readonly title: string;
  readonly keyframes: readonly VideoKeyframeInput[];
}): BuiltSpan[] {
  const spans: BuiltSpan[] = [];
  let offset = 0;
  let ordinal = 0;
  for (const kf of input.keyframes) {
    const clean = kf.ocrText.trim();
    if (clean === "") continue;
    const endOffset = offset + clean.length;
    const sectionPath = `@${formatMmSs(kf.timestampMs)}:slide=${kf.slideIndex}`;
    spans.push({
      ordinal,
      startOffset: offset,
      endOffset,
      text: clean,
      contextHeader: `${input.title} | ${sectionPath}`,
      textHash: sha256Hex(clean),
      sectionPath,
      timeStartMs: kf.timestampMs,
      timeEndMs: kf.timestampMs,
      pageNumber: null,
      filePath: null,
      symbolName: null,
      keyframeAttachmentId: kf.attachmentId ?? null,
    });
    ordinal += 1;
    offset = endOffset + 1;
  }
  return spans;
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
  readonly maxChunkBytes?: number | undefined;
}): BuiltSpan[] {
  const maxBytes = input.maxChunkBytes ?? 1_200;
  const shaShort = input.commitSha.slice(0, 7);
  const byFile = new Map<string, RepoSymbolInput[]>();
  for (const sym of input.symbols) {
    const list = byFile.get(sym.filePath) ?? [];
    list.push(sym);
    byFile.set(sym.filePath, list);
  }

  const spans: BuiltSpan[] = [];
  let ordinal = 0;
  let offset = 0;

  for (const [filePath, list] of byFile.entries()) {
    let chunkLines: string[] = [];
    let firstSym = list[0]?.symbolName ?? filePath;
    const flush = (symName: string) => {
      const joined = chunkLines.join("\n").trim();
      if (joined === "") return;
      for (const piece of splitLongBlock(joined, maxBytes)) {
        const endOffset = offset + piece.length;
        spans.push({
          ordinal,
          startOffset: offset,
          endOffset,
          text: piece,
          contextHeader: `${input.repoFullName}@${shaShort}:${filePath}#${symName}`,
          textHash: sha256Hex(piece),
          sectionPath: `${filePath}#${symName}`,
          timeStartMs: null,
          timeEndMs: null,
          pageNumber: null,
          filePath,
          symbolName: symName,
          keyframeAttachmentId: null,
        });
        ordinal += 1;
        offset = endOffset + 1;
      }
      chunkLines = [];
    };

    for (const sym of list) {
      const line = `${sym.kind} ${sym.symbolName} (L${sym.lineNumber}): ${sym.signature}`;
      if (chunkLines.length > 0 && utf8Bytes([...chunkLines, line].join("\n")) > maxBytes) {
        flush(firstSym);
        firstSym = sym.symbolName;
      }
      chunkLines.push(line);
    }
    flush(firstSym);
  }
  return spans;
}

export function chunkPdfPages(input: {
  readonly title: string;
  readonly pages: readonly { readonly pageNumber: number; readonly text: string }[];
  readonly maxChunkBytes?: number | undefined;
}): BuiltSpan[] {
  const maxBytes = input.maxChunkBytes ?? 1_200;
  const spans: BuiltSpan[] = [];
  let ordinal = 0;
  let offset = 0;

  for (const page of input.pages) {
    const clean = page.text.replace(/\r\n?/g, "\n").trim();
    if (clean === "") continue;
    for (const piece of splitLongBlock(clean, maxBytes)) {
      const endOffset = offset + piece.length;
      const sectionPath = `#p.${page.pageNumber}`;
      spans.push({
        ordinal,
        startOffset: offset,
        endOffset,
        text: piece,
        contextHeader: `${input.title} | ${sectionPath}`,
        textHash: sha256Hex(piece),
        sectionPath,
        timeStartMs: null,
        timeEndMs: null,
        pageNumber: page.pageNumber,
        filePath: null,
        symbolName: null,
        keyframeAttachmentId: null,
      });
      ordinal += 1;
      offset = endOffset + 1;
    }
  }
  return spans;
}
