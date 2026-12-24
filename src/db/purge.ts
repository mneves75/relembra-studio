import { timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import { ScopeDeniedError } from "relembra";
import { requireOwned, requireOwner } from "../security/policy.js";
import { shredEnvelope, signWithVault, zeroOverwriteAndDelete } from "../security/vault.js";
import type {
  Artifact,
  ErasureTombstone,
  PurgePlan,
  PurgeReceipt,
  StudioPrincipal,
  WalCheckpoint,
} from "../types.js";
import { redactMemory, settlePromotions } from "./facts.js";
import { IN, list, newId } from "./sql.js";
import { resolveArtifact, type Store } from "./store.js";
import { oldLibraryCopies } from "./upgrade.js";

// Erasing a source for good. It reaches two databases, the vault and the write-ahead log, which
// cannot commit together, so `deletion_ledger` says what must go before anything goes, and "done"
// only once nothing is left. Every step can be repeated: executing, resuming after a crash and
// replaying on a restored backup are the same steps. docs/formal/PurgeLifecycle.tla checks them.

const TOKEN_WINDOW_MS = 5 * 60_000;
const PURGED_BODY = "[Conteúdo removido após purga verificável do artefato-fonte]";

/** The claims that cite a passage of an artifact, by its id. */
const CITING_CLAIMS = `SELECT cs.claim_id FROM dossier_claim_source cs
  JOIN span s ON s.id = cs.span_id JOIN item i ON i.id = s.item_id WHERE i.artifact_id = ?`;

/** Purges under way in this process, whichever hub started them. */
const purgesHere = new Set<string>();

type Target = PurgeReceipt["targets"][number];

interface Purge {
  readonly id: string;
  readonly scope: string;
  readonly proof: {
    readonly artifactId: string;
    readonly canonicalKey: string;
    readonly envelopeIds: readonly string[];
    readonly memoryIds: readonly string[];
    readonly auditId?: string | undefined;
  };
}

function succeeds(step: () => unknown): boolean {
  try {
    step();
    return true;
  } catch {
    return false;
  }
}

export function purgeOperations(store: Store) {
  const { sql, clock, studioDb } = store;
  const { dbPath, vaultDir } = studioDb;

  /** What goes with a source, as the owner sees it before confirming. */
  const contentsOf = (artifact: Artifact): Omit<PurgePlan, "confirmToken"> => {
    const counts = sql.get<Pick<PurgePlan, "itemsCount" | "spansCount" | "envelopesCount">>(
      `SELECT count(*) AS itemsCount, count(DISTINCT envelope_id) AS envelopesCount,
              (SELECT count(*) FROM span s JOIN item i ON i.id = s.item_id
               WHERE i.artifact_id = ?1) AS spansCount
       FROM item WHERE artifact_id = ?1`,
      artifact.id,
    );
    const slugs = (query: string) =>
      sql.all<{ slug: string }>(query, artifact.id).map(({ slug }) => slug);
    return {
      artifactId: artifact.id,
      scope: artifact.scope,
      canonicalKey: artifact.canonicalKey,
      ...(counts as NonNullable<typeof counts>),
      affectedDossiers: slugs(
        `SELECT DISTINCT d.slug FROM dossier d JOIN dossier_claim c ON c.dossier_id = d.id
         WHERE c.id IN (${CITING_CLAIMS}) ORDER BY d.slug`,
      ),
      affectedMatrices: slugs(
        `SELECT DISTINCT m.slug FROM comparison_matrix m
         JOIN comparison_cell c ON c.matrix_id = m.id WHERE c.artifact_id = ? ORDER BY m.slug`,
      ),
    };
  };

  /**
   * Shows that the owner saw what will go, as it is now, `ago` windows of five minutes back. Short
   * enough to type. It works once, because afterwards there is nothing left to purge.
   */
  const confirmToken = (principal: StudioPrincipal, artifact: Artifact, ago: number): string => {
    const window = Math.floor(clock.now() / TOKEN_WINDOW_MS) - ago;
    const plan = JSON.stringify(["purge", principal.id, window, contentsOf(artifact)]);
    return signWithVault(vaultDir, plan).slice(0, 16).toUpperCase();
  };

  const isConfirmed = (principal: StudioPrincipal, artifact: Artifact, token: string) =>
    [0, 1].some((ago) => {
      const expected = Buffer.from(confirmToken(principal, artifact, ago));
      const given = Buffer.from(token.trim().toUpperCase());
      return given.length === expected.length && timingSafeEqual(given, expected);
    });

  /** The erasure is already committed, so a checkpoint that throws is one more unclean result. */
  const truncateWal = (): WalCheckpoint => {
    try {
      return studioDb.walCheckpointTruncate();
    } catch {
      return [1, -1, -1];
    }
  };

  const openPurges = (principal: StudioPrincipal): Purge[] =>
    sql
      .all<{ id: string; scope: string; proof: string }>(
        `SELECT id, scope, proof_json AS proof FROM deletion_ledger
         WHERE reason = 'owner_purge' AND status <> 'done' AND scope ${IN} ORDER BY requested_at`,
        list(principal.owned),
      )
      .filter(({ id }) => !purgesHere.has(id))
      .map(({ id, scope, proof }) => ({ id, scope, proof: JSON.parse(proof) as Purge["proof"] }));

  /** Hides the source from every reader, and notes what goes with it while the rows still say so. */
  const hide = (principal: StudioPrincipal, { id, scope, proof }: Purge): Purge =>
    sql.transaction(() => {
      const { artifactId, canonicalKey } = proof;
      const add = (known: readonly string[] = [], query: string) => {
        const found = sql.all<{ id: string }>(query, artifactId);
        return [...new Set([...known, ...found.map((row) => row.id)])];
      };
      const complete = {
        ...proof,
        envelopeIds: add(
          proof.envelopeIds,
          "SELECT envelope_id AS id FROM item WHERE artifact_id = ? AND envelope_id IS NOT NULL",
        ),
        memoryIds: add(
          proof.memoryIds,
          `SELECT f.memory_id AS id FROM fact f JOIN span s ON s.id = f.span_id
           JOIN item i ON i.id = s.item_id WHERE i.artifact_id = ? AND f.memory_id IS NOT NULL`,
        ),
        auditId:
          proof.auditId ??
          store.recordAudit({
            actor: principal.id,
            action: "shred",
            scope,
            resultCount: 1,
            detail: `partially purged ${canonicalKey}`,
          }),
      };
      sql.run(
        "UPDATE artifact SET deleted_at = COALESCE(deleted_at, ?) WHERE id = ?",
        clock.now(),
        artifactId,
      );
      sql.update("deletion_ledger", id, {
        status: "running",
        proof_json: JSON.stringify(complete),
      });
      return { id, scope, proof: complete };
    });

  /** Erases a hidden source, and what was made from it, as far as that is possible now. */
  const erase = async (principal: StudioPrincipal, { proof }: Purge): Promise<Target[]> => {
    const { artifactId, memoryIds, envelopeIds } = proof;
    const targets: Target[] = [];
    for (const id of await settlePromotions(store, principal, artifactId)) {
      targets.push({ kind: "promotion", id, erased: false });
    }
    for (const id of memoryIds) {
      targets.push({ kind: "memory", id, erased: await redactMemory(store, principal, id) });
    }
    sql.transaction(() => {
      const now = clock.now();
      sql.run(
        `UPDATE dossier SET body_markdown = ?, source_purged_at = ?, updated_at = ?
         WHERE id IN (SELECT dossier_id FROM dossier_claim WHERE id IN (${CITING_CLAIMS}))`,
        PURGED_BODY,
        now,
        now,
        artifactId,
      );
      sql.run(`DELETE FROM dossier_claim WHERE id IN (${CITING_CLAIMS})`, artifactId);
      sql.run(
        `UPDATE comparison_matrix SET source_purged_at = ?, updated_at = ?
         WHERE id IN (SELECT matrix_id FROM comparison_cell WHERE artifact_id = ?)`,
        now,
        now,
        artifactId,
      );
      sql.run("DELETE FROM artifact WHERE id = ?", artifactId);
      // relembra counts what was erased, and up to where the log was cleaned of it.
      sql.run("UPDATE wal_scrub SET redacted = redacted + 1 WHERE id = 1");
    });
    targets.push({ kind: "artifact", id: artifactId, erased: true });
    // Only now: an envelope that is gone while its source is still there could never come back.
    for (const id of envelopeIds) {
      targets.push({ kind: "envelope", id, erased: succeeds(() => shredEnvelope(vaultDir, id)) });
    }
    return targets;
  };

  /** Rewrites the file without what was deleted from it. Returns whether the result is sound. */
  const compact = (): boolean => {
    sql.run("INSERT INTO span_fts(span_fts) VALUES ('optimize')");
    studioDb.db.exec("VACUUM");
    const { dbOk, ftsOk } = studioDb.checkIntegrity();
    return dbOk && ftsOk;
  };

  /**
   * Finishes purges together: rewriting the file takes as long for one as for ten. `record` runs in
   * the transaction that says how each one ended.
   */
  const carryOut = async (
    principal: StudioPrincipal,
    purges: readonly Purge[],
    record: (purge: Purge, isDone: boolean) => void = () => {},
  ) => {
    const ids = purges.map(({ id }) => id);
    for (const id of ids) purgesHere.add(id);
    try {
      const erased: { readonly purge: Purge; readonly targets: Target[] }[] = [];
      for (const started of purges) {
        const purge = started.proof.auditId ? started : hide(principal, started);
        erased.push({ purge, targets: await erase(principal, purge) });
      }
      const copies = oldLibraryCopies(dbPath).map(
        (path): Target => ({
          kind: "copy",
          id: basename(path),
          erased: succeeds(() => zeroOverwriteAndDelete(path)),
        }),
      );
      const isSound = compact();

      // Read first: another process may erase more before the claim, and this cleanup misses it.
      const { redacted } = sql.get<{ redacted: number }>(
        "SELECT redacted FROM wal_scrub WHERE id = 1",
      ) as { redacted: number };
      const wal = truncateWal();
      const isClean = isSound && wal.every((count) => count === 0);
      const results = sql.transaction(() => {
        if (isClean) {
          sql.run("UPDATE wal_scrub SET scrubbed = max(scrubbed, ?) WHERE id = 1", redacted);
        }
        return erased.map(({ purge, targets: own }) => {
          const targets = [...own, ...copies];
          const isDone = isClean && targets.every((target) => target.erased);
          sql.update("deletion_ledger", purge.id, {
            status: isDone ? "done" : "partial",
            completed_at: isDone ? clock.now() : undefined,
          });
          if (isDone && purge.proof.auditId) {
            store.updateAudit(purge.proof.auditId, `purged ${purge.proof.canonicalKey}`);
          }
          record(purge, isDone);
          return { ...purge, targets, isDone };
        });
      });
      // Only tidies up: the log now holds the claim itself, never erased content.
      truncateWal();
      return { results, wal };
    } catch (err) {
      const unfinished = `UPDATE deletion_ledger SET status = 'partial' WHERE id ${IN} AND status <> 'done'`;
      succeeds(() => sql.run(unfinished, list(ids)));
      throw err;
    } finally {
      for (const id of ids) purgesHere.delete(id);
    }
  };

  /** Finishes what a crash or a failed step left open, for every scope of the owner. */
  const resumePartialPurges = async (principal: StudioPrincipal) => {
    requireOwner(principal);
    await settlePromotions(store, principal);
    const purges = openPurges(principal);
    const record = ({ id, scope }: Purge, isDone: boolean) =>
      store.recordSecurityEvent({
        actor: principal.id,
        eventType: "purge_resumed",
        scope,
        outcome: isDone ? "ok" : "partial",
        detail: `resumed ledger ${id}`,
      });
    const { results } =
      purges.length > 0 ? await carryOut(principal, purges, record) : { results: [] };
    // An orphan may have no source purge. Count it after any retry made by carryOut.
    const orphans = sql.get<{ n: number }>(
      `SELECT count(*) AS n FROM deletion_ledger WHERE scope ${IN}
       AND reason = 'pending_fact_promotion' AND status <> 'done'
       AND proof_json ->> '$.orphanMemoryId' IS NOT NULL`,
      list(principal.owned),
    );
    return {
      resumed: results.length,
      completed: results.filter(({ isDone }) => isDone).length,
      remainingPartial: openPurges(principal).length + (orphans?.n ?? 0),
      walCheck: truncateWal(),
    };
  };

  /** Adds an erasure this copy of the library has not heard of. Returns whether it was new. */
  const adopt = (tombstone: ErasureTombstone): boolean => {
    const { ledgerId, scope, requestedAt, artifactId, canonicalKey, envelopeIds, memoryIds } =
      tombstone;
    if (sql.get("SELECT 1 FROM deletion_ledger WHERE id = ?", ledgerId)) return false;
    // The backup may hold the same source under another id, if it was saved again in between.
    const here = sql.get<{ id: string }>(
      `SELECT id FROM artifact
       WHERE scope = ? AND (id = ? OR (canonical_key = ? AND first_ingested_at <= ?))
       ORDER BY id = ? DESC LIMIT 1`,
      scope,
      artifactId,
      canonicalKey,
      requestedAt,
      artifactId,
    );
    const isPurge = artifactId !== null;
    sql.insert("deletion_ledger", {
      id: ledgerId,
      scope,
      requested_at: requestedAt,
      reason: isPurge ? "owner_purge" : "pending_fact_promotion",
      status: "partial",
      proof_json: JSON.stringify(
        isPurge
          ? { artifactId: here?.id ?? artifactId, canonicalKey, envelopeIds, memoryIds }
          : { orphanMemoryId: memoryIds[0] },
      ),
    });
    return true;
  };

  return {
    planPurge(principal: StudioPrincipal, artifactId: string): PurgePlan {
      requireOwner(principal);
      const artifact = resolveArtifact(sql, { artifactId }, principal.owned);
      return { ...contentsOf(artifact), confirmToken: confirmToken(principal, artifact, 0) };
    },

    async executePurge(
      principal: StudioPrincipal,
      artifactId: string,
      token: string,
    ): Promise<PurgeReceipt> {
      requireOwner(principal);
      const purge = sql.transaction((): Purge => {
        const artifact = resolveArtifact(sql, { artifactId }, principal.owned);
        if (!isConfirmed(principal, artifact, token)) throw new ScopeDeniedError("own");
        const { scope, canonicalKey } = artifact;
        const id = newId("del");
        const proof = { artifactId: artifact.id, canonicalKey, envelopeIds: [], memoryIds: [] };
        sql.insert("deletion_ledger", {
          id,
          scope,
          requested_at: clock.now(),
          reason: "owner_purge",
          status: "running",
          proof_json: JSON.stringify(proof),
        });
        // Consume the plan before another connection can resolve the same source.
        return hide(principal, { id, scope, proof });
      });
      const { results, wal } = await carryOut(principal, [purge]);
      return {
        ledgerId: purge.id,
        artifactId: purge.proof.artifactId,
        scope: purge.scope,
        stateReached: results[0]?.isDone ? "wal_purged" : "partial",
        walCheckpoint: wal,
        targets: results[0]?.targets ?? [],
      };
    },

    resumePartialPurges,

    /** Everything that was erased, for a backup from before. Holds ids and keys, never content. */
    exportErasureTombstones(principal: StudioPrincipal): ErasureTombstone[] {
      requireOwner(principal);
      // A promotion only counts once its memory was found to be an orphan. Any other may still be
      // approved, and replaying it would destroy a memory the owner wants.
      const rows = sql.all<{ ledgerId: string; scope: string; requestedAt: number; proof: string }>(
        `SELECT id AS ledgerId, scope, requested_at AS requestedAt, proof_json AS proof
         FROM deletion_ledger WHERE scope ${IN}
           AND (reason = 'owner_purge' OR proof_json ->> '$.orphanMemoryId' IS NOT NULL)
         ORDER BY requested_at, rowid`,
        list(principal.owned),
      );
      return rows.map(({ proof: json, ...row }) => {
        const proof = JSON.parse(json) as Partial<Purge["proof"]> & { orphanMemoryId?: string };
        const { orphanMemoryId, memoryIds = [] } = proof;
        return {
          ...row,
          artifactId: orphanMemoryId ? null : (proof.artifactId ?? null),
          canonicalKey: proof.canonicalKey ?? null,
          envelopeIds: proof.envelopeIds ?? [],
          memoryIds: orphanMemoryId ? [orphanMemoryId] : memoryIds,
        };
      });
    },

    /** Erases again, in a restored backup, what was erased after it was made. */
    async replayErasures(principal: StudioPrincipal, tombstones: readonly ErasureTombstone[]) {
      requireOwner(principal);
      for (const { scope } of tombstones) requireOwned(principal, scope);
      const adopted = sql.transaction(() => tombstones.filter(adopt).length);
      const result = await resumePartialPurges(principal);
      store.recordSecurityEvent({
        actor: principal.id,
        eventType: "erasure_replayed",
        outcome: result.remainingPartial === 0 ? "ok" : "partial",
        detail: `tombstones=${tombstones.length} new=${adopted} completed=${result.completed}`,
      });
      return { adopted, ...result };
    },
  };
}
