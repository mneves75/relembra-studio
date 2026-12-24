import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chunkPdfPages, sha256Hex } from "../db/chunker.js";
import { type CanonicalArtifactRef, canonicalizeRef } from "../security/canonicalize.js";
import { buildMinimalSubprocessEnv } from "../security/policy.js";
import { createCliRunner } from "./subprocess.js";
import type { ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";
import { fetchPage } from "./web.js";

/** Largest PDF read from disk or downloaded. */
export const MAX_PDF_BYTES = 16 * 1024 * 1024;

const defaultCliRunner = createCliRunner({
  timeoutMs: 60_000,
  maxBuffer: 16 * 1024 * 1024,
  env: buildMinimalSubprocessEnv,
});

export function isValidPdfHeader(bytes: Buffer): boolean {
  return bytes.subarray(0, 1024).includes("%PDF-");
}

/** The address that answers with the PDF itself. arXiv keeps it beside the abstract page. */
export function pdfDownloadUrl(ref: CanonicalArtifactRef): string {
  return ref.canonicalKey.startsWith("arxiv:")
    ? `https://arxiv.org/pdf/${ref.doiOrArxiv}`
    : ref.canonicalUrl;
}

async function readPdfText(bytes: Buffer, runtime: ConnectorRuntimeOptions | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "rst-pdf-"));
  try {
    const file = join(dir, "source.pdf");
    writeFileSync(file, bytes, { mode: 0o600 });
    const cli = runtime?.cliRunner ?? defaultCliRunner;
    const res = await cli("pdftotext", ["-enc", "UTF-8", "--", file, "-"]);
    return res.code === 0 ? res.stdout : "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Blank pages are left out but still count, so a citation keeps the page of the document. */
function splitTextPages(text: string) {
  return text
    .split("\f")
    .map((page, index) => ({ pageNumber: index + 1, text: page.trim() }))
    .filter((page) => page.text !== "");
}

/**
 * Saves a PDF with its text, read by `pdftotext` or handed over by a caller that has already read
 * the document (scans, or a machine without `pdftotext`).
 */
export async function extractPdfArtifact(input: {
  readonly filePath?: string | undefined;
  readonly rawBytes?: Buffer | undefined;
  /** The document's text, with a form feed between pages. */
  readonly text?: string | undefined;
  readonly titleOverride?: string | undefined;
  readonly sourceUrl?: string | undefined;
  readonly runtime?: ConnectorRuntimeOptions | undefined;
}): Promise<ConnectorExtractResult> {
  const canon = input.sourceUrl ? canonicalizeRef(input.sourceUrl) : undefined;
  const address = canon && pdfDownloadUrl(canon);
  let bytes = input.rawBytes ?? (input.filePath ? readFileSync(input.filePath) : undefined);
  let missing = "This PDF has no text that can be read on this machine";
  if (!bytes && input.text === undefined) {
    if (!address) throw new Error("a PDF needs a file, its bytes, an address or its text");
    const page = await fetchPage(address, input.runtime, { Accept: "application/pdf" });
    if (page.status >= 400) throw new Error(`HTTP ${page.status} downloading the PDF`);
    if (isValidPdfHeader(page.body)) bytes = page.body;
    else missing = "The address did not answer with a PDF";
  } else if (bytes && !isValidPdfHeader(bytes)) {
    throw new RangeError("invalid PDF payload: missing %PDF- header");
  }

  const text = input.text ?? (bytes ? await readPdfText(bytes, input.runtime) : "");
  const pages = splitTextPages(text.replace(/\r\n?/g, "\n"));
  const sha256 = sha256Hex(bytes ?? text);
  const canonicalKey = canon?.canonicalKey ?? `pdf:sha256:${sha256.slice(0, 24)}`;
  if (pages.length === 0) {
    return {
      kind: "input_required",
      reason: "text_required",
      detail: `${missing}. Read the document and save it again as pdf_paper with its text, one form feed between pages.`,
      canonicalKey,
      canonicalUrl: canon?.canonicalUrl,
      ssrfPolicyOk: true,
    };
  }

  const title =
    input.titleOverride ??
    (input.filePath ? basename(input.filePath) : canon?.canonicalKey) ??
    `PDF ${sha256.slice(0, 8)}`;
  const extractorUsed = input.text === undefined ? "docling" : "manual_upload";
  return {
    kind: "ok",
    extractorUsed,
    ssrfPolicyOk: true,
    data: {
      modality: "pdf_paper",
      canonicalKey,
      canonicalUrl: canon?.canonicalUrl ?? null,
      title,
      ...(bytes ? { snapshotContent: bytes, snapshotFormat: "pdf" as const } : {}),
      ...(canon?.doiOrArxiv ? { doiOrArxiv: canon.doiOrArxiv } : {}),
      ...(canon ? {} : { declaredCleanRoomTier: "owner_authored" as const }),
      items: [
        {
          itemKind: "pdf_paper",
          text: pages.map((page) => `[#p.${page.pageNumber}] ${page.text}`).join("\n\n"),
          contextHeader: title,
          spans: chunkPdfPages({ title, pages }),
          parserVersion: extractorUsed,
        },
      ],
      metadata: { pageCount: pages.length, sha256 },
    },
  };
}
