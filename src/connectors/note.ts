import { sha256Hex } from "../text.js";
import type { ConnectorExtractResult } from "./types.js";

export function buildLocalNotePayload(input: {
  readonly modality: "agent_note" | "local_doc";
  readonly title: string;
  readonly text: string;
  readonly authorOrChannel?: string | undefined;
  readonly canonicalKey?: string | undefined;
}): Extract<ConnectorExtractResult, { readonly kind: "ok" }> {
  const { modality, title } = input;
  const text = input.text.trim();
  if (text === "") throw new RangeError(`${modality} text cannot be empty`);
  const isNote = modality === "agent_note";
  const digest = sha256Hex(`${modality}:${title}:${text}`).slice(0, 24);
  return {
    kind: "ok",
    extractorUsed: isNote ? "inline_note" : "manual_upload",
    data: {
      modality,
      canonicalKey: input.canonicalKey ?? `${modality}:${digest}`,
      canonicalUrl: null,
      title,
      authorOrChannel: input.authorOrChannel,
      declaredCleanRoomTier: "owner_authored",
      items: [{ itemKind: isNote ? "agent_note" : "project_doc", text }],
    },
  };
}
