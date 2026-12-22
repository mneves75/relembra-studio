----------------------------- MODULE LiveStream -----------------------------
EXTENDS Naturals, Sequences
CONSTANTS UseSnapshot, CountSurvivesRestart, TrustOldCount, ForgetAhead, HearsAll, Numbered
VARIABLES version, heard, seq,
          conn, wire, known,
          visible, shown, cover, pending, read, dirty, booted, failed,
          faults
stored == <<version, heard, seq>>
stream == <<conn, wire, known>>
screen == <<visible, shown, cover, pending, read, dirty, booted, failed>>
vars == <<stored, stream, screen, faults>>

\* version counts stored writes. seq numbers the events of every server run.
\* wire holds the undelivered frames of one stream. known is the last number it delivered.
\* The rest is one resource in a panel that can be hidden and shown again.
\* The owner hears every write (HearsAll) and every read carries its number (Numbered). Another
\* principal misses writes of unknown scope, so its reads carry none, which counts as zero. heard is
\* the last version announced to this page.
Writes == 3
Unknown == 999
Start == 100
Max(a, b) == IF a > b THEN a ELSE b
None == [at |-> "none", version |-> 0, seq |-> 0]
Sent == [at |-> "server", version |-> 0, seq |-> 0]
Request(needed) == /\ read' = IF needed /\ read = None THEN Sent ELSE read
                   /\ dirty' = (dirty \/ (needed /\ read # None))

\* The first read and the subscription leave together.
Init ==
  /\ version = 0 /\ heard = 0 /\ seq = Start
  /\ conn = "connecting" /\ wire = <<>> /\ known = Unknown
  /\ visible = TRUE /\ shown = 0 /\ cover = 0 /\ pending = 0
  /\ read = Sent /\ dirty = FALSE /\ booted = FALSE /\ failed = FALSE /\ faults = 0

Write ==
  /\ version < Writes /\ version' = version + 1 /\ seq' = seq + 1 /\ heard' = version + 1
  /\ wire' = IF conn = "live" THEN Append(wire, [kind |-> "event", seq |-> seq + 1]) ELSE wire
  /\ UNCHANGED <<conn, known, screen, faults>>

WriteUnheard ==
  /\ ~HearsAll /\ version < Writes /\ version' = version + 1
  /\ UNCHANGED <<heard, seq, stream, screen, faults>>

Subscribe ==
  /\ conn = "connecting" /\ conn' = "live"
  /\ wire' = <<[kind |-> "snapshot", seq |-> seq]>>
  /\ UNCHANGED <<stored, known, screen, faults>>

Retry ==
  /\ conn = "waiting" /\ conn' = "connecting"
  /\ UNCHANGED <<stored, wire, known, screen, faults>>

\* A drop loses the undelivered frames. A new server run numbers events above every earlier one, or
\* far below them when the clock went back. Assumed: a read in flight fails with that second kind.
Lose(restart) ==
  /\ faults < 2 /\ faults' = faults + 1
  /\ conn # "waiting" /\ conn' = "waiting" /\ wire' = <<>>
  /\ known' = IF TrustOldCount THEN known ELSE Unknown
  /\ seq' \in IF ~restart THEN {seq}
             ELSE IF CountSurvivesRestart THEN {seq + 1, Start - 40 * faults'} ELSE {Start}
  /\ LET fails == CountSurvivesRestart /\ seq' < seq /\ read # None IN
       /\ read' = (IF fails THEN None ELSE read) /\ dirty' = (dirty /\ ~fails)
       /\ booted' = (booted \/ fails) /\ failed' = (failed \/ fails)
  /\ UNCHANGED <<version, heard, visible, shown, cover, pending>>

\* A snapshot frame says which events this stream will never send. No read is ahead of its server, so
\* one with a higher number predates the restart and counts for nothing.
Deliver ==
  /\ wire # <<>> /\ wire' = Tail(wire) /\ known' = Head(wire).seq
  /\ cover' = IF ForgetAhead /\ Head(wire).kind = "snapshot" /\ cover > Head(wire).seq
              THEN 0 ELSE cover
  /\ pending' = IF Head(wire).kind = "event" \/ UseSnapshot
                THEN Max(pending, Head(wire).seq) ELSE pending
  /\ failed' = (failed /\ Head(wire).kind = "snapshot")
  /\ UNCHANGED <<stored, conn, visible, shown, read, dirty, booted, faults>>

\* The timer waits for the first render. A read in flight gets one trailing read.
Refresh ==
  /\ booted /\ pending > 0 /\ pending' = 0
  /\ Request(visible /\ cover < pending)
  /\ UNCHANGED <<stored, stream, visible, shown, cover, booted, failed, faults>>

Hide ==
  /\ visible /\ visible' = FALSE
  /\ UNCHANGED <<stored, stream, shown, cover, pending, read, dirty, booted, failed, faults>>

\* An area that already covers every known event opens without a request.
Show ==
  /\ ~visible /\ visible' = TRUE
  /\ Request(cover < known)
  /\ UNCHANGED <<stored, stream, shown, cover, pending, booted, failed, faults>>

Answer ==
  /\ read = Sent /\ read' = [at |-> "client", version |-> version, seq |-> seq]
  /\ UNCHANGED <<stored, stream, visible, shown, cover, pending, dirty, booted, failed, faults>>

Render ==
  /\ read.at = "client" /\ shown' = read.version
  /\ cover' = IF Numbered THEN read.seq ELSE 0
  /\ read' = (IF dirty THEN Sent ELSE None) /\ dirty' = FALSE
  /\ booted' = TRUE /\ failed' = FALSE
  /\ UNCHANGED <<stored, stream, visible, pending, faults>>

\* The page reports a failed read. The next event must still cause another one.
Fail ==
  /\ read # None /\ faults < 2 /\ faults' = faults + 1
  /\ read' = (IF dirty THEN Sent ELSE None) /\ dirty' = FALSE
  /\ booted' = TRUE /\ failed' = ~dirty
  /\ UNCHANGED <<stored, stream, visible, shown, cover, pending>>

Next == Write \/ WriteUnheard \/ Subscribe \/ Retry \/ (\E restart \in BOOLEAN : Lose(restart))
        \/ Deliver \/ Refresh \/ Hide \/ Show \/ Answer \/ Render \/ Fail
Spec == Init /\ [][Next]_vars

Quiet == visible /\ conn = "live" /\ wire = <<>> /\ pending = 0 /\ read = None /\ ~failed
NoLostUpdate == Quiet => shown >= heard
\* Reopening an area while the connection is down must ask the server.
OfflineShowReads == [][(~visible /\ visible' /\ conn = "waiting") => read' # None]_vars
\* A page that can miss a write asks the server every time an area opens.
OpenReads == [][(~visible /\ visible') => read' # None]_vars
=============================================================================
