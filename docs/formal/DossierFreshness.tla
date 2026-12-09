-------------------------- MODULE DossierFreshness --------------------------
(***************************************************************************)
(* Dossier staleness tracking across source updates (src/state/dossier-freshness.ts). *)
(* Proves a dossier reported as "fresh" always reflects the latest source  *)
(* version with no pending concurrent mutation during rebuild.             *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  BuggyIgnoreDelete

VARIABLES
  status,
  sourceVersion,
  builtVersion,
  pendingStale

vars == <<status, sourceVersion, builtVersion, pendingStale>>

Statuses == {"fresh", "stale", "rebuilding"}

TypeOK ==
  /\ status \in Statuses
  /\ sourceVersion \in 1..4
  /\ builtVersion \in 1..4
  /\ pendingStale \in BOOLEAN

FreshImpliesUpToDate ==
  (status = "fresh") => (builtVersion = sourceVersion /\ ~pendingStale)

Init ==
  /\ status = "fresh"
  /\ sourceVersion = 1
  /\ builtVersion = 1
  /\ pendingStale = FALSE

SourceMutate ==
  /\ sourceVersion < 4
  /\ sourceVersion' = sourceVersion + 1
  /\ pendingStale' = (status = "rebuilding" \/ pendingStale)
  /\ status' = IF BuggyIgnoreDelete THEN status ELSE (IF status = "rebuilding" THEN "rebuilding" ELSE "stale")
  /\ UNCHANGED builtVersion

StartRebuild ==
  /\ status \in {"fresh", "stale"}
  /\ status' = "rebuilding"
  /\ pendingStale' = FALSE
  /\ UNCHANGED <<sourceVersion, builtVersion>>

FinishRebuild ==
  /\ status = "rebuilding"
  /\ builtVersion' = sourceVersion
  /\ status' = IF pendingStale THEN "stale" ELSE "fresh"
  /\ pendingStale' = FALSE
  /\ UNCHANGED sourceVersion

Next ==
  \/ SourceMutate
  \/ StartRebuild
  \/ FinishRebuild

Spec == Init /\ [][Next]_vars
=============================================================================
