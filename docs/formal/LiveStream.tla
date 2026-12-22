----------------------------- MODULE LiveStream -----------------------------
EXTENDS Naturals, Sequences
CONSTANTS UseSnapshot, CountSurvivesRestart
VARIABLES version, seq,
          conn, wire,
          shown, cover, pending, read, dirty, booted, failed,
          faults
vars == <<version, seq, conn, wire, shown, cover, pending, read, dirty, booted, failed, faults>>
stream == <<conn, wire>>

\* version counts stored writes. seq numbers the events of every server run.
\* wire holds the undelivered frames of one stream. The rest is one resource on screen.
Writes == 3
Max(a, b) == IF a > b THEN a ELSE b
None == [at |-> "none", version |-> 0, seq |-> 0]
Sent == [at |-> "server", version |-> 0, seq |-> 0]

\* The first read and the subscription leave together.
Init ==
  /\ version = 0 /\ seq = 0
  /\ conn = "connecting" /\ wire = <<>>
  /\ shown = 0 /\ cover = 0 /\ pending = 0 /\ read = Sent /\ dirty = FALSE
  /\ booted = FALSE /\ failed = FALSE /\ faults = 0

Write ==
  /\ version < Writes /\ version' = version + 1 /\ seq' = seq + 1
  /\ wire' = IF conn = "live" THEN Append(wire, [kind |-> "event", seq |-> seq + 1]) ELSE wire
  /\ UNCHANGED <<conn, shown, cover, pending, read, dirty, booted, failed, faults>>

Subscribe ==
  /\ conn = "connecting" /\ conn' = "live"
  /\ wire' = <<[kind |-> "snapshot", seq |-> seq]>>
  /\ UNCHANGED <<version, seq, shown, cover, pending, read, dirty, booted, failed, faults>>

Retry ==
  /\ conn = "waiting" /\ conn' = "connecting"
  /\ UNCHANGED <<version, seq, wire, shown, cover, pending, read, dirty, booted, failed, faults>>

\* A drop loses the undelivered frames. A new server run numbers events above every earlier one.
Lose(restart) ==
  /\ faults < 2 /\ faults' = faults + 1
  /\ conn # "waiting" /\ conn' = "waiting" /\ wire' = <<>>
  /\ seq' = IF ~restart THEN seq ELSE IF CountSurvivesRestart THEN seq + 1 ELSE 0
  /\ UNCHANGED <<version, shown, cover, pending, read, dirty, booted, failed>>

\* A snapshot frame says which events this stream will never send.
Deliver ==
  /\ wire # <<>> /\ wire' = Tail(wire)
  /\ pending' = IF Head(wire).kind = "event" \/ UseSnapshot
                THEN Max(pending, Head(wire).seq) ELSE pending
  /\ failed' = (failed /\ Head(wire).kind = "snapshot")
  /\ UNCHANGED <<version, seq, conn, shown, cover, read, dirty, booted, faults>>

\* The timer waits for the first render. A read in flight gets one trailing read.
Refresh ==
  /\ booted /\ pending > 0 /\ pending' = 0
  /\ read' = IF cover < pending /\ read = None THEN Sent ELSE read
  /\ dirty' = (dirty \/ (cover < pending /\ read # None))
  /\ UNCHANGED <<version, seq, stream, shown, cover, booted, failed, faults>>

Answer ==
  /\ read = Sent /\ read' = [at |-> "client", version |-> version, seq |-> seq]
  /\ UNCHANGED <<version, seq, stream, shown, cover, pending, dirty, booted, failed, faults>>

Render ==
  /\ read.at = "client" /\ shown' = read.version /\ cover' = read.seq
  /\ read' = (IF dirty THEN Sent ELSE None) /\ dirty' = FALSE
  /\ booted' = TRUE /\ failed' = FALSE
  /\ UNCHANGED <<version, seq, stream, pending, faults>>

\* The page reports a failed read. The next event must still cause another one.
Fail ==
  /\ read # None /\ faults < 2 /\ faults' = faults + 1
  /\ read' = (IF dirty THEN Sent ELSE None) /\ dirty' = FALSE
  /\ booted' = TRUE /\ failed' = ~dirty
  /\ UNCHANGED <<version, seq, stream, shown, cover, pending>>

Next == Write \/ Subscribe \/ Retry \/ (\E restart \in BOOLEAN : Lose(restart))
        \/ Deliver \/ Refresh \/ Answer \/ Render \/ Fail
Spec == Init /\ [][Next]_vars

Quiet == conn = "live" /\ wire = <<>> /\ pending = 0 /\ read = None /\ ~failed
NoLostUpdate == Quiet => shown = version
=============================================================================
