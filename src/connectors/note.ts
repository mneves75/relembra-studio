import { createHash } from "node:crypto";
import { chunkStructuredMarkdown, sha256Hex } from "../db/chunker.js";
import type { ConnectorExtractResult } from "./types.js";

export function buildLocalNotePayload(input: {
  readonly modality: "agent_note" | "local_doc";
  readonly title: string;
  readonly text: string;
  readonly authorOrChannel?: string | undefined;
  readonly canonicalKey?: string | undefined;
  readonly licenseSpdx?: string | undefined;
  readonly publishedAt?: number | undefined;
}): ConnectorExtractResult {
  const cleanText = input.text.trim();
  if (cleanText === "") {
    throw new RangeError(`${input.modality} text cannot be empty`);
  }
  const digest = createHash("sha256")
    .update(`${input.modality}:${input.title}:${cleanText}`)
    .digest("hex")
    .slice(0, 24);
  const canonicalKey = input.canonicalKey ?? `${input.modality}:${digest}`;
  const spans = chunkStructuredMarkdown({ title: input.title, text: cleanText });
  const finalSpans =
    spans.length > 0
      ? spans
      : [
          {
            ordinal: 0,
            startOffset: 0,
            endOffset: cleanText.length,
            text: cleanText,
            contextHeader: input.title,
            textHash: sha256Hex(cleanText),
            sectionPath: input.title,
            timeStartMs: null,
            timeEndMs: null,
            pageNumber: null,
            filePath: null,
            symbolName: null,
            keyframeAttachmentId: null,
          },
        ];

  return {
    kind: "ok",
    extractorUsed: input.modality === "agent_note" ? "inline_note" : "manual_upload",
    ssrfPolicyOk: false,
    data: {
      modality: input.modality,
      canonicalKey,
      canonicalUrl: null,
      title: input.title,
      ...(input.authorOrChannel ? { authorOrChannel: input.authorOrChannel } : {}),
      snapshotContent: Buffer.from(cleanText, "utf8"),
      snapshotFormat: "markdown",
      ...(input.publishedAt !== undefined ? { publishedAt: input.publishedAt } : {}),
      ...(input.licenseSpdx ? { licenseSpdx: input.licenseSpdx } : {}),
      declaredCleanRoomTier: "owner_authored",
      items: [
        {
          itemKind:
            canonicalKey.startsWith("doc:") || input.modality === "local_doc"
              ? "project_doc"
              : "agent_note",
          text: cleanText,
          contextHeader: input.title,
          spans: finalSpans,
          parserVersion: input.modality === "agent_note" ? "inline_note" : "manual_upload",
        },
      ],
    },
  };
}
