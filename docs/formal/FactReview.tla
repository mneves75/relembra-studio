----------------------------- MODULE FactReview -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Reviewers, Guard, GuardSupersede
VARIABLES decision, running, written, bridges, rejected, live, predLive, superseding, supCommitted
vars == <<decision, running, written, bridges, rejected, live, predLive, superseding, supCommitted>>

Init ==
  /\ decision = "proposed"
  /\ running = {}
  /\ written = {}
  /\ bridges = {}
  /\ rejected = FALSE
  /\ live = TRUE
  /\ predLive = TRUE
  /\ superseding = {}
  /\ supCommitted = {}

CanDecide == ~Guard \/ (decision = "proposed" /\ running = {})

Start(r) ==
  /\ live /\ CanDecide /\ r \notin running
  /\ running' = running \cup {r}
  /\ UNCHANGED <<decision, written, bridges, rejected, live, predLive, superseding, supCommitted>>

StartSupersede(r) ==
  /\ live /\ CanDecide /\ r \notin running
  /\ (~GuardSupersede \/ (predLive /\ superseding = {}))
  /\ running' = running \cup {r}
  /\ superseding' = superseding \cup {r}
  /\ UNCHANGED <<decision, written, bridges, rejected, live, predLive, supCommitted>>

Reject ==
  /\ CanDecide
  /\ decision' = "rejected"
  /\ rejected' = TRUE
  /\ UNCHANGED <<running, written, bridges, live, predLive, superseding, supCommitted>>

\* Between the note/supersede commit and bridge creation, even a lost acknowledgement
\* must leave the reviewer reserved. Recovery removes the orphan first.
Commit(r) ==
  /\ r \in running /\ r \notin written
  /\ written' = written \cup {r}
  /\ IF r \in superseding
     THEN /\ predLive' = FALSE
          /\ supCommitted' = supCommitted \cup {r}
     ELSE /\ UNCHANGED <<predLive, supCommitted>>
  /\ UNCHANGED <<decision, running, bridges, rejected, live, superseding>>

RecoverOrFail(r) ==
  /\ r \in running
  /\ (~GuardSupersede \/ ~(live /\ r \in written /\ r \in superseding))
  /\ running' = running \ {r}
  /\ written' = written \ {r}
  /\ superseding' = superseding \ {r}
  /\ UNCHANGED <<decision, bridges, rejected, live, predLive, supCommitted>>

\* A committed supersede whose source is still live completes forward during recovery
\* so neither predecessor nor replacement is lost.
CompleteRecovery(r) ==
  /\ GuardSupersede
  /\ live /\ r \in written /\ r \in superseding
  /\ running' = running \ {r}
  /\ written' = written \ {r}
  /\ superseding' = superseding \ {r}
  /\ decision' = "accepted"
  /\ bridges' = bridges \cup {r}
  /\ UNCHANGED <<rejected, live, predLive, supCommitted>>

Bridge(r) ==
  /\ live /\ r \in written
  /\ running' = running \ {r}
  /\ written' = written \ {r}
  /\ superseding' = superseding \ {r}
  /\ decision' = "accepted"
  /\ bridges' = bridges \cup {r}
  /\ UNCHANGED <<rejected, live, predLive, supCommitted>>

Hide ==
  /\ live
  /\ live' = FALSE
  /\ UNCHANGED <<decision, running, written, bridges, rejected, predLive, superseding, supCommitted>>

Next ==
  \/ \E r \in Reviewers : Start(r) \/ StartSupersede(r)
  \/ Reject
  \/ \E r \in Reviewers : Commit(r) \/ RecoverOrFail(r) \/ CompleteRecovery(r) \/ Bridge(r)
  \/ Hide

Spec == Init /\ [][Next]_vars

SingleReview == Cardinality(running) <= 1
ReservedNote == written \subseteq running /\ Cardinality(written) + Cardinality(bridges) <= 1
NoConflictingDecision == running = {} \/ decision = "proposed"
RejectIsFinal == ~rejected \/ (decision = "rejected" /\ bridges = {})
OneBridge == Cardinality(bridges) <= 1 /\ ((bridges # {}) <=> (decision = "accepted"))
SupersedeSafe ==
  /\ superseding \subseteq running
  /\ Cardinality(superseding) <= 1
  /\ Cardinality(supCommitted) <= 1
  /\ (supCommitted # {} => ~predLive)
  /\ ((supCommitted # {} /\ live) => (supCommitted \subseteq written \/ supCommitted \subseteq bridges))
=============================================================================
