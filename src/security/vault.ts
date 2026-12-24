import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const ENVELOPES_DIR = "envelopes";
const KEYS_DIR = "keys";
const MASTER_KEY_FILE = "master.key";

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const mode = statSync(dir).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(`directory ${dir} has non-private permissions (${mode.toString(8)})`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

function getOrCreateMasterKey(vaultDir: string): Buffer {
  ensurePrivateDir(vaultDir);
  ensurePrivateDir(join(vaultDir, ENVELOPES_DIR));
  ensurePrivateDir(join(vaultDir, KEYS_DIR));

  const masterPath = join(vaultDir, MASTER_KEY_FILE);
  if (!existsSync(masterPath)) {
    const key = randomBytes(32);
    writeFileSync(masterPath, `${key.toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    return key;
  }
  const key = Buffer.from(readFileSync(masterPath, "utf8").trim(), "hex");
  if (key.length !== 32) throw new Error(`corrupted master key length in ${masterPath}`);
  return key;
}

/** What only this vault can compute for a message: it proves that this library issued a token. */
export function signWithVault(vaultDir: string, message: string): string {
  const key = getOrCreateMasterKey(vaultDir);
  try {
    return createHmac("sha256", key).update(message).digest("hex");
  } finally {
    key.fill(0);
  }
}

function safeEnvelopeSegment(envelopeId: string): string {
  if (!/^[A-Za-z0-9_-]{4,128}$/.test(envelopeId)) {
    throw new Error(`invalid envelopeId: ${envelopeId}`);
  }
  return envelopeId;
}

export function sealEnvelope(
  vaultDir: string,
  envelopeId: string,
  plaintext: Buffer | string,
): void {
  const safeId = safeEnvelopeSegment(envelopeId);
  const masterKey = getOrCreateMasterKey(vaultDir);
  const plainBuf = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const dek = randomBytes(32);
  const dataIv = randomBytes(12);
  const wrapIv = randomBytes(12);

  try {
    const cipher = createCipheriv("aes-256-gcm", dek, dataIv);
    const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const dataTag = cipher.getAuthTag();
    const payloadBlob = Buffer.concat([dataIv, dataTag, enc]);

    const wrapCipher = createCipheriv("aes-256-gcm", masterKey, wrapIv);
    const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
    const wrapTag = wrapCipher.getAuthTag();
    const dekBlob = Buffer.concat([wrapIv, wrapTag, wrappedDek]);

    writeFileSync(join(vaultDir, KEYS_DIR, `${safeId}.dek`), dekBlob, { mode: 0o600 });
    writeFileSync(join(vaultDir, ENVELOPES_DIR, `${safeId}.env`), payloadBlob, { mode: 0o600 });
  } finally {
    dek.fill(0);
    masterKey.fill(0);
  }
}

export function openEnvelope(vaultDir: string, envelopeId: string): Buffer {
  const safeId = safeEnvelopeSegment(envelopeId);
  const masterKey = getOrCreateMasterKey(vaultDir);
  const dekFullPath = join(vaultDir, KEYS_DIR, `${safeId}.dek`);
  const envFullPath = join(vaultDir, ENVELOPES_DIR, `${safeId}.env`);
  if (!existsSync(dekFullPath) || !existsSync(envFullPath)) {
    throw new Error(`envelope ${safeId} not found or shredded`);
  }

  const dekBlob = readFileSync(dekFullPath);
  const payloadBlob = readFileSync(envFullPath);
  if (dekBlob.length < 28 || payloadBlob.length < 28) {
    throw new Error(`corrupted envelope ${safeId}`);
  }

  const wrapIv = dekBlob.subarray(0, 12);
  const wrapTag = dekBlob.subarray(12, 28);
  const wrappedDek = dekBlob.subarray(28);
  let dek: Buffer | undefined;

  try {
    const unwrapDecipher = createDecipheriv("aes-256-gcm", masterKey, wrapIv);
    unwrapDecipher.setAuthTag(wrapTag);
    dek = Buffer.concat([unwrapDecipher.update(wrappedDek), unwrapDecipher.final()]);

    const dataIv = payloadBlob.subarray(0, 12);
    const dataTag = payloadBlob.subarray(12, 28);
    const ciphertext = payloadBlob.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", dek, dataIv);
    decipher.setAuthTag(dataTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    dek?.fill(0);
    masterKey.fill(0);
  }
}

/** Overwrites a file with zeros before it goes. Returns `false` when there was none. */
export function zeroOverwriteAndDelete(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const size = statSync(filePath).size;
  if (size > 0) {
    const fd = openSync(filePath, "r+");
    try {
      const zeros = Buffer.alloc(Math.min(size, 65_536), 0);
      let written = 0;
      while (written < size) {
        const chunk = Math.min(zeros.length, size - written);
        writeSync(fd, zeros, 0, chunk, written);
        written += chunk;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  unlinkSync(filePath);
  return true;
}

/**
 * Cryptographic erase (NIST SP 800-88r2): overwrites both the wrapped DEK and ciphertext envelope
 * with zeros, fsyncs, and unlinks both files.
 */
export function shredEnvelope(
  vaultDir: string,
  envelopeId: string,
): { readonly keyShredded: boolean; readonly dataShredded: boolean } {
  const safeId = safeEnvelopeSegment(envelopeId);
  const keyShredded = zeroOverwriteAndDelete(join(vaultDir, KEYS_DIR, `${safeId}.dek`));
  const dataShredded = zeroOverwriteAndDelete(join(vaultDir, ENVELOPES_DIR, `${safeId}.env`));
  return { keyShredded, dataShredded };
}
