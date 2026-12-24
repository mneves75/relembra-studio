----------------------------- MODULE LiveStream -----------------------------
EXTENDS Naturals, Sequences
CONSTANTS UseSnapshot, CompareRuns, TrustOldCount, HearsAll, Numbered
VARIABLES version, heard, run, seq,
          conn, wire, known,
          visible, shown, cover, pending, read, dirty, booted, failed,
          faults
stored == <<version, heard, run, seq>>
stream == <<conn, wire, known>>
screen == <<visible, shown, cover, pending, read, dirty, booted, failed>>
vars == <<stored, stream, screen, faults>>

\* version counts stored writes. seq numbers the events of one server run, from one.
\* wire holds the undelivered frames of one stream. known is the last run and number it delivered.
\* The rest is one resource in a panel that can be hidden and shown again.
\* The owner hears every write (HearsAll) and every read carries its number (Numbered). Another
\* principal misses writes of unknown scope, so its reads carry none, which counts as zero. heard is
\* the last version announced to this page.
Writes == 3
Unknown == 999
Max(a, b) == IF a > b THEN a ELSE b
Mark(r, s) == [run |-> r, seq |-> s]
NoMark == Mark(0, 0)
None == [at |-> "none", version |-> 0, mark |-> NoMark]
Sent == [at |-> "server", version |-> 0, mark |-> NoMark]
\* The last event the read on screen includes. The number of another run says nothing.
Covered == IF cover.run = known.run \/ ~CompareRuns THEN cover.seq ELSE 0
Request(needed) == /\ read' = IF needed /\ read = None THEN Sent ELSE read
                   /\ dirty' = (dirty \/ (needed /\ read # None))

\* The first read and the subscription leave together.
Init ==
  /\ version = 0 /\ heard = 0 /\ run = 1 /\ seq = 1
  /\ conn = "connecting" /\ wire = <<>> /\ known = Mark(0, Unknown)
  /\ visible = TRUE /\ shown = 0 /\ cover = NoMark /\ pending = 0
  /\ read = Sent /\ dirty = FALSE /\ booted = FALSE /\ failed = FALSE /\ faults = 0

Write ==
  /\ version < Writes /\ version' = version + 1 /\ seq' = seq + 1 /\ heard' = version + 1
  /\ wire' = IF conn = "live" THEN Append(wire, [kind |-> "event", mark |-> Mark(run, seq + 1)]) ELSE wire
  /\ UNCHANGED <<run, conn, known, screen, faults>>

WriteUnheard ==
  /\ ~HearsAll /\ version < Writes /\ version' = version + 1
  /\ UNCHANGED <<heard, run, seq, stream, screen, faults>>

Subscribe ==
  /\ conn = "connecting" /\ conn' = "live"
  /\ wire' = <<[kind |-> "snapshot", mark |-> Mark(run, seq)]>>
  /\ UNCHANGED <<stored, known, screen, faults>>

Retry ==
  /\ conn = "waiting" /\ conn' = "connecting"
  /\ UNCHANGED <<stored, wire, known, screen, faults>>

\* A drop loses the undelivered frames. A new server run counts from one again. An answer that
\* already left the old run can still arrive.
Lose(restart) ==
  /\ faults < 2 /\ faults' = faults + 1
  /\ conn # "waiting" /\ conn' = "waiting" /\ wire' = <<>>
  /\ known' = IF TrustOldCount THEN known ELSE Mark(known.run, Unknown)
  /\ run' = (IF restart THEN run + 1 ELSE run) /\ seq' = (IF restart THEN 1 ELSE seq)
  /\ UNCHANGED <<version, heard, screen>>

\* A snapshot frame says which events this stream will never send. Events of an earlier run that are
\* still pending are part of the first snapshot of the new one.
Deliver ==
  /\ wire # <<>> /\ wire' = Tail(wire) /\ known' = Head(wire).mark
  /\ LET kept == IF CompareRuns /\ known.run # known'.run THEN 0 ELSE pending IN
       pending' = IF Head(wire).kind = "event" \/ UseSnapshot
                  THEN Max(kept, known'.seq) ELSE kept
  /\ failed' = (failed /\ Head(wire).kind = "snapshot")
  /\ UNCHANGED <<stored, conn, visible, shown, cover, read, dirty, booted, faults>>

\* The timer waits for the first render. A read in flight gets one trailing read.
Refresh ==
  /\ booted /\ pending > 0 /\ pending' = 0
  /\ Request(visible /\ Covered < pending)
  /\ UNCHANGED <<stored, stream, visible, shown, cover, booted, failed, faults>>

Hide ==
  /\ visible /\ visible' = FALSE
  /\ UNCHANGED <<stored, stream, shown, cover, pending, read, dirty, booted, failed, faults>>

\* An area that already covers every known event opens without a request.
Show ==
  /\ ~visible /\ visible' = TRUE
  /\ Request(Covered < known.seq)
  /\ UNCHANGED <<stored, stream, shown, cover, pending, booted, failed, faults>>

Answer ==
  /\ read = Sent /\ read' = [at |-> "client", version |-> version, mark |-> Mark(run, seq)]
  /\ UNCHANGED <<stored, stream, visible, shown, cover, pending, dirty, booted, failed, faults>>

Render ==
  /\ read.at = "client" /\ shown' = read.version
  /\ cover' = IF Numbered THEN read.mark ELSE NoMark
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
