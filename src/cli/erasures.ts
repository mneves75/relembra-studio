import { readFileSync } from "node:fs";
import type { ErasureTombstone } from "../types.js";

const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function validRow(row: Partial<ErasureTombstone> | null): row is ErasureTombstone {
  if (
    !row ||
    !text(row.ledgerId) ||
    !text(row.scope) ||
    !Number.isSafeInteger(row.requestedAt) ||
    (row.requestedAt ?? -1) < 0 ||
    !Array.isArray(row.envelopeIds) ||
    !row.envelopeIds.every((id) => text(id) && /^[A-Za-z0-9_-]{4,128}$/.test(id)) ||
    !Array.isArray(row.memoryIds) ||
    !row.memoryIds.every(text)
  )
    return false;
  return row.artifactId === null
    ? row.canonicalKey === null && row.memoryIds.length === 1 && row.envelopeIds.length === 0
    : text(row.artifactId) && text(row.canonicalKey);
}

/** Check the entire archive before opening the restored database. */
export function readErasures(file: string): ErasureTombstone[] {
  const raw = readFileSync(file, "utf8");
  try {
    const archive = JSON.parse(raw);
    const rows = archive?.tombstones;
    if (
      archive?.version === 1 &&
      Array.isArray(rows) &&
      rows.every(validRow) &&
      new Set(rows.map((row) => row.ledgerId)).size === rows.length
    )
      return rows;
  } catch {
    // JSON syntax errors can quote private archive contents.
  }
  throw new Error("Arquivo de apagamentos inválido ou versão incompatível.");
}
