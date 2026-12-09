----------------------------- MODULE SseParity --------------------------------
(***************************************************************************)
(* SSE subscriber lifecycle & scope isolation (src/state/sse-parity.ts).   *)
(* Proves every emitted event occurs only after initial snapshot delivery  *)
(* and strictly matches the principal's readable/owned scope ACL.          *)
(***************************************************************************)
CONSTANTS
  BuggyCrossScope

VARIABLES
  conn,
  snapshotSent,
  publishedScope,
  actorAllowed

vars == <<conn, snapshotSent, publishedScope, actorAllowed>>

ConnStates == {"disconnected", "subscribed", "streaming", "closed"}
Scopes == {"none", "alpha", "beta"}

TypeOK ==
  /\ conn \in ConnStates
  /\ snapshotSent \in BOOLEAN
  /\ publishedScope \in Scopes
  /\ actorAllowed \in BOOLEAN

NoCrossScopeLeak ==
  /\ (publishedScope # "none") => actorAllowed
  /\ (conn = "streaming") => snapshotSent

Init ==
  /\ conn = "disconnected"
  /\ snapshotSent = FALSE
  /\ publishedScope = "none"
  /\ actorAllowed = TRUE

Subscribe ==
  /\ conn = "disconnected"
  /\ conn' = "subscribed"
  /\ snapshotSent' = FALSE
  /\ UNCHANGED <<publishedScope, actorAllowed>>

SendSnapshot ==
  /\ conn = "subscribed"
  /\ conn' = "streaming"
  /\ snapshotSent' = TRUE
  /\ UNCHANGED <<publishedScope, actorAllowed>>

PublishEvent(scope, allowed) ==
  /\ conn = "streaming"
  /\ snapshotSent
  /\ scope \in {"alpha", "beta"}
  /\ allowed \in BOOLEAN
  /\ (BuggyCrossScope \/ allowed)
  /\ publishedScope' = scope
  /\ actorAllowed' = allowed
  /\ UNCHANGED <<conn, snapshotSent>>

Close ==
  /\ conn \in {"subscribed", "streaming"}
  /\ conn' = "closed"
  /\ UNCHANGED <<snapshotSent, publishedScope, actorAllowed>>

Next ==
  \/ Subscribe
  \/ SendSnapshot
  \/ \E s \in {"alpha", "beta"}, a \in BOOLEAN : PublishEvent(s, a)
  \/ Close

Spec == Init /\ [][Next]_vars
=============================================================================
