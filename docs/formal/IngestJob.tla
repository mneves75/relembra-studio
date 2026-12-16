------------------------------ MODULE IngestJob ------------------------------
(***************************************************************************)
(* Explicit state machine for async ingestion jobs (src/connectors/        *)
(* runner.ts). Models queued/working execution, cooperative AbortController*)
(* + SQL state predicates, concurrent cancelJob, and bounded slot release. *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS EnforceGuards

VARIABLES
  state,           \* "queued" | "working" | "input_required" | "completed" | "failed" | "cancelled"
  workerStage,     \* "idle" | "extracting" | "ready_commit" | "done"
  slotHeld,        \* BOOLEAN: rate-limit slot reserved for this job
  aborted,         \* BOOLEAN: AbortController signaled
  artifactCreated, \* BOOLEAN: artifact written to hub
  wasCancelled,    \* ghost: cancelJob observed winning transition to cancelled
  wasCompleted     \* ghost: job reached completed

vars == <<state, workerStage, slotHeld, aborted, artifactCreated, wasCancelled, wasCompleted>>

Init ==
  /\ state = "queued"
  /\ workerStage = "idle"
  /\ slotHeld = TRUE
  /\ aborted = FALSE
  /\ artifactCreated = FALSE
  /\ wasCancelled = FALSE
  /\ wasCompleted = FALSE

StartWorking ==
  /\ workerStage = "idle"
  /\ IF EnforceGuards THEN state = "queued" /\ ~aborted ELSE TRUE
  /\ state' = "working"
  /\ workerStage' = "extracting"
  /\ UNCHANGED <<slotHeld, aborted, artifactCreated, wasCancelled, wasCompleted>>

ExtractSuccess ==
  /\ workerStage = "extracting"
  /\ IF EnforceGuards THEN ~aborted ELSE TRUE
  /\ workerStage' = "ready_commit"
  /\ UNCHANGED <<state, slotHeld, aborted, artifactCreated, wasCancelled, wasCompleted>>

PauseInputRequired ==
  /\ workerStage = "extracting"
  /\ IF EnforceGuards THEN ~aborted /\ state = "working" ELSE TRUE
  /\ state' = "input_required"
  /\ workerStage' = "done"
  /\ slotHeld' = FALSE
  /\ UNCHANGED <<aborted, artifactCreated, wasCancelled, wasCompleted>>

FailExtraction ==
  /\ workerStage \in {"idle", "extracting", "ready_commit"}
  /\ IF EnforceGuards THEN ~aborted /\ state \in {"queued", "working"} ELSE TRUE
  /\ state' = "failed"
  /\ workerStage' = "done"
  /\ slotHeld' = FALSE
  /\ UNCHANGED <<aborted, artifactCreated, wasCancelled, wasCompleted>>

CommitArtifact ==
  /\ workerStage = "ready_commit"
  /\ IF EnforceGuards THEN ~aborted /\ state = "working" ELSE TRUE
  /\ artifactCreated' = TRUE
  /\ state' = "completed"
  /\ wasCompleted' = TRUE
  /\ workerStage' = "done"
  /\ slotHeld' = FALSE
  /\ UNCHANGED <<aborted, wasCancelled>>

\* Worker notices abort cleanly and exits without committing or changing terminal state.
AbortCleanup ==
  /\ aborted
  /\ workerStage \in {"idle", "extracting", "ready_commit"}
  /\ workerStage' = "done"
  /\ slotHeld' = FALSE
  /\ UNCHANGED <<state, aborted, artifactCreated, wasCancelled, wasCompleted>>

Cancel ==
  /\ state \in {"queued", "working", "input_required"}
  /\ aborted' = TRUE
  /\ IF EnforceGuards
       THEN /\ state \in {"queued", "working", "input_required"}
            /\ state' = "cancelled"
            /\ wasCancelled' = TRUE
       ELSE /\ state' = "cancelled"
            /\ wasCancelled' = TRUE
  /\ slotHeld' = IF workerStage \in {"idle", "done"} THEN FALSE ELSE slotHeld
  /\ UNCHANGED <<workerStage, artifactCreated, wasCompleted>>

DoneStutter ==
  /\ workerStage = "done"
  /\ UNCHANGED vars

Next ==
  \/ StartWorking
  \/ ExtractSuccess
  \/ PauseInputRequired
  \/ FailExtraction
  \/ CommitArtifact
  \/ AbortCleanup
  \/ Cancel
  \/ DoneStutter

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ state \in {"queued", "working", "input_required", "completed", "failed", "cancelled"}
  /\ workerStage \in {"idle", "extracting", "ready_commit", "done"}
  /\ slotHeld \in BOOLEAN
  /\ aborted \in BOOLEAN
  /\ artifactCreated \in BOOLEAN

CancelledIsFinal == wasCancelled => (state = "cancelled" /\ ~artifactCreated)
CompletedIsFinal == wasCompleted => state = "completed"
ArtifactRequiresCompleted == artifactCreated => state = "completed"
SlotReleasedAtDone == (workerStage = "done") => ~slotHeld
=============================================================================
