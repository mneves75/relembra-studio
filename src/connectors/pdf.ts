import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { chunkPdfPages, sha256Hex } from "../db/chunker.js";
import { canonicalizeRef } from "../security/canonicalize.js";
import { buildMinimalSubprocessEnv } from "../security/policy.js";
import type { CliRunner, ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

const execFileAsync = promisify(execFile);

const defaultCliRunner: CliRunner = async (cmd, args, options) => {
  try {
    const out = await execFileAsync(cmd, [...args], {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
      env: buildMinimalSubprocessEnv(options?.env),
    });
    return { code: 0, stdout: out.stdout, stderr: out.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
};

const MAX_PDF_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_PDF_BT_BLOCKS = 10_000;

function isPdfDelimiterOrSpace(code: number): boolean {
  return (
    code <= 32 ||
    code === 40 || // (
    code === 41 || // )
    code === 60 || // <
    code === 62 || // >
    code === 91 || // [
    code === 93 || // ]
    code === 123 || // {
    code === 125 || // }
    code === 47 || // /
    code === 37 // %
  );
}

function isTokenBoundary(src: string, idx: number, len: number): boolean {
  const beforeOk = idx === 0 || isPdfDelimiterOrSpace(src.charCodeAt(idx - 1));
  const afterIdx = idx + len;
  const afterOk = afterIdx >= src.length || isPdfDelimiterOrSpace(src.charCodeAt(afterIdx));
  return beforeOk && afterOk;
}

function readPdfLiteralAt(
  src: string,
  openIdx: number,
  limit: number,
): { readonly closed: boolean; readonly value: string; readonly nextIdx: number } {
  let i = openIdx + 1;
  let depth = 1;
  let out = "";
  while (i < limit && depth > 0) {
    const ch = src.charCodeAt(i);
    if (ch === 92) {
      // Backslash escape
      i += 1;
      if (i >= limit) break;
      const esc = src[i] as string;
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "(" || esc === ")" || esc === "\\") out += esc;
      else out += esc;
      i += 1;
      continue;
    }
    if (ch === 40) {
      depth += 1;
      out += "(";
      i += 1;
      continue;
    }
    if (ch === 41) {
      depth -= 1;
      if (depth > 0) out += ")";
      i += 1;
      continue;
    }
    out += src[i] as string;
    i += 1;
  }
  if (depth !== 0) {
    return { closed: false, value: "", nextIdx: limit };
  }
  return { closed: true, value: out, nextIdx: i };
}

function skipPdfWhitespace(src: string, idx: number, limit: number): number {
  let i = idx;
  while (i < limit) {
    const code = src.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 0) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function extractTextFromBtBlock(src: string, start: number, end: number): string {
  const pieces: string[] = [];
  let i = start;
  while (i < end) {
    const ch = src.charCodeAt(i);
    if (ch === 40) {
      const lit = readPdfLiteralAt(src, i, end);
      i = lit.nextIdx;
      if (!lit.closed) break;
      const opIdx = skipPdfWhitespace(src, i, end);
      if (
        opIdx + 1 < end &&
        src[opIdx] === "T" &&
        src[opIdx + 1] === "j" &&
        (opIdx + 2 >= end || isPdfDelimiterOrSpace(src.charCodeAt(opIdx + 2)))
      ) {
        const trimmed = lit.value.trim();
        if (trimmed !== "") pieces.push(trimmed);
        i = opIdx + 2;
      } else if (opIdx < end && (src[opIdx] === "'" || src[opIdx] === '"')) {
        const trimmed = lit.value.trim();
        if (trimmed !== "") pieces.push(trimmed);
        i = opIdx + 1;
      }
      continue;
    }
    if (ch === 91) {
      // [ ... ] TJ array scanned linearly in O(n)
      const arrParts: string[] = [];
      let j = i + 1;
      let closedArr = false;
      while (j < end) {
        const c = src.charCodeAt(j);
        if (c === 40) {
          const lit = readPdfLiteralAt(src, j, end);
          j = lit.nextIdx;
          if (!lit.closed) break;
          arrParts.push(lit.value);
          continue;
        }
        if (c === 93) {
          closedArr = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closedArr) {
        break;
      }
      const opIdx = skipPdfWhitespace(src, j, end);
      if (
        opIdx + 1 < end &&
        src[opIdx] === "T" &&
        src[opIdx + 1] === "J" &&
        (opIdx + 2 >= end || isPdfDelimiterOrSpace(src.charCodeAt(opIdx + 2)))
      ) {
        const joined = arrParts.join("").trim();
        if (joined !== "") pieces.push(joined);
        i = opIdx + 2;
      } else {
        i = j;
      }
      continue;
    }
    i += 1;
  }
  return pieces.join(" ").trim();
}

export function isValidPdfHeader(rawBytes: Buffer): boolean {
  if (rawBytes.length < 8) return false;
  const head = rawBytes.subarray(0, Math.min(rawBytes.length, 1024)).toString("latin1");
  return /%PDF-[12]\.\d/.test(head);
}

export function extractPagesFromPdfBuffer(
  rawBytes: Buffer,
): readonly { readonly pageNumber: number; readonly text: string }[] {
  const bounded =
    rawBytes.length > MAX_PDF_SCAN_BYTES ? rawBytes.subarray(0, MAX_PDF_SCAN_BYTES) : rawBytes;
  const latin = bounded.toString("latin1");
  const pages: { pageNumber: number; text: string }[] = [];

  if (latin.includes("%PDF-")) {
    let pos = 0;
    let pageNum = 1;
    let blocks = 0;
    while (pos < latin.length && blocks < MAX_PDF_BT_BLOCKS) {
      const btIdx = latin.indexOf("BT", pos);
      if (btIdx === -1) break;
      if (!isTokenBoundary(latin, btIdx, 2)) {
        pos = btIdx + 2;
        continue;
      }
      let etSearchPos = btIdx + 2;
      let etIdx = -1;
      while (etSearchPos < latin.length) {
        const candidate = latin.indexOf("ET", etSearchPos);
        if (candidate === -1) break;
        if (isTokenBoundary(latin, candidate, 2)) {
          etIdx = candidate;
          break;
        }
        etSearchPos = candidate + 2;
      }
      if (etIdx === -1) break;
      blocks += 1;
      const pageText = extractTextFromBtBlock(latin, btIdx + 2, etIdx);
      if (pageText !== "") {
        pages.push({ pageNumber: pageNum, text: pageText });
        pageNum += 1;
      }
      pos = etIdx + 2;
    }
    return pages;
  }

  // Fallback for form-feed delimited text or raw UTF-8 text exports
  const utf8 = bounded.toString("utf8").replace(/\r\n?/g, "\n").trim();
  const ffPages = utf8
    .split("\f")
    .map((p) => p.trim())
    .filter(Boolean);
  return ffPages.map((text, idx) => ({ pageNumber: idx + 1, text }));
}

export async function extractPdfArtifact(input: {
  readonly filePath?: string | undefined;
  readonly rawBytes?: Buffer | undefined;
  readonly titleOverride?: string | undefined;
  readonly sourceUrl?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  const bytes =
    input.rawBytes ??
    input.runtime?.pdfBytes ??
    (input.filePath ? readFileSync(input.filePath) : undefined);

  if (!bytes || bytes.length === 0) {
    throw new Error("pdf connector requires filePath or non-empty rawBytes");
  }
  if (!isValidPdfHeader(bytes)) {
    throw new RangeError("invalid PDF payload: missing %PDF- header");
  }

  let extractorUsed = "docling";
  let pages: readonly { readonly pageNumber: number; readonly text: string }[] = [];

  if (input.filePath && input.runtime?.cliRunner !== undefined) {
    const cli = input.runtime.cliRunner;
    const res = await cli("pdftotext", ["-enc", "UTF-8", "--", input.filePath, "-"], {
      timeoutMs: 45_000,
    });
    if (res.code === 0 && res.stdout.trim() !== "") {
      const split = res.stdout
        .split("\f")
        .map((t) => t.trim())
        .filter(Boolean);
      pages = split.map((text, idx) => ({ pageNumber: idx + 1, text }));
      extractorUsed = "docling";
    }
  } else if (input.filePath && input.runtime?.pdfBytes === undefined && !input.rawBytes) {
    // Only probe pdftotext on real non-fixture paths when helpful and raw fallback is empty.
    const rawPages = extractPagesFromPdfBuffer(bytes);
    if (rawPages.length > 0) {
      pages = rawPages;
    } else {
      const res = await defaultCliRunner(
        "pdftotext",
        ["-enc", "UTF-8", "--", input.filePath, "-"],
        {
          timeoutMs: 45_000,
        },
      );
      if (res.code === 0 && res.stdout.trim() !== "") {
        pages = res.stdout
          .split("\f")
          .map((t) => t.trim())
          .filter(Boolean)
          .map((text, idx) => ({ pageNumber: idx + 1, text }));
      }
    }
  }

  if (pages.length === 0) {
    pages = extractPagesFromPdfBuffer(bytes);
  }
  if (pages.length === 0) {
    throw new Error("pdf connector could not extract readable text pages locally");
  }

  const fileSha = sha256Hex(bytes);
  const canon = input.sourceUrl ? canonicalizeRef(input.sourceUrl) : null;
  const canonicalKey = canon?.canonicalKey ?? `pdf:sha256:${fileSha.slice(0, 24)}`;
  const title =
    input.titleOverride ??
    (input.filePath ? basename(input.filePath) : `PDF ${fileSha.slice(0, 8)}`);

  const fullText = pages.map((p) => `[#p.${p.pageNumber}] ${p.text}`).join("\n\n");
  const spans = chunkPdfPages({ title, pages });

  return {
    kind: "ok",
    extractorUsed,
    ssrfPolicyOk: true,
    data: {
      modality: "pdf_paper",
      canonicalKey,
      canonicalUrl: canon?.canonicalUrl ?? null,
      title,
      snapshotContent: bytes,
      snapshotFormat: "pdf",
      ...(canon?.doiOrArxiv ? { doiOrArxiv: canon.doiOrArxiv } : {}),
      ...(input.sourceUrl
        ? input.runtime?.declaredCleanRoomTier
          ? { declaredCleanRoomTier: input.runtime.declaredCleanRoomTier }
          : {}
        : { declaredCleanRoomTier: "owner_authored" as const }),
      ...(input.runtime?.expectedLicenseSpdx
        ? { licenseSpdx: input.runtime.expectedLicenseSpdx }
        : {}),
      items: [
        {
          itemKind: "pdf_paper",
          text: fullText,
          contextHeader: title,
          spans,
          parserVersion: extractorUsed,
        },
      ],
      metadata: { pageCount: pages.length, sha256: fileSha },
    },
  };
}
