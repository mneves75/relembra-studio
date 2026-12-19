--------------------------- MODULE DocumentWorkflow ---------------------------
EXTENDS Naturals

CONSTANTS Bound, AllowDraftInSearch, AllowDoublePublish, AllowStalePublish
VARIABLES high, head, draftBase, draftState, published, searchSeesDraft, collision, staleOverwrite, doublePublished
vars == <<high, head, draftBase, draftState, published, searchSeesDraft, collision, staleOverwrite, doublePublished>>

\* Models one living document path across direct puts, draft proposals, owner publishes,
\* discards, forward rollbacks, and live search reads.
Init ==
  /\ high = 0
  /\ head = 0
  /\ draftBase = 0
  /\ draftState = "none"
  /\ published = {}
  /\ searchSeesDraft = FALSE
  /\ collision = FALSE
  /\ staleOverwrite = FALSE
  /\ doublePublished = FALSE

DirectPut ==
  /\ high < Bound
  /\ high' = high + 1
  /\ head' = high + 1
  /\ published' = published \cup {high + 1}
  /\ UNCHANGED <<draftBase, draftState, searchSeesDraft, collision, staleOverwrite, doublePublished>>

ProposeDraft ==
  /\ draftState = "none"
  /\ high < Bound
  /\ high' = high + 1
  /\ draftBase' = head
  /\ draftState' = "open"
  /\ searchSeesDraft' = IF AllowDraftInSearch THEN TRUE ELSE searchSeesDraft
  /\ UNCHANGED <<head, published, collision, staleOverwrite, doublePublished>>

PublishDraft ==
  /\ draftState \in {"open", "published"}
  /\ IF draftState = "published"
     THEN /\ AllowDoublePublish
          /\ doublePublished' = TRUE
          /\ high' = high
          /\ head' = head
          /\ published' = published
          /\ staleOverwrite' = staleOverwrite
          /\ draftState' = "published"
          /\ UNCHANGED <<draftBase, searchSeesDraft, collision>>
     ELSE /\ high < Bound
          /\ (draftBase = head \/ AllowStalePublish)
          /\ staleOverwrite' = (draftBase # head)
          /\ high' = high + 1
          /\ head' = high + 1
          /\ published' = published \cup {high + 1}
          /\ draftState' = "published"
          /\ UNCHANGED <<draftBase, searchSeesDraft, collision, doublePublished>>

DiscardDraft ==
  /\ draftState = "open"
  /\ draftState' = "discarded"
  /\ UNCHANGED <<high, head, draftBase, published, searchSeesDraft, collision, staleOverwrite, doublePublished>>

Rollback ==
  /\ head > 0
  /\ high < Bound
  /\ \E target \in published :
       /\ target # head
       /\ high' = high + 1
       /\ head' = high + 1
       /\ published' = published \cup {high + 1}
       /\ UNCHANGED <<draftBase, draftState, searchSeesDraft, collision, staleOverwrite, doublePublished>>

Next == DirectPut \/ ProposeDraft \/ PublishDraft \/ DiscardDraft \/ Rollback
Spec == Init /\ [][Next]_vars

FreshRevisionNumbers == ~collision /\ head <= high
DraftNeverInSearch == ~searchSeesDraft
NoDoublePublish == ~doublePublished
NoSilentStaleOverwrite == ~staleOverwrite
PublishedHeadMonotonic == head = 0 \/ head \in published
=============================================================================
