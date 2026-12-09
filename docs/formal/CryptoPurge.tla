----------------------------- MODULE CryptoPurge ------------------------------
(***************************************************************************)
(* Verifiable 4-phase 0-byte crypto purge lifecycle (src/state/crypto-purge.ts). *)
(* Proves phase "wal_purged" is unreachable unless confirm token verified, *)
(* zero envelope shred failures occurred, DB/FTS5 integrity succeeded, and *)
(* wal_checkpoint(TRUNCATE) returned [0,0,0].                              *)
(***************************************************************************)
CONSTANTS
  BuggySkipWalCheck

VARIABLES
  phase,
  walZero,
  integrityOk,
  envFailed,
  tokenVerified

vars == <<phase, walZero, integrityOk, envFailed, tokenVerified>>

Phases == {"active", "planned", "hidden", "unindexed", "envelope_shredded", "wal_purged", "partial"}

TypeOK ==
  /\ phase \in Phases
  /\ walZero \in BOOLEAN
  /\ integrityOk \in BOOLEAN
  /\ envFailed \in {0, 1}
  /\ tokenVerified \in BOOLEAN

WalPurgedImpliesZeroWal ==
  (phase = "wal_purged") => (tokenVerified /\ walZero /\ integrityOk /\ envFailed = 0)

Init ==
  /\ phase = "active"
  /\ walZero = FALSE
  /\ integrityOk = TRUE
  /\ envFailed = 0
  /\ tokenVerified = FALSE

Plan ==
  /\ phase = "active"
  /\ phase' = "planned"
  /\ UNCHANGED <<walZero, integrityOk, envFailed, tokenVerified>>

Hide(valid) ==
  /\ phase = "planned"
  /\ valid \in BOOLEAN
  /\ valid
  /\ tokenVerified' = TRUE
  /\ phase' = "hidden"
  /\ UNCHANGED <<walZero, integrityOk, envFailed>>

Unindex ==
  /\ phase = "hidden"
  /\ tokenVerified
  /\ phase' = "unindexed"
  /\ UNCHANGED <<walZero, integrityOk, envFailed, tokenVerified>>

ShredEnvelopes(failedCount) ==
  /\ phase = "unindexed"
  /\ failedCount \in {0, 1}
  /\ envFailed' = failedCount
  /\ phase' = "envelope_shredded"
  /\ UNCHANGED <<walZero, integrityOk, tokenVerified>>

CheckWal(zero, intact) ==
  /\ phase = "envelope_shredded"
  /\ zero \in BOOLEAN
  /\ intact \in BOOLEAN
  /\ walZero' = zero
  /\ integrityOk' = intact
  /\ UNCHANGED <<phase, envFailed, tokenVerified>>

WalPurge ==
  /\ phase = "envelope_shredded"
  /\ (BuggySkipWalCheck \/ (walZero /\ integrityOk /\ envFailed = 0))
  /\ phase' = "wal_purged"
  /\ UNCHANGED <<walZero, integrityOk, envFailed, tokenVerified>>

MarkPartial ==
  /\ phase = "envelope_shredded"
  /\ (~walZero \/ ~integrityOk \/ envFailed # 0)
  /\ phase' = "partial"
  /\ UNCHANGED <<walZero, integrityOk, envFailed, tokenVerified>>

Next ==
  \/ Plan
  \/ \E v \in BOOLEAN : Hide(v)
  \/ Unindex
  \/ \E fc \in {0, 1} : ShredEnvelopes(fc)
  \/ \E z, i \in BOOLEAN : CheckWal(z, i)
  \/ WalPurge
  \/ MarkPartial

Spec == Init /\ [][Next]_vars
=============================================================================
