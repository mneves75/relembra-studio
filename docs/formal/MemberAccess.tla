---------------------------- MODULE MemberAccess ----------------------------
(***************************************************************************)
(* Explicit state machine for OrgDirectory access control and credentials  *)
(* (src/org/directory.ts + IngestJobRunner.refreshPrincipal).              *)
(*                                                                         *)
(* Models one member lifecycle (active, disabled, removed), one bearer     *)
(* token (valid, revoked), one direct/team write grant, and an in-flight   *)
(* ingest job committing after capture/refresh.                            *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS DropCredsOnDisable, RefreshOnCommit

VARIABLES
  memberStatus,      \* "active" | "disabled" | "removed"
  tokenState,        \* "none" | "valid" | "revoked"
  grantState,        \* "none" | "read" | "write"
  ticketHeld,        \* BOOLEAN: active attachment download ticket exists
  jobStage,          \* "idle" | "captured" | "committed"
  jobCapturedWrite,  \* BOOLEAN: member held write grant when job began
  badCommit,         \* ghost: committed after disable/removal/write-revoke
  danglingCreds      \* ghost: valid token or ticket remained after disable/removal

vars == <<memberStatus, tokenState, grantState, ticketHeld, jobStage,
          jobCapturedWrite, badCommit, danglingCreds>>

Init ==
  /\ memberStatus = "active"
  /\ tokenState = "none"
  /\ grantState = "none"
  /\ ticketHeld = FALSE
  /\ jobStage = "idle"
  /\ jobCapturedWrite = FALSE
  /\ badCommit = FALSE
  /\ danglingCreds = FALSE

GrantWrite ==
  /\ memberStatus = "active"
  /\ grantState' = "write"
  /\ UNCHANGED <<memberStatus, tokenState, ticketHeld, jobStage,
                 jobCapturedWrite, badCommit, danglingCreds>>

RevokeGrant ==
  /\ grantState # "none"
  /\ grantState' = "none"
  /\ UNCHANGED <<memberStatus, tokenState, ticketHeld, jobStage,
                 jobCapturedWrite, badCommit, danglingCreds>>

IssueToken ==
  /\ memberStatus = "active"
  /\ tokenState # "valid"
  /\ tokenState' = "valid"
  /\ UNCHANGED <<memberStatus, grantState, ticketHeld, jobStage,
                 jobCapturedWrite, badCommit, danglingCreds>>

IssueTicket ==
  /\ memberStatus = "active" /\ tokenState = "valid" /\ ~ticketHeld
  /\ ticketHeld' = TRUE
  /\ UNCHANGED <<memberStatus, tokenState, grantState, jobStage,
                 jobCapturedWrite, badCommit, danglingCreds>>

DisableMember ==
  /\ memberStatus = "active"
  /\ memberStatus' = "disabled"
  /\ IF DropCredsOnDisable
       THEN /\ tokenState' = IF tokenState = "valid" THEN "revoked" ELSE tokenState
            /\ ticketHeld' = FALSE
            /\ UNCHANGED danglingCreds
       ELSE /\ danglingCreds' = (danglingCreds \/ tokenState = "valid" \/ ticketHeld)
            /\ UNCHANGED <<tokenState, ticketHeld>>
  /\ UNCHANGED <<grantState, jobStage, jobCapturedWrite, badCommit>>

EnableMember ==
  /\ memberStatus = "disabled"
  /\ memberStatus' = "active"
  /\ UNCHANGED <<tokenState, grantState, ticketHeld, jobStage,
                 jobCapturedWrite, badCommit, danglingCreds>>

RemoveMember ==
  /\ memberStatus \in {"active", "disabled"}
  /\ memberStatus' = "removed"
  /\ IF DropCredsOnDisable
       THEN /\ tokenState' = IF tokenState = "valid" THEN "revoked" ELSE tokenState
            /\ ticketHeld' = FALSE
            /\ UNCHANGED danglingCreds
       ELSE /\ danglingCreds' = (danglingCreds \/ tokenState = "valid" \/ ticketHeld)
            /\ UNCHANGED <<tokenState, ticketHeld>>
  /\ grantState' = "none"
  /\ UNCHANGED <<jobStage, jobCapturedWrite, badCommit>>

StartJob ==
  /\ jobStage = "idle"
  /\ memberStatus = "active" /\ tokenState = "valid" /\ grantState = "write"
  /\ jobStage' = "captured"
  /\ jobCapturedWrite' = TRUE
  /\ UNCHANGED <<memberStatus, tokenState, grantState, ticketHeld, badCommit, danglingCreds>>

CommitJob ==
  /\ jobStage = "captured"
  /\ jobCapturedWrite
  /\ LET allowedNow == (memberStatus = "active" /\ grantState = "write")
     IN IF RefreshOnCommit
          THEN /\ allowedNow
               /\ jobStage' = "committed"
               /\ UNCHANGED badCommit
          ELSE /\ jobStage' = "committed"
               /\ badCommit' = (badCommit \/ ~allowedNow)
  /\ UNCHANGED <<memberStatus, tokenState, grantState, ticketHeld, jobCapturedWrite, danglingCreds>>

ResetJob ==
  /\ jobStage \in {"captured", "committed"}
  /\ jobStage' = "idle"
  /\ jobCapturedWrite' = FALSE
  /\ UNCHANGED <<memberStatus, tokenState, grantState, ticketHeld, badCommit, danglingCreds>>

Stutter ==
  /\ memberStatus = "removed"
  /\ UNCHANGED vars

Next ==
  \/ GrantWrite
  \/ RevokeGrant
  \/ IssueToken
  \/ IssueTicket
  \/ DisableMember
  \/ EnableMember
  \/ RemoveMember
  \/ StartJob
  \/ CommitJob
  \/ ResetJob
  \/ Stutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ memberStatus \in {"active", "disabled", "removed"}
  /\ tokenState \in {"none", "valid", "revoked"}
  /\ grantState \in {"none", "read", "write"}

DisabledOrRemovedHasNoCreds == ~danglingCreds
OffboardedTokenInvalid ==
  (memberStatus \in {"disabled", "removed"} /\ DropCredsOnDisable) =>
    (tokenState # "valid" /\ ~ticketHeld)
NoCommitAfterRevoke == ~badCommit
=============================================================================
