import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { chunkPdfPages, sha256Hex } from "../db/chunker.js";
import { canonicalizeRef } from "../security/canonicalize.js";
import type { CliRunner, ConnectorExtractResult, ConnectorRuntimeOptions } from "./types.js";

const execFileAsync = promisify(execFile);

const defaultCliRunner: CliRunner = async (cmd, args, options) => {
  try {
    const out = await execFileAsync(cmd, [...args], {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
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

function decodePdfLiteralString(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\([()\\])/g, "$1");
}

export function extractPagesFromPdfBuffer(
  rawBytes: Buffer,
): readonly { readonly pageNumber: number; readonly text: string }[] {
  const latin = rawBytes.toString("latin1");
  const pages: { pageNumber: number; text: string }[] = [];

  if (latin.includes("%PDF-")) {
    const streamMatches = [...latin.matchAll(/BT([\s\S]*?)ET/g)];
    if (streamMatches.length > 0) {
      let pageNum = 1;
      for (const sm of streamMatches) {
        const block = sm[1] ?? "";
        const pieces: string[] = [];
        for (const lit of block.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g)) {
          const val = decodePdfLiteralString(lit[1] ?? "").trim();
          if (val !== "") pieces.push(val);
        }
        for (const arr of block.matchAll(/\[([\s\S]*?)\]\s*TJ/g)) {
          const inner = arr[1] ?? "";
          const joined = [...inner.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)]
            .map((m) => decodePdfLiteralString(m[1] ?? ""))
            .join("");
          if (joined.trim() !== "") pieces.push(joined.trim());
        }
        const pageText = pieces.join(" ").trim();
        if (pageText !== "") {
          pages.push({ pageNumber: pageNum, text: pageText });
          pageNum += 1;
        }
      }
      if (pages.length > 0) return pages;
    }
  }

  // Fallback for form-feed delimited text or raw UTF-8 text exports
  const utf8 = rawBytes.toString("utf8").replace(/\r\n?/g, "\n").trim();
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
