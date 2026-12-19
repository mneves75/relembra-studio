export const MAX_DIFF_LINES = 4_000;
const MAX_LCS_CELLS = 1_600_000;

export interface LineDiffLine {
  readonly kind: "context" | "add" | "remove";
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface LineDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly LineDiffLine[];
}

export interface LineDiffResult {
  readonly truncated: boolean;
  readonly equal: boolean;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly unchangedLines: number;
  readonly hunks: readonly LineDiffHunk[];
  readonly unified: string;
}

interface RawOp {
  readonly kind: "context" | "add" | "remove";
  readonly text: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\r\n?/g, "\n").split("\n");
}

function countBagDiff(
  a: readonly string[],
  b: readonly string[],
): { readonly addedLines: number; readonly removedLines: number; readonly unchangedLines: number } {
  const counts = new Map<string, number>();
  for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
  let unchangedLines = 0;
  let addedLines = 0;
  for (const line of b) {
    const left = counts.get(line) ?? 0;
    if (left > 0) {
      counts.set(line, left - 1);
      unchangedLines += 1;
    } else {
      addedLines += 1;
    }
  }
  const removedLines = a.length - unchangedLines;
  return { addedLines, removedLines, unchangedLines };
}

function buildFallbackOps(
  a: readonly string[],
  b: readonly string[],
  prefixLen: number,
  suffixLen: number,
): RawOp[] {
  const ops: RawOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({ kind: "context", text: a[i] as string, oldLine: i + 1, newLine: i + 1 });
  }
  const aEnd = a.length - suffixLen;
  const bEnd = b.length - suffixLen;
  for (let i = prefixLen; i < aEnd; i++) {
    ops.push({ kind: "remove", text: a[i] as string, oldLine: i + 1, newLine: null });
  }
  for (let j = prefixLen; j < bEnd; j++) {
    ops.push({ kind: "add", text: b[j] as string, oldLine: null, newLine: j + 1 });
  }
  for (let k = 0; k < suffixLen; k++) {
    ops.push({
      kind: "context",
      text: a[aEnd + k] as string,
      oldLine: aEnd + k + 1,
      newLine: bEnd + k + 1,
    });
  }
  return ops;
}

function buildLcsOps(
  a: readonly string[],
  b: readonly string[],
  prefixLen: number,
  suffixLen: number,
): RawOp[] | null {
  const aMidStart = prefixLen;
  const bMidStart = prefixLen;
  const m = a.length - prefixLen - suffixLen;
  const n = b.length - prefixLen - suffixLen;
  if ((m + 1) * (n + 1) > MAX_LCS_CELLS) return null;

  const stride = n + 1;
  const dp = new Uint32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const aLine = a[aMidStart + i] as string;
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (aLine === b[bMidStart + j]) {
        dp[row + j] = (dp[nextRow + j + 1] as number) + 1;
      } else {
        const down = dp[nextRow + j] as number;
        const right = dp[row + j + 1] as number;
        dp[row + j] = Math.max(down, right);
      }
    }
  }

  const ops: RawOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({ kind: "context", text: a[i] as string, oldLine: i + 1, newLine: i + 1 });
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[aMidStart + i] === b[bMidStart + j]) {
      ops.push({
        kind: "context",
        text: a[aMidStart + i] as string,
        oldLine: aMidStart + i + 1,
        newLine: bMidStart + j + 1,
      });
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] as number) >= (dp[i * stride + j + 1] as number)) {
      ops.push({
        kind: "remove",
        text: a[aMidStart + i] as string,
        oldLine: aMidStart + i + 1,
        newLine: null,
      });
      i += 1;
    } else {
      ops.push({
        kind: "add",
        text: b[bMidStart + j] as string,
        oldLine: null,
        newLine: bMidStart + j + 1,
      });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({
      kind: "remove",
      text: a[aMidStart + i] as string,
      oldLine: aMidStart + i + 1,
      newLine: null,
    });
    i += 1;
  }
  while (j < n) {
    ops.push({
      kind: "add",
      text: b[bMidStart + j] as string,
      oldLine: null,
      newLine: bMidStart + j + 1,
    });
    j += 1;
  }
  const aEnd = a.length - suffixLen;
  const bEnd = b.length - suffixLen;
  for (let k = 0; k < suffixLen; k++) {
    ops.push({
      kind: "context",
      text: a[aEnd + k] as string,
      oldLine: aEnd + k + 1,
      newLine: bEnd + k + 1,
    });
  }
  return ops;
}

function groupHunks(ops: readonly RawOp[], contextLines: number): LineDiffHunk[] {
  const changedIndexes: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if ((ops[i] as RawOp).kind !== "context") changedIndexes.push(i);
  }
  if (changedIndexes.length === 0) return [];

  const ranges: [number, number][] = [];
  for (const idx of changedIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  return ranges.map(([start, end]) => {
    const lines = ops.slice(start, end + 1);
    const oldLines = lines.filter((l) => l.kind !== "add").length;
    const newLines = lines.filter((l) => l.kind !== "remove").length;
    const firstOld = lines.find((l) => l.oldLine !== null)?.oldLine ?? 0;
    const firstNew = lines.find((l) => l.newLine !== null)?.newLine ?? 0;
    return {
      oldStart: oldLines === 0 ? Math.max(0, firstOld) : firstOld,
      oldLines,
      newStart: newLines === 0 ? Math.max(0, firstNew) : firstNew,
      newLines,
      lines,
    };
  });
}

function formatUnified(hunks: readonly LineDiffHunk[], fromLabel: string, toLabel: string): string {
  if (hunks.length === 0) return "";
  const out = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const h of hunks) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const line of h.lines) {
      const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
      out.push(`${prefix}${line.text}`);
    }
  }
  return out.join("\n");
}

/**
 * Pure, zero-dependency unified line diff bounded to `MAX_DIFF_LINES` per input
 * to prevent quadratic blowups or excessive memory allocation (CWE-400).
 */
export function computeLineDiff(
  fromText: string,
  toText: string,
  options?: {
    readonly fromLabel?: string | undefined;
    readonly toLabel?: string | undefined;
    readonly contextLines?: number | undefined;
  },
): LineDiffResult {
  const fromLabel = options?.fromLabel ?? "a";
  const toLabel = options?.toLabel ?? "b";
  const contextLines = Math.max(0, Math.min(10, Math.trunc(options?.contextLines ?? 3)));
  const a = splitLines(fromText);
  const b = splitLines(toText);

  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    const counts = countBagDiff(a, b);
    const equal = fromText.replace(/\r\n?/g, "\n") === toText.replace(/\r\n?/g, "\n");
    return {
      truncated: true,
      equal,
      addedLines: equal ? 0 : counts.addedLines,
      removedLines: equal ? 0 : counts.removedLines,
      unchangedLines: equal ? a.length : counts.unchangedLines,
      hunks: [],
      unified: equal
        ? ""
        : `--- ${fromLabel}\n+++ ${toLabel}\n@@ diff truncated: input exceeds ${MAX_DIFF_LINES} lines (added ~${counts.addedLines}, removed ~${counts.removedLines}) @@`,
    };
  }

  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) prefixLen += 1;

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  if (prefixLen === a.length && prefixLen === b.length) {
    return {
      truncated: false,
      equal: true,
      addedLines: 0,
      removedLines: 0,
      unchangedLines: a.length,
      hunks: [],
      unified: "",
    };
  }

  const lcsOps = buildLcsOps(a, b, prefixLen, suffixLen);
  const ops = lcsOps ?? buildFallbackOps(a, b, prefixLen, suffixLen);
  let addedLines = 0;
  let removedLines = 0;
  let unchangedLines = 0;
  for (const op of ops) {
    if (op.kind === "add") addedLines += 1;
    else if (op.kind === "remove") removedLines += 1;
    else unchangedLines += 1;
  }
  const hunks = groupHunks(ops, contextLines);
  return {
    truncated: lcsOps === null,
    equal: addedLines === 0 && removedLines === 0,
    addedLines,
    removedLines,
    unchangedLines,
    hunks,
    unified: formatUnified(hunks, fromLabel, toLabel),
  };
}
