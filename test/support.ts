import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureInput } from "../src/db/capture.js";
import { openStudioDatabase, type StudioDatabase } from "../src/db/database.js";
import { createStudioHub, type StudioHub } from "../src/db/hub.js";
import type { StudioPrincipal } from "../src/types.js";

/** An owner of `scopes`, unless `over` says otherwise. */
export function principal(
  id: string,
  scopes: readonly string[],
  over: Partial<StudioPrincipal> = {},
): StudioPrincipal {
  return {
    id,
    readable: scopes,
    writable: scopes,
    promotable: scopes,
    owned: scopes,
    pinnable: scopes,
    trustCeiling: "owner",
    cleanRoomMode: "standard",
    actorKind: "human",
    provenance: { agent: "test", harness: "bun", model: "none", host: "local" },
    ...over,
  };
}

export const AGENT = {
  owned: [],
  promotable: [],
  pinnable: [],
  trustCeiling: "agent",
  actorKind: "agent",
} as const satisfies Partial<StudioPrincipal>;

export async function withDir<T>(use: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "studio-test-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface TestLibrary {
  readonly dir: string;
  readonly hub: StudioHub;
  readonly studioDb: StudioDatabase;
}

/** Opens the library in `dir`, and closes it when `use` ends. */
export async function openLibrary<T>(
  dir: string,
  use: (library: TestLibrary) => Promise<T> | T,
  now: () => number = Date.now,
): Promise<T> {
  const studioDb = openStudioDatabase({
    dbPath: join(dir, "studio.db"),
    vaultDir: join(dir, "vault"),
  });
  try {
    return await use({ dir, hub: createStudioHub({ studioDb, clock: { now } }), studioDb });
  } finally {
    await studioDb.close();
  }
}

/** A library in a folder of its own. Both are gone when `use` ends. */
export const withLibrary = <T>(
  use: (library: TestLibrary) => Promise<T> | T,
  now?: () => number,
): Promise<T> => withDir((dir) => openLibrary(dir, use, now));

/** Saves `text` under `key` in the first scope `by` can write to, unless `over` says otherwise. */
export function capture(
  hub: StudioHub,
  by: StudioPrincipal,
  key: string,
  text: string,
  over: Partial<CaptureInput> = {},
) {
  return hub.ingestExtractedArtifact(by, {
    opId: randomUUID(),
    scope: by.writable[0] ?? "",
    modality: "web_article",
    canonicalKey: `url:https://example.org/${key}`,
    rawSubmittedRef: `https://example.org/${key}`,
    whySaved: "A synthetic source for this test",
    title: key,
    items: [{ itemKind: "web_article", text }],
    ...over,
  });
}

/** The first passage of a source, as something else cites it. */
export function passageOf(hub: StudioHub, by: StudioPrincipal, artifactId: string) {
  const [span] = hub.zoomArtifactOrSpan(by, { artifactId }).spans;
  if (!span) throw new Error("expected a passage");
  return { artifactId, itemId: span.itemId, spanId: span.spanId };
}

/** Numbers below a bound, the same ones for the same seed. */
export function samples(seed: number) {
  return (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * bound);
  };
}
