----------------------------- MODULE OneUse -----------------------------
EXTENDS Naturals
CONSTANT AtomicClaim

\* One issued grant, two requests. The claim is a launch-code removal,
\* a legacy ticket consumption, or hiding a source when reserving a purge.
VARIABLES started, finished, available, expired
vars == <<started, finished, available, expired>>

Init ==
  /\ started = 0 /\ finished = 0
  /\ available = TRUE /\ expired = FALSE

Claim ==
  /\ started < 2 /\ available /\ ~expired
  /\ started' = started + 1
  /\ available' = ~AtomicClaim
  /\ UNCHANGED <<finished, expired>>

Finish ==
  /\ finished < started
  /\ finished' = finished + 1
  /\ available' = FALSE
  /\ UNCHANGED <<started, expired>>

Expire ==
  /\ ~expired
  /\ expired' = TRUE
  /\ UNCHANGED <<started, finished, available>>

Next == Claim \/ Finish \/ Expire
Spec == Init /\ [][Next]_vars
SingleUse == started <= 1
==========================================================================
