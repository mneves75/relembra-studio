import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pagePassages } from "../db/passages.js";
import { type CanonicalArtifactRef, canonicalizeRef } from "../security/canonicalize.js";
import { buildMinimalSubprocessEnv } from "../security/policy.js";
import { sha256Hex } from "../text.js";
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

/** Its text with a form feed after each page, or `undefined` when `pdftotext` could not read it. */
async function readPdfText(bytes: Buffer, runtime: ConnectorRuntimeOptions | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "rst-pdf-"));
  try {
    const file = join(dir, "source.pdf");
    writeFileSync(file, bytes, { mode: 0o600 });
    const cli = runtime?.cliRunner ?? defaultCliRunner;
    const res = await cli("pdftotext", ["-enc", "UTF-8", "--", file, "-"]);
    return res.code === 0 ? res.stdout : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Blank pages are left out but still count, so a citation keeps the page of the document. */
function splitTextPages(text: string) {
  return text
    .replace(/\r\n?/g, "\n")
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
  let bytes = input.rawBytes ?? (input.filePath ? readFileSync(input.filePath) : undefined);
  let missing = "This PDF has no text that can be read on this machine";
  if (!bytes && input.text === undefined) {
    if (!canon) throw new Error("a PDF needs a file, its bytes, an address or its text");
    const page = await fetchPage(pdfDownloadUrl(canon), input.runtime, {
      Accept: "application/pdf",
    });
    if (page.status >= 400) throw new Error(`HTTP ${page.status} downloading the PDF`);
    if (isValidPdfHeader(page.body)) bytes = page.body;
    else missing = "The address did not answer with a PDF";
  } else if (bytes && !isValidPdfHeader(bytes)) {
    throw new RangeError("invalid PDF payload: missing %PDF- header");
  }

  // Read here also when the caller has read it: a file is kept only once it is known what it shows.
  const ownText = bytes && (await readPdfText(bytes, input.runtime));
  const text = input.text ?? ownText ?? "";
  const pages = splitTextPages(text);
  if (pages.length === 0) {
    return {
      kind: "input_required",
      reason: "text_required",
      detail: `${missing}. Read the document and save it again as pdf_paper with its text, one form feed between pages.`,
    };
  }

  const digest = sha256Hex(bytes ?? text);
  const title =
    input.titleOverride ??
    (input.filePath ? basename(input.filePath) : canon?.canonicalKey) ??
    `PDF ${digest.slice(0, 8)}`;
  return {
    kind: "ok",
    extractorUsed: input.text === undefined ? "pdftotext" : "manual_upload",
    data: {
      modality: "pdf_paper",
      canonicalKey: canon?.canonicalKey ?? `pdf:sha256:${digest.slice(0, 24)}`,
      canonicalUrl: canon?.canonicalUrl ?? null,
      title,
      fileSha256: bytes ? digest : null,
      original:
        bytes && ownText !== undefined
          ? { content: bytes, shows: () => `${ownText}\n${text}` }
          : undefined,
      doiOrArxiv: canon?.doiOrArxiv,
      declaredCleanRoomTier: canon ? undefined : "owner_authored",
      items: [
        {
          itemKind: "pdf_paper",
          text: pages.map((page) => `[#p.${page.pageNumber}] ${page.text}`).join("\n\n"),
          passages: pagePassages(title, pages),
        },
      ],
    },
  };
}
