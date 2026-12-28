import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export interface TranscriptTurn {
  readonly index: number;
  readonly speaker: string;
  readonly text: string;
}

export interface TranscriptDocument {
  readonly sessionId: string;
  readonly turns: readonly TranscriptTurn[];
}

export interface TranscriptProposalInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly speaker: string;
  readonly startTurn: number;
  readonly endTurn: number;
  readonly quote: string;
  readonly claim: string;
  readonly scope: string;
}

export interface QuoteVerificationResult {
  readonly valid: boolean;
  readonly reason?:
    | "session_mismatch"
    | "invalid_turn_bounds"
    | "turn_order_invalid"
    | "speaker_mismatch"
    | "empty_quote"
    | "quote_not_verbatim"
    | undefined;
}

export interface StagedTranscriptProposal {
  readonly id: string;
  readonly sessionId: string;
  readonly speaker: string;
  readonly startTurn: number;
  readonly endTurn: number;
  readonly quote: string;
  readonly claim: string;
  readonly scope: string;
  readonly stagedAt: number;
  readonly expiresAt: number;
}

const DEFAULT_STAGING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PROPOSAL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Verifies that a transcript-derived proposal matches session, speaker, strictly ordered turn
 * bounds, and contains an exact verbatim quote across the cited turns.
 */
export function verifyTranscriptProposal(
  transcript: TranscriptDocument,
  proposal: TranscriptProposalInput,
): QuoteVerificationResult {
  if (proposal.sessionId !== transcript.sessionId) {
    return { valid: false, reason: "session_mismatch" };
  }
  if (
    !Number.isInteger(proposal.startTurn) ||
    !Number.isInteger(proposal.endTurn) ||
    proposal.startTurn < 0 ||
    proposal.startTurn > proposal.endTurn
  ) {
    return { valid: false, reason: "invalid_turn_bounds" };
  }
  if (proposal.quote.trim() === "") {
    return { valid: false, reason: "empty_quote" };
  }

  for (let i = 1; i < transcript.turns.length; i++) {
    const prev = transcript.turns[i - 1] as TranscriptTurn;
    const cur = transcript.turns[i] as TranscriptTurn;
    if (!Number.isInteger(prev.index) || !Number.isInteger(cur.index) || cur.index <= prev.index) {
      return { valid: false, reason: "turn_order_invalid" };
    }
  }

  const cited = transcript.turns.filter(
    (t) => t.index >= proposal.startTurn && t.index <= proposal.endTurn,
  );
  if (
    cited.length === 0 ||
    (cited[0] as TranscriptTurn).index !== proposal.startTurn ||
    (cited[cited.length - 1] as TranscriptTurn).index !== proposal.endTurn
  ) {
    return { valid: false, reason: "invalid_turn_bounds" };
  }
  for (const turn of cited) {
    if (turn.speaker !== proposal.speaker) {
      return { valid: false, reason: "speaker_mismatch" };
    }
  }

  const joinedNewline = cited.map((t) => t.text).join("\n");
  const joinedSpace = cited.map((t) => t.text).join(" ");
  if (!joinedNewline.includes(proposal.quote) && !joinedSpace.includes(proposal.quote)) {
    return { valid: false, reason: "quote_not_verbatim" };
  }
  return { valid: true };
}

function ensurePrivateStagingDir(stagingDir: string): void {
  const existing = lstatSync(stagingDir, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new RangeError("staging directory must be a real directory");
    }
  } else {
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  }
  chmodSync(stagingDir, 0o700);
}

function shredFile(filePath: string): boolean {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return false;
  const fd = openSync(filePath, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const size = st.size;
    const zeroChunk = Buffer.alloc(Math.min(64 * 1024, Math.max(1, size)));
    let remaining = size;
    let offset = 0;
    while (remaining > 0) {
      const toWrite = Math.min(zeroChunk.length, remaining);
      writeSync(fd, zeroChunk, 0, toWrite, offset);
      offset += toWrite;
      remaining -= toWrite;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  unlinkSync(filePath);
  return true;
}

/**
 * Stages a verified proposal into an isolated 0700/0600 directory strictly outside Layer 1/3.
 * Never indexes the proposal until an owner explicitly promotes it.
 */
export function stageVerifiedProposal(
  stagingDir: string,
  transcript: TranscriptDocument,
  proposal: TranscriptProposalInput,
  options: { readonly nowMs?: number | undefined; readonly ttlMs?: number | undefined } = {},
): StagedTranscriptProposal {
  const verdict = verifyTranscriptProposal(transcript, proposal);
  if (!verdict.valid) {
    throw new RangeError(`proposal verification failed: ${verdict.reason}`);
  }
  const id = proposal.id ?? `prop_${randomUUID()}`;
  if (!PROPOSAL_ID_RE.test(id)) {
    throw new RangeError("proposal id contains invalid characters");
  }
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_STAGING_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("ttlMs must be a positive integer");
  }
  const record: StagedTranscriptProposal = {
    id,
    sessionId: proposal.sessionId,
    speaker: proposal.speaker,
    startTurn: proposal.startTurn,
    endTurn: proposal.endTurn,
    quote: proposal.quote,
    claim: proposal.claim,
    scope: proposal.scope,
    stagedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
  ensurePrivateStagingDir(stagingDir);
  const filePath = join(stagingDir, `${id}.json`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(filePath, flags, 0o600);
  try {
    writeSync(fd, JSON.stringify(record, null, 2), undefined, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  return record;
}

export function listStagedProposals(stagingDir: string): StagedTranscriptProposal[] {
  const existing = lstatSync(stagingDir, { throwIfNoEntry: false });
  if (!existing || existing.isSymbolicLink() || !existing.isDirectory()) return [];
  const out: StagedTranscriptProposal[] = [];
  for (const name of readdirSync(stagingDir).sort()) {
    if (!name.endsWith(".json")) continue;
    const full = join(stagingDir, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as StagedTranscriptProposal;
      if (parsed && typeof parsed.id === "string" && typeof parsed.expiresAt === "number") {
        out.push(parsed);
      }
    } catch {
      // Ignore malformed staging records.
    }
  }
  return out;
}

export function rejectStagedProposal(stagingDir: string, proposalId: string): boolean {
  if (!PROPOSAL_ID_RE.test(proposalId)) {
    throw new RangeError("proposal id contains invalid characters");
  }
  return shredFile(join(stagingDir, `${proposalId}.json`));
}

export function purgeExpiredStagedProposals(stagingDir: string, nowMs = Date.now()): number {
  const existing = lstatSync(stagingDir, { throwIfNoEntry: false });
  if (!existing || existing.isSymbolicLink() || !existing.isDirectory()) return 0;
  let purged = 0;
  for (const name of readdirSync(stagingDir)) {
    if (!name.endsWith(".json")) continue;
    const full = join(stagingDir, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8")) as { expiresAt?: unknown };
      if (typeof parsed.expiresAt === "number" && parsed.expiresAt <= nowMs) {
        if (shredFile(full)) purged += 1;
      }
    } catch {
      // Ignore malformed staging records.
    }
  }
  return purged;
}
