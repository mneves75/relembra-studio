-------------------------- MODULE AttachmentTicket --------------------------
(***************************************************************************)
(* Single-use attachment ticket lifecycle (src/state/attachment-ticket.ts).*)
(* Proves once issued, a ticket can be consumed at most once, only before   *)
(* expiry, and only by its owning principal.                               *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  BuggyAllowReplay

VARIABLES
  status,
  uses,
  ownerMatches,
  expired

vars == <<status, uses, ownerMatches, expired>>

Statuses == {"issued", "consumed", "expired"}

TypeOK ==
  /\ status \in Statuses
  /\ uses \in Nat
  /\ ownerMatches \in BOOLEAN
  /\ expired \in BOOLEAN

SingleUseAndBound ==
  /\ uses <= 1
  /\ (status = "consumed") => (ownerMatches /\ ~expired /\ uses = 1)

Init ==
  /\ status = "issued"
  /\ uses = 0
  /\ ownerMatches = TRUE
  /\ expired = FALSE

Consume(match, exp) ==
  /\ (status = "issued" \/ (BuggyAllowReplay /\ status = "consumed"))
  /\ match \in BOOLEAN
  /\ exp \in BOOLEAN
  /\ match
  /\ ~exp
  /\ ownerMatches' = match
  /\ expired' = exp
  /\ status' = "consumed"
  /\ uses' = uses + 1

Expire ==
  /\ status = "issued"
  /\ status' = "expired"
  /\ expired' = TRUE
  /\ UNCHANGED <<uses, ownerMatches>>

Next ==
  \/ \E m, e \in BOOLEAN : Consume(m, e)
  \/ Expire

Spec == Init /\ [][Next]_vars
=============================================================================
