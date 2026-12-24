import { MemoryNotFoundError, OpConflictError } from "relembra";
import { readableScopes, requireOwner, requireWritable } from "../security/policy.js";
import { utf8Bytes } from "../text.js";
import type { StudioPrincipal } from "../types.js";
import { IN, list, newId, type Value } from "./sql.js";
import type { Store } from "./store.js";

// An agent proposes a fact, and only the owner turns one into a relembra memory. The two stores
// cannot commit together, so a promotion is reserved in `deletion_ledger` before the memory is
// written and closed with the review. docs/formal/FactReview.tla checks every interleaving.

export interface ProposedFact {
  readonly id: string;
  readonly scope: string;
  readonly subjectName: string;
  readonly objectText: string;
  readonly status: "proposed" | "accepted" | "rejected";
  readonly sourceItemId: string;
  readonly sourceSpanId: string;
  readonly rationale: string | null;
  readonly createdAt: number;
}

/** What a reservation knows, from before the memory exists. */
interface PromotionProof {
  readonly factId: string;
  readonly itemId: string;
  readonly artifactId: string;
  readonly opId: string;
  readonly principalId: string;
  readonly orphanMemoryId?: string | undefined;
}

class FactReviewConflict extends OpConflictError {
  constructor(isPromoting: boolean) {
    super();
    this.message = isPromoting
      ? "This fact is being promoted. Wait for completion. After a crash, stop other writers before using POST /api/purge/resume as owner. This also resumes unfinished purges."
      : "This fact has already been decided.";
  }
}

/** Promotions under way in this process, whichever hub started them. */
const promotionsHere = new Set<string>();

/** Whether the memory is gone afterwards. */
export async function redactMemory(
  { sql, relembra }: Store,
  principal: StudioPrincipal,
  memoryId: string,
): Promise<boolean> {
  const memory = sql.get<{ status: string }>("SELECT status FROM memories WHERE id = ?", memoryId);
  if (!memory || memory.status === "redacted") return true;
  try {
    await relembra.redact(principal, { memoryId });
    return true;
  } catch {
    return false;
  }
}

/** Nothing is left to do for this promotion. */
const close = ({ sql, clock }: Store, id: string, proof: PromotionProof) =>
  sql.update("deletion_ledger", id, {
    status: "done",
    completed_at: clock.now(),
    proof_json: JSON.stringify(proof),
  });

/** The memory a promotion wrote, also when nobody was told that it did. */
const memoryOf = ({ sql }: Store, proof: PromotionProof): string | undefined =>
  proof.orphanMemoryId ??
  sql.get<{ id: string }>(
    "SELECT memory_id AS id FROM ops WHERE principal_id = ? AND op_id = ?",
    proof.principalId,
    proof.opId,
  )?.id;

/**
 * Ends the promotions that were cut short: a memory without its fact is redacted. Returns the ones
 * that are still open. For a purge (`artifactId`) those include any that may still write a memory.
 */
export async function settlePromotions(
  store: Store,
  principal: StudioPrincipal,
  artifactId?: string,
): Promise<string[]> {
  const { sql } = store;
  const rows = sql.all<{ id: string; status: string; proof: string }>(
    `SELECT id, status, proof_json AS proof FROM deletion_ledger
     WHERE reason = 'pending_fact_promotion' AND status <> 'done' AND scope ${IN}
       AND (? IS NULL OR proof_json ->> '$.artifactId' = ?)`,
    list(principal.owned),
    artifactId,
    artifactId,
  );
  const open: string[] = [];
  for (const { id, status, proof: json } of rows) {
    const proof = JSON.parse(json) as PromotionProof;
    const memoryId = memoryOf(store, proof);
    const isUnderWay =
      status === "running" && (promotionsHere.has(id) || (artifactId !== undefined && !memoryId));
    // An accepted fact keeps its memory, also when an old release left the reservation open.
    const isKept = sql.get("SELECT 1 FROM fact WHERE memory_id = ?", memoryId) !== undefined;
    const orphan = isKept ? undefined : memoryId;
    if (isUnderWay || (orphan && !(await redactMemory(store, principal, orphan)))) {
      open.push(id);
    } else {
      close(store, id, { ...proof, ...(orphan && { orphanMemoryId: orphan }) });
    }
  }
  return open;
}

export function factOperations(store: Store) {
  const { sql, clock, relembra } = store;

  const readFacts = (where: string, ...values: readonly Value[]): ProposedFact[] =>
    sql.all<ProposedFact>(
      `SELECT f.id, a.scope, f.subject AS subjectName, f.text AS objectText, f.status,
              s.item_id AS sourceItemId, s.id AS sourceSpanId, f.rationale,
              f.created_at AS createdAt
       FROM fact f JOIN span s ON s.id = f.span_id JOIN item i ON i.id = s.item_id
       JOIN artifact a ON a.id = i.artifact_id
       WHERE a.deleted_at IS NULL AND ${where}
       ORDER BY f.created_at DESC, f.rowid DESC LIMIT 100`,
      ...values,
    );

  /** A fact the owner may decide about. One in another scope answers like a missing one. */
  const reviewable = (principal: StudioPrincipal, factId: string): ProposedFact => {
    requireOwner(principal);
    const [fact] = readFacts(`f.id = ? AND a.scope ${IN}`, factId, list(principal.owned));
    if (!fact) throw new MemoryNotFoundError();
    return fact;
  };

  /** Call inside the transaction that decides. A reservation keeps everyone else from deciding. */
  const requireOpenReview = (principal: StudioPrincipal, factId: string): ProposedFact => {
    const fact = reviewable(principal, factId);
    const isPromoting = sql.get(
      `SELECT 1 FROM deletion_ledger
       WHERE reason = 'pending_fact_promotion' AND status <> 'done' AND scope = ?
         AND status = 'running' AND proof_json ->> '$.factId' = ?`,
      fact.scope,
      factId,
    );
    if (isPromoting || fact.status !== "proposed")
      throw new FactReviewConflict(Boolean(isPromoting));
    return fact;
  };

  return {
    /** The newest proposals, decided or not. */
    listProposedFacts(principal: StudioPrincipal, scopes?: readonly string[]): ProposedFact[] {
      return readFacts(`a.scope ${IN}`, list(readableScopes(principal, scopes)));
    },

    proposeFactCandidate(
      principal: StudioPrincipal,
      input: {
        readonly scope: string;
        readonly itemId: string;
        readonly spanId: string;
        readonly proposedText: string;
        readonly subjectName?: string | undefined;
        /** Why the owner should accept it. */
        readonly rationale?: string | undefined;
      },
    ): ProposedFact {
      requireWritable(principal, input.scope);
      const text = input.proposedText.replace(/\s+/g, " ").trim();
      if (text === "" || utf8Bytes(text) > 280) {
        throw new RangeError("proposedText must be 1..280 UTF-8 bytes on a single line");
      }
      return sql.transaction(() => {
        const source = sql.get(
          `SELECT 1 FROM span s JOIN item i ON i.id = s.item_id JOIN artifact a ON a.id = i.artifact_id
           WHERE s.id = ? AND i.id = ? AND a.scope = ? AND a.deleted_at IS NULL`,
          input.spanId,
          input.itemId,
          input.scope,
        );
        if (!source) throw new MemoryNotFoundError();
        const id = newId("fct");
        sql.insert("fact", {
          id,
          span_id: input.spanId,
          subject: input.subjectName?.trim() || "knowledge-fact",
          text,
          rationale: input.rationale?.trim() || undefined,
          created_at: clock.now(),
        });
        return readFacts("f.id = ?", id)[0] as ProposedFact;
      });
    },

    /** Writes an approved fact to relembra as the owner's own memory. */
    async approveFactToRelembra(
      principal: StudioPrincipal,
      input: { readonly factId: string; readonly editedText?: string | undefined },
    ): Promise<{ readonly memoryId: string; readonly scope: string }> {
      const { factId, editedText } = input;
      // A new operation each time: one that was recovered can never write again.
      const opId = newId("prom");
      const { fact, proof } = sql.transaction(() => {
        const open = requireOpenReview(principal, factId);
        const itemId = open.sourceItemId;
        const { artifactId } = sql.get<{ artifactId: string }>(
          "SELECT artifact_id AS artifactId FROM item WHERE id = ?",
          itemId,
        ) as { artifactId: string };
        const reservation = { factId, itemId, artifactId, opId, principalId: principal.id };
        sql.insert("deletion_ledger", {
          id: opId,
          scope: open.scope,
          requested_at: clock.now(),
          reason: "pending_fact_promotion",
          status: "running",
          proof_json: JSON.stringify(reservation),
        });
        return { fact: open, proof: reservation };
      });

      promotionsHere.add(opId);
      try {
        const memory = await relembra
          .note(principal, {
            scope: fact.scope,
            text: (editedText ?? fact.objectText).trim(),
            opId,
            provenance: {
              ...principal.provenance,
              trust: "owner",
              source: `studio:${fact.sourceItemId}:${fact.sourceSpanId}`,
            },
          })
          .catch((err: unknown) => {
            // It can fail after the memory was written. Then the reservation stays, so that
            // recovery finds the memory and redacts it.
            if (!memoryOf(store, proof)) close(store, opId, proof);
            throw err;
          });

        const isAccepted = sql.transaction(() => {
          const now = clock.now();
          const accepted = sql.run(
            `UPDATE fact SET status = 'accepted', memory_id = ?, decided_by = ?, decided_at = ?
             WHERE id = ? AND status = 'proposed' AND EXISTS (
               SELECT 1 FROM span s JOIN item i ON i.id = s.item_id
               JOIN artifact a ON a.id = i.artifact_id
               WHERE s.id = fact.span_id AND a.deleted_at IS NULL)`,
            memory.id,
            principal.id,
            now,
            factId,
          );
          sql.update(
            "deletion_ledger",
            opId,
            accepted === 1
              ? { status: "done", completed_at: now }
              : {
                  status: "partial",
                  proof_json: JSON.stringify({ ...proof, orphanMemoryId: memory.id }),
                },
          );
          return accepted === 1;
        });
        if (isAccepted) return { memoryId: memory.id, scope: fact.scope };
      } finally {
        promotionsHere.delete(opId);
      }

      // The source was purged in the meantime, so what was written from it goes too.
      await settlePromotions(store, principal, proof.artifactId);
      throw new MemoryNotFoundError();
    },

    rejectFactCandidate(principal: StudioPrincipal, factId: string): void {
      sql.transaction(() => {
        requireOpenReview(principal, factId);
        sql.update("fact", factId, {
          status: "rejected",
          decided_by: principal.id,
          decided_at: clock.now(),
        });
      });
    },
  };
}
