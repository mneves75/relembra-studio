import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ENVELOPES_DIR = "envelopes";
const KEYS_DIR = "keys";
const MASTER_KEY_FILE = "master.key";

export interface SealedEnvelopeMeta {
  readonly envelopeId: string;
  readonly keyId: string;
  readonly vaultPath: string;
  readonly ciphertextSha256: string;
  readonly plaintextBytes: number;
}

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

export function getOrCreateMasterKey(vaultDir: string): {
  readonly keyId: string;
  readonly key: Buffer;
} {
  ensurePrivateDir(vaultDir);
  ensurePrivateDir(join(vaultDir, ENVELOPES_DIR));
  ensurePrivateDir(join(vaultDir, KEYS_DIR));

  const masterPath = join(vaultDir, MASTER_KEY_FILE);
  let key: Buffer;
  if (existsSync(masterPath)) {
    const raw = readFileSync(masterPath, "utf8").trim();
    key = Buffer.from(raw, "hex");
    if (key.length !== 32) {
      throw new Error(`corrupted master key length in ${masterPath}`);
    }
  } else {
    key = randomBytes(32);
    writeFileSync(masterPath, `${key.toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  }
  const keyId = `mk_${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
  return { keyId, key };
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
): SealedEnvelopeMeta {
  const safeId = safeEnvelopeSegment(envelopeId);
  const { keyId, key: masterKey } = getOrCreateMasterKey(vaultDir);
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

    const envRelPath = join(ENVELOPES_DIR, `${safeId}.env`);
    const envFullPath = join(vaultDir, envRelPath);
    const dekFullPath = join(vaultDir, KEYS_DIR, `${safeId}.dek`);

    writeFileSync(dekFullPath, dekBlob, { mode: 0o600 });
    writeFileSync(envFullPath, payloadBlob, { mode: 0o600 });

    const ciphertextSha256 = createHash("sha256").update(payloadBlob).digest("hex");
    return {
      envelopeId: safeId,
      keyId,
      vaultPath: envRelPath,
      ciphertextSha256,
      plaintextBytes: plainBuf.length,
    };
  } finally {
    dek.fill(0);
    masterKey.fill(0);
  }
}

export function openEnvelope(vaultDir: string, envelopeId: string): Buffer {
  const safeId = safeEnvelopeSegment(envelopeId);
  const { key: masterKey } = getOrCreateMasterKey(vaultDir);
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

function zeroOverwriteAndDelete(filePath: string): boolean {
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

export async function createEncryptedSparsebundle(options: {
  readonly bundlePath: string;
  readonly volumeName: string;
  readonly sizeSpec?: string | undefined;
  readonly password: string;
}): Promise<void> {
  if (process.platform !== "darwin") {
    throw new Error("encrypted APFS .sparsebundle is only supported on macOS");
  }
  const child = await execFileAsync(
    "hdiutil",
    [
      "create",
      "-size",
      options.sizeSpec ?? "2g",
      "-fs",
      "APFS",
      "-encryption",
      "AES-256",
      "-type",
      "SPARSEBUNDLE",
      "-volname",
      options.volumeName,
      "-stdinpass",
      options.bundlePath,
    ],
    { encoding: "utf8" },
  ).catch((err) => {
    throw err;
  });
  void child;
}

/**
 * Attaches an encrypted APFS .sparsebundle at macOS's default /Volumes/<VolumeName> path
 * (macOS 26 Tahoe refuses external -mountpoint subdirectories with EACCES).
 */
export async function attachEncryptedSparsebundle(
  bundlePath: string,
  volumeName: string,
  password: string,
): Promise<string> {
  if (process.platform !== "darwin") {
    throw new Error("encrypted APFS .sparsebundle is only supported on macOS");
  }
  await new Promise<void>((resolve, reject) => {
    const proc = execFile("hdiutil", ["attach", "-stdinpass", "-nobrowse", bundlePath], (err) =>
      err ? reject(err) : resolve(),
    );
    proc.stdin?.end(`${password}\n`);
  });
  return `/Volumes/${volumeName}`;
}

export async function detachSparsebundle(mountPath: string): Promise<void> {
  if (process.platform !== "darwin") return;
  await execFileAsync("hdiutil", ["detach", mountPath]);
}
