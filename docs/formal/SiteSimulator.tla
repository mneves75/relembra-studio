---- MODULE SiteSimulator ----
(* Bounded model of the public site second-brain simulator rules. *)
EXTENDS Naturals

VARIABLES status, spans, scope, promoted, principal, searchVisible, lastOpDenied

vars == <<status, spans, scope, promoted, principal, searchVisible, lastOpDenied>>

Init ==
  /\ status = "draft"
  /\ spans = 0
  /\ scope \in {"research/ia", "cliente/acme"}
  /\ promoted = FALSE
  /\ principal \in {"owner", "agent"}
  /\ searchVisible = FALSE
  /\ lastOpDenied = FALSE

SwitchPrincipal(p) ==
  /\ p \in {"owner", "agent"}
  /\ principal' = p
  /\ searchVisible' = (status = "live" /\ (p = "owner" \/ scope = "research/ia"))
  /\ lastOpDenied' = FALSE
  /\ UNCHANGED <<status, spans, scope, promoted>>

Publish ==
  IF principal = "owner" /\ status = "draft" THEN
    /\ status' = "live"
    /\ spans' = 3
    /\ searchVisible' = TRUE
    /\ lastOpDenied' = FALSE
    /\ UNCHANGED <<scope, promoted, principal>>
  ELSE
    /\ lastOpDenied' = TRUE
    /\ UNCHANGED <<status, spans, scope, promoted, principal, searchVisible>>

Promote ==
  IF principal = "owner" /\ status = "live" /\ ~promoted THEN
    /\ promoted' = TRUE
    /\ lastOpDenied' = FALSE
    /\ UNCHANGED <<status, spans, scope, principal, searchVisible>>
  ELSE
    /\ lastOpDenied' = TRUE
    /\ UNCHANGED <<status, spans, scope, promoted, principal, searchVisible>>

Purge ==
  IF principal = "owner" /\ status # "purged" THEN
    /\ status' = "purged"
    /\ spans' = 0
    /\ searchVisible' = FALSE
    /\ lastOpDenied' = FALSE
    /\ UNCHANGED <<scope, promoted, principal>>
  ELSE
    /\ lastOpDenied' = TRUE
    /\ UNCHANGED <<status, spans, scope, promoted, principal, searchVisible>>

Next ==
  \/ \E p \in {"owner", "agent"} : SwitchPrincipal(p)
  \/ Publish
  \/ Promote
  \/ Purge

DraftNeverInSearch ==
  (status = "draft") => (~searchVisible /\ spans = 0)

AgentNeverSeesForeignScope ==
  (principal = "agent" /\ scope # "research/ia") => ~searchVisible

PromotedWasLive ==
  promoted => (status \in {"live", "purged"})

PurgedHasNoSpans ==
  (status = "purged") => (spans = 0 /\ ~searchVisible)

(* Negative control 1: draft leaks into search. *)
PublishLeak ==
  /\ status = "draft"
  /\ searchVisible' = TRUE
  /\ UNCHANGED <<status, spans, scope, promoted, principal, lastOpDenied>>

NextDraftLeak == Next \/ PublishLeak

(* Negative control 2: agent promotes without owner check. *)
PromoteUnguarded ==
  /\ status = "live"
  /\ principal = "agent"
  /\ ~promoted
  /\ promoted' = TRUE
  /\ lastOpDenied' = FALSE
  /\ UNCHANGED <<status, spans, scope, principal, searchVisible>>

NextAgentPromote == Next \/ PromoteUnguarded

NoAgentPromote ==
  [][(principal = "agent" /\ ~promoted) => ~promoted']_vars

Spec == Init /\ [][Next]_vars
SpecDraftLeak == Init /\ [][NextDraftLeak]_vars
SpecAgentPromote == Init /\ [][NextAgentPromote]_vars
====
