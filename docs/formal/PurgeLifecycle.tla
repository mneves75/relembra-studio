--------------------------- MODULE PurgeLifecycle ---------------------------
(***************************************************************************)
(* Explicit state machine for verifiable owner purge & crash recovery      *)
(* (src/db/hub.ts: planPurge, executePurge, resumePartialPurges).          *)
(*                                                                         *)
(* Enforces fail-closed ordering:                                          *)
(*   live -> hidden -> relembra redacted -> sqlite unindexed (delete)      *)
(*        -> vault envelopes shredded -> VACUUM + wal_checkpoint(TRUNCATE) *)
(*        -> wal_scrub.scrubbed advanced.                                  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS RequireDeleteBeforeShred, RequireTruncateBeforeScrub

VARIABLES
  planUsed,          \* BOOLEAN: single-use CSPRNG plan token consumed
  artState,          \* "live" | "hidden" | "unindexed"
  memRedacted,       \* BOOLEAN: linked Layer-3 Relembra memory redacted
  vaultShredded,     \* BOOLEAN: vault envelope files key-zeroized
  walTruncated,      \* BOOLEAN: VACUUM + wal_checkpoint(TRUNCATE) returned [0,0,0]
  walDirty,          \* BOOLEAN: new SQL writes occurred after previous truncate
  scrubMarked,       \* BOOLEAN: wal_scrub.scrubbed >= wal_scrub.redacted
  ledgerStatus,      \* "none" | "running" | "partial" | "done"
  earlyShredSeen,    \* ghost: vault shredded while artifact row still indexed
  earlyScrubSeen     \* ghost: wal_scrub.scrubbed updated before clean WAL truncate

vars == <<planUsed, artState, memRedacted, vaultShredded, walTruncated, walDirty,
          scrubMarked, ledgerStatus, earlyShredSeen, earlyScrubSeen>>

Init ==
  /\ planUsed = FALSE
  /\ artState = "live"
  /\ memRedacted = FALSE
  /\ vaultShredded = FALSE
  /\ walTruncated = FALSE
  /\ walDirty = FALSE
  /\ scrubMarked = FALSE
  /\ ledgerStatus = "none"
  /\ earlyShredSeen = FALSE
  /\ earlyScrubSeen = FALSE

\* Phase 1 (BEGIN IMMEDIATE): consume CSPRNG plan token once and hide artifact/items.
StartPurge ==
  /\ ~planUsed
  /\ planUsed' = TRUE
  /\ artState' = "hidden"
  /\ ledgerStatus' = "running"
  /\ walDirty' = TRUE
  /\ UNCHANGED <<memRedacted, vaultShredded, walTruncated, scrubMarked,
                 earlyShredSeen, earlyScrubSeen>>

\* Phase 2: redact bridged Layer-3 memory before SQL hard delete.
RedactMemory ==
  /\ planUsed /\ ledgerStatus \in {"running", "partial"}
  /\ ~memRedacted
  /\ memRedacted' = TRUE
  /\ UNCHANGED <<planUsed, artState, vaultShredded, walTruncated, walDirty,
                 scrubMarked, ledgerStatus, earlyShredSeen, earlyScrubSeen>>

\* Hard delete inside SQLite (requires hidden artifact and memory redaction first).
HardDeleteArtifact ==
  /\ planUsed /\ ledgerStatus \in {"running", "partial"}
  /\ artState = "hidden" /\ memRedacted
  /\ artState' = "unindexed"
  /\ walDirty' = TRUE
  /\ UNCHANGED <<planUsed, memRedacted, vaultShredded, walTruncated, scrubMarked,
                 ledgerStatus, earlyShredSeen, earlyScrubSeen>>

\* Phase 3: shred vault envelopes only AFTER SQLite DELETE committed.
ShredVault ==
  /\ planUsed /\ ledgerStatus \in {"running", "partial"}
  /\ ~vaultShredded
  /\ IF RequireDeleteBeforeShred THEN artState = "unindexed" ELSE TRUE
  /\ vaultShredded' = TRUE
  /\ earlyShredSeen' = (earlyShredSeen \/ artState # "unindexed")
  /\ UNCHANGED <<planUsed, artState, memRedacted, walTruncated, walDirty,
                 scrubMarked, ledgerStatus, earlyScrubSeen>>

\* Crash or transient WAL busy leaves ledger recoverable as partial.
PartialFailure ==
  /\ ledgerStatus = "running"
  /\ ledgerStatus' = "partial"
  /\ UNCHANGED <<planUsed, artState, memRedacted, vaultShredded, walTruncated,
                 walDirty, scrubMarked, earlyShredSeen, earlyScrubSeen>>

\* Step 4: VACUUM + wal_checkpoint(TRUNCATE) == [0,0,0].
TruncateWal ==
  /\ artState = "unindexed" /\ memRedacted /\ vaultShredded
  /\ walTruncated' = TRUE
  /\ walDirty' = FALSE
  /\ UNCHANGED <<planUsed, artState, memRedacted, vaultShredded, scrubMarked,
                 ledgerStatus, earlyShredSeen, earlyScrubSeen>>

\* Advance wal_scrub.scrubbed only after clean VACUUM + TRUNCATE, then final truncate.
MarkScrubbedAndFinish ==
  /\ artState = "unindexed" /\ memRedacted /\ vaultShredded
  /\ IF RequireTruncateBeforeScrub THEN (walTruncated /\ ~walDirty) ELSE TRUE
  /\ scrubMarked' = TRUE
  /\ earlyScrubSeen' = (earlyScrubSeen \/ ~walTruncated \/ walDirty)
  /\ ledgerStatus' = "done"
  /\ walTruncated' = TRUE
  /\ walDirty' = FALSE
  /\ UNCHANGED <<planUsed, artState, memRedacted, vaultShredded, earlyShredSeen>>

DoneStutter ==
  /\ ledgerStatus = "done"
  /\ UNCHANGED vars

Next ==
  \/ StartPurge
  \/ RedactMemory
  \/ HardDeleteArtifact
  \/ ShredVault
  \/ PartialFailure
  \/ TruncateWal
  \/ MarkScrubbedAndFinish
  \/ DoneStutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ planUsed \in BOOLEAN
  /\ artState \in {"live", "hidden", "unindexed"}
  /\ ledgerStatus \in {"none", "running", "partial", "done"}

DeleteBeforeShred == ~earlyShredSeen
ScrubAfterTruncate == ~earlyScrubSeen
DoneMeansCompletelyPurged ==
  (ledgerStatus = "done") =>
    (planUsed /\ artState = "unindexed" /\ memRedacted /\ vaultShredded /\ scrubMarked)
=============================================================================
