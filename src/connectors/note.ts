import { createHash } from "node:crypto";
import { chunkStructuredMarkdown } from "../db/chunker.js";
import type { ConnectorExtractResult } from "./types.js";

export function buildLocalNotePayload(input: {
  readonly modality: "agent_note" | "local_doc";
  readonly title: string;
  readonly text: string;
  readonly authorOrChannel?: string | undefined;
  readonly canonicalKey?: string | undefined;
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
      declaredCleanRoomTier: "owner_authored",
      items: [
        {
          itemKind:
            canonicalKey.startsWith("doc:") || input.modality === "local_doc"
              ? "project_doc"
              : "agent_note",
          text: cleanText,
          contextHeader: input.title,
          spans: chunkStructuredMarkdown({ title: input.title, text: cleanText }),
          parserVersion: input.modality === "agent_note" ? "inline_note" : "manual_upload",
        },
      ],
    },
  };
}
