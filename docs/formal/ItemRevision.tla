---------------------------- MODULE ItemRevision ----------------------------
EXTENDS Naturals

CONSTANTS Bound, UseHistory, FollowPrimary, ExcludeDrafts
VARIABLES high, head, primary, drafts, hidden, collision
vars == <<high, head, primary, drafts, hidden, collision>>

\* One logical item. Zero denotes no live head. Published revisions other
\* than the canonical head are superseded. Each capture is atomic.
Init ==
  /\ high = 0 /\ head = 0 /\ primary = 0
  /\ drafts = {} /\ hidden = {} /\ collision = FALSE

Capture(n) ==
  LET base == IF UseHistory THEN high ELSE head
  IN /\ high + n <= Bound
     /\ collision' = (base < high)
     /\ high' = high + n
     /\ head' = base + n
     /\ primary' = IF FollowPrimary THEN base + n ELSE base + 1
     /\ UNCHANGED <<drafts, hidden>>

\* A draft can reserve a number above an existing live head.
AddDraft ==
  /\ high < Bound /\ high' = high + 1
  /\ drafts' = drafts \cup {high + 1}
  /\ UNCHANGED <<head, primary, hidden, collision>>

Withdraw(asDraft) ==
  /\ head # 0 /\ head' = 0
  /\ drafts' = IF asDraft THEN drafts \cup {head} ELSE drafts
  /\ hidden' = IF asDraft THEN hidden ELSE hidden \cup {head}
  /\ UNCHANGED <<high, primary, collision>>

Next == (\E n \in {1, 2} : Capture(n)) \/ AddDraft \/ (\E d \in BOOLEAN : Withdraw(d))
Spec == Init /\ [][Next]_vars

FreshNumber == ~collision
PrimaryIsLive == head # 0 => (primary = head /\ head \notin (drafts \cup hidden))

\* Cutoffs are revision prefixes, with no physical deletion or clock skew.
Candidates(t) == ((1..t) \ hidden) \ (IF ExcludeDrafts THEN drafts ELSE {})
Latest(S) == {r \in S : \A s \in S : s <= r}
PublishedOnly == \A t \in 1..high :
  Latest(Candidates(t)) = Latest((1..t) \ (drafts \cup hidden))
=============================================================================
