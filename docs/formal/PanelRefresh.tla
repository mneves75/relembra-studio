---------------------------- MODULE PanelRefresh ----------------------------
EXTENDS Naturals
CONSTANT CheckEpoch
VARIABLES epoch, loading, dirty, stale, displayed, visible
vars == <<epoch, loading, dirty, stale, displayed, visible>>

\* One resource, two successive sessions, at most one old request.
\* visible means needed by the active panel or a shared navigation badge.
Init ==
  /\ epoch = 1 /\ displayed = 0 /\ visible = TRUE
  /\ loading = FALSE /\ dirty = FALSE /\ stale = FALSE

Refresh ==
  /\ visible
  /\ loading' = TRUE /\ dirty' = loading
  /\ UNCHANGED <<epoch, stale, displayed, visible>>

Finish(success) ==
  /\ loading
  /\ displayed' = IF success THEN epoch ELSE displayed
  /\ loading' = dirty
  /\ dirty' = FALSE
  /\ UNCHANGED <<epoch, stale, visible>>

Hide ==
  /\ visible /\ visible' = FALSE
  /\ UNCHANGED <<epoch, loading, dirty, stale, displayed>>

Show ==
  /\ ~visible /\ visible' = TRUE
  /\ loading' = TRUE /\ dirty' = loading
  /\ UNCHANGED <<epoch, stale, displayed>>

ReplaceSession ==
  /\ epoch = 1 /\ epoch' = 2
  /\ stale' = loading /\ displayed' = 0
  /\ loading' = FALSE /\ dirty' = FALSE
  /\ UNCHANGED visible

FinishOld ==
  /\ stale /\ stale' = FALSE
  /\ displayed' = IF CheckEpoch THEN displayed ELSE 1
  /\ UNCHANGED <<epoch, loading, dirty, visible>>

Next == Refresh \/ (\E ok \in BOOLEAN : Finish(ok)) \/ Hide \/ Show \/ ReplaceSession \/ FinishOld
Spec == Init /\ [][Next]_vars
NoOldResult == displayed = 0 \/ displayed = epoch
DirtyOnlyWhileLoading == dirty => loading
=============================================================================
