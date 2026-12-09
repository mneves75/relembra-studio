------------------------------ MODULE IngestJob ------------------------------
(***************************************************************************)
(* Explicit ingest job lifecycle (src/state/ingest-job.ts + runner.ts).    *)
(* Proves that cancellation aborts execution and terminal states are       *)
(* strictly absorbing: a cancelled job never later transitions to completed. *)
(***************************************************************************)
CONSTANTS
  BuggyAllowCompleteAfterCancel

VARIABLES
  state,
  aborted

vars == <<state, aborted>>

JobStates == {"queued", "working", "input_required", "completed", "failed", "cancelled"}
TerminalStates == {"completed", "failed", "cancelled"}

TypeOK ==
  /\ state \in JobStates
  /\ aborted \in BOOLEAN

CancelledNeverCompletes ==
  aborted => state # "completed"

Init ==
  /\ state = "queued"
  /\ aborted = FALSE

Start ==
  /\ state \in {"queued", "input_required"}
  /\ ~aborted
  /\ state' = "working"
  /\ UNCHANGED aborted

RequireInput ==
  /\ state = "working"
  /\ ~aborted
  /\ state' = "input_required"
  /\ UNCHANGED aborted

Complete ==
  /\ (state = "working" \/ (BuggyAllowCompleteAfterCancel /\ state = "cancelled"))
  /\ state' = "completed"
  /\ UNCHANGED aborted

Fail ==
  /\ state \in {"queued", "working", "input_required"}
  /\ state' = "failed"
  /\ UNCHANGED aborted

Cancel ==
  /\ state \in {"queued", "working", "input_required"}
  /\ state' = "cancelled"
  /\ aborted' = TRUE

Next ==
  \/ Start
  \/ RequireInput
  \/ Complete
  \/ Fail
  \/ Cancel

TerminalAbsorbing ==
  [][(state \in TerminalStates /\ state' # state) => FALSE]_vars

Spec == Init /\ [][Next]_vars
=============================================================================
