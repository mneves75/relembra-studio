----------------------------- MODULE FactReview -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Reviewers, Guard
VARIABLES decision, running, bridges, rejected, live
vars == <<decision, running, bridges, rejected, live>>

Init ==
  /\ decision = "proposed"
  /\ running = {}
  /\ bridges = {}
  /\ rejected = FALSE
  /\ live = TRUE

CanDecide == ~Guard \/ (decision = "proposed" /\ running = {})

Start(r) ==
  /\ live /\ CanDecide /\ r \notin running
  /\ running' = running \cup {r}
  /\ UNCHANGED <<decision, bridges, rejected, live>>

Reject ==
  /\ CanDecide
  /\ decision' = "rejected"
  /\ rejected' = TRUE
  /\ UNCHANGED <<running, bridges, live>>

\* A failed note releases the reservation. A hidden source cannot gain a bridge.
Finish(r, success) ==
  /\ r \in running
  /\ running' = running \ {r}
  /\ IF live /\ success
        THEN /\ decision' = "accepted"
             /\ bridges' = bridges \cup {r}
        ELSE UNCHANGED <<decision, bridges>>
  /\ UNCHANGED <<rejected, live>>

Hide ==
  /\ live
  /\ live' = FALSE
  /\ UNCHANGED <<decision, running, bridges, rejected>>

Next ==
  \/ \E r \in Reviewers : Start(r)
  \/ Reject
  \/ \E r \in Reviewers, success \in BOOLEAN : Finish(r, success)
  \/ Hide

Spec == Init /\ [][Next]_vars

SingleReview == Cardinality(running) <= 1
NoConflictingDecision == running = {} \/ decision = "proposed"
RejectIsFinal == ~rejected \/ (decision = "rejected" /\ bridges = {})
OneBridge == Cardinality(bridges) <= 1 /\ ((bridges # {}) <=> (decision = "accepted"))
=============================================================================
