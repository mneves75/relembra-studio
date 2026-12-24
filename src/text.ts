import { createHash } from "node:crypto";

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** `mm:ss`, or `hh:mm:ss` from one hour on. */
export function formatMmSs(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const parts = [Math.floor(total / 60) % 60, total % 60];
  if (total >= 3600) parts.unshift(Math.floor(total / 3600));
  return parts.map((n) => String(n).padStart(2, "0")).join(":");
}

const XML_ENTITY: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};
const NEEDS_ESCAPE = /[&<>"'\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

/**
 * Text from a source, made safe to place inside the evidence tags a model reads: it cannot close
 * the tag, and characters nobody sees become visible.
 */
export function escapeXmlEvidence(value: string): string {
  return value.replace(
    NEEDS_ESCAPE,
    (ch) => XML_ENTITY[ch] ?? `\\u{${(ch.codePointAt(0) as number).toString(16).padStart(4, "0")}}`,
  );
}
