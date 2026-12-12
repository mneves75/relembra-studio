----------------------------- MODULE FactReview -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Reviewers, Guard
VARIABLES decision, running, written, bridges, rejected, live
vars == <<decision, running, written, bridges, rejected, live>>

Init ==
  /\ decision = "proposed"
  /\ running = {}
  /\ written = {}
  /\ bridges = {}
  /\ rejected = FALSE
  /\ live = TRUE

CanDecide == ~Guard \/ (decision = "proposed" /\ running = {})

Start(r) ==
  /\ live /\ CanDecide /\ r \notin running
  /\ running' = running \cup {r}
  /\ UNCHANGED <<decision, written, bridges, rejected, live>>

Reject ==
  /\ CanDecide
  /\ decision' = "rejected"
  /\ rejected' = TRUE
  /\ UNCHANGED <<running, written, bridges, live>>

\* Between the note commit and bridge creation, even a lost acknowledgement
\* must leave the reviewer reserved. Recovery removes the orphan first.
Commit(r) ==
  /\ r \in running /\ r \notin written
  /\ written' = written \cup {r}
  /\ UNCHANGED <<decision, running, bridges, rejected, live>>

RecoverOrFail(r) ==
  /\ r \in running
  /\ running' = running \ {r}
  /\ written' = written \ {r}
  /\ UNCHANGED <<decision, bridges, rejected, live>>

Bridge(r) ==
  /\ live /\ r \in written
  /\ running' = running \ {r}
  /\ written' = written \ {r}
  /\ decision' = "accepted"
  /\ bridges' = bridges \cup {r}
  /\ UNCHANGED <<rejected, live>>

Hide ==
  /\ live
  /\ live' = FALSE
  /\ UNCHANGED <<decision, running, written, bridges, rejected>>

Next ==
  \/ \E r \in Reviewers : Start(r)
  \/ Reject
  \/ \E r \in Reviewers : Commit(r) \/ RecoverOrFail(r) \/ Bridge(r)
  \/ Hide

Spec == Init /\ [][Next]_vars

SingleReview == Cardinality(running) <= 1
ReservedNote == written \subseteq running /\ Cardinality(written) + Cardinality(bridges) <= 1
NoConflictingDecision == running = {} \/ decision = "proposed"
RejectIsFinal == ~rejected \/ (decision = "rejected" /\ bridges = {})
OneBridge == Cardinality(bridges) <= 1 /\ ((bridges # {}) <=> (decision = "accepted"))
=============================================================================
