import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** A library in a folder of its own. Both are gone when `use` ends. */
export function withLibrary<T>(use: (library: TestLibrary) => Promise<T> | T): Promise<T> {
  return withDir(async (dir) => {
    const studioDb = openStudioDatabase({
      dbPath: join(dir, "studio.db"),
      vaultDir: join(dir, "vault"),
    });
    try {
      return await use({ dir, hub: createStudioHub({ studioDb }), studioDb });
    } finally {
      await studioDb.close();
    }
  });
}
