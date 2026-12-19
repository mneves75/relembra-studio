----------------------- MODULE SnapshotCoverage -----------------------
EXTENDS Naturals
CONSTANTS GlobalMax, IgnoreEpoch
VARIABLES inbox, badges, pending, old, active, reads, dispatched
vars == <<inbox, badges, pending, old, active, reads, dispatched>>

\* One submission in the new session and a late completion from the prior session.
Init ==
  /\ inbox = 0 /\ badges = 0 /\ pending = 0
  /\ old = TRUE /\ active = TRUE /\ reads = {} /\ dispatched = FALSE

Event ==
  /\ pending < 2 /\ pending' = pending + 1
  /\ UNCHANGED <<inbox, badges, old, active, reads, dispatched>>

Read ==
  /\ \/ inbox' = pending /\ UNCHANGED badges
     \/ badges' = pending /\ UNCHANGED inbox
  /\ UNCHANGED <<pending, old, active, reads, dispatched>>

FinishOld ==
  /\ old /\ old' = FALSE
  /\ active' = IF IgnoreEpoch THEN FALSE ELSE active
  /\ UNCHANGED <<inbox, badges, pending, reads, dispatched>>

Finish ==
  /\ active /\ active' = FALSE
  /\ UNCHANGED <<inbox, badges, pending, old, reads, dispatched>>

Needed == {i \in {1,2} : <<inbox, badges>>[i] < pending}

Dispatch ==
  /\ ~active /\ dispatched' = TRUE
  /\ reads' = IF GlobalMax /\ (inbox >= pending \/ badges >= pending) THEN {} ELSE Needed
  /\ UNCHANGED <<inbox, badges, pending, old, active>>

Next == ~dispatched /\ (Event \/ Read \/ FinishOld \/ Finish \/ Dispatch)
Spec == Init /\ [][Next]_vars
ExactReads == dispatched => reads = Needed
NoForeignFinish == [][(old /\ ~old') => active' = active]_vars
======================================================================
