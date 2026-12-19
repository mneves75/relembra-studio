---- MODULE SitePreferences ----
(* Bounded model of site language and two-state theme preferences. *)
EXTENDS Naturals

CONSTANTS NONE

VARIABLES storedTheme, systemTheme, metaTheme, queryLang, storedLang, browserLang, htmlLang

vars == <<storedTheme, systemTheme, metaTheme, queryLang, storedLang, browserLang, htmlLang>>

ResolveLang(q, s, b) ==
  IF q # NONE THEN q
  ELSE IF s # NONE THEN s
  ELSE b

Init ==
  /\ storedTheme = NONE
  /\ systemTheme \in {"light", "dark"}
  /\ metaTheme = "light dark"
  /\ queryLang \in {NONE, "pt-BR", "en"}
  /\ storedLang \in {NONE, "pt-BR", "en"}
  /\ browserLang \in {"pt-BR", "en"}
  /\ htmlLang = ResolveLang(queryLang, storedLang, browserLang)

EffectiveTheme == IF storedTheme = NONE THEN systemTheme ELSE storedTheme

ToggleTheme ==
  LET target == IF EffectiveTheme = "dark" THEN "light" ELSE "dark"
      nextStored == IF target = systemTheme THEN NONE ELSE target
  IN /\ storedTheme' = nextStored
     /\ metaTheme' = IF nextStored = NONE THEN "light dark" ELSE nextStored
     /\ UNCHANGED <<systemTheme, queryLang, storedLang, browserLang, htmlLang>>

OsThemeChange ==
  /\ systemTheme' = IF systemTheme = "dark" THEN "light" ELSE "dark"
  /\ UNCHANGED <<storedTheme, metaTheme, queryLang, storedLang, browserLang, htmlLang>>

UserSelectLang(l) ==
  /\ l \in {"pt-BR", "en"}
  /\ storedLang' = l
  /\ queryLang' = l
  /\ htmlLang' = l
  /\ UNCHANGED <<storedTheme, systemTheme, metaTheme, browserLang>>

CrossTabSyncLang ==
  /\ storedLang # NONE
  /\ htmlLang' = storedLang
  /\ queryLang' = storedLang
  /\ UNCHANGED <<storedTheme, systemTheme, metaTheme, storedLang, browserLang>>

Next ==
  \/ ToggleTheme
  \/ OsThemeChange
  \/ \E l \in {"pt-BR", "en"} : UserSelectLang(l)
  \/ CrossTabSyncLang

MetaMatchesStored ==
  metaTheme = IF storedTheme = NONE THEN "light dark" ELSE storedTheme

ExplicitPinSurvivesOsChange ==
  (storedTheme \in {"light", "dark"}) => (metaTheme = storedTheme)

LangMatchesPrecedence ==
  htmlLang = ResolveLang(queryLang, storedLang, browserLang)

(* Negative control 1: buggy OS handler clears storedTheme when OS flips to match. *)
OsThemeChangeBuggy ==
  LET nextOs == IF systemTheme = "dark" THEN "light" ELSE "dark"
      nextStored == IF storedTheme = nextOs THEN NONE ELSE storedTheme
  IN /\ systemTheme' = nextOs
     /\ storedTheme' = nextStored
     /\ metaTheme' = IF nextStored = NONE THEN "light dark" ELSE nextStored
     /\ UNCHANGED <<queryLang, storedLang, browserLang, htmlLang>>

NextBuggyClear ==
  \/ ToggleTheme
  \/ OsThemeChangeBuggy
  \/ \E l \in {"pt-BR", "en"} : UserSelectLang(l)

NoUnexpectedClearAction ==
  (storedTheme \in {"light", "dark"}) => (storedTheme' \in {"light", "dark"} \/ systemTheme' = systemTheme)

NoUnexpectedClear ==
  [][NoUnexpectedClearAction]_vars

(* Negative control 2: user click changes htmlLang without updating query/storage. *)
UserSelectLangDesync ==
  /\ htmlLang' = IF htmlLang = "en" THEN "pt-BR" ELSE "en"
  /\ UNCHANGED <<storedTheme, systemTheme, metaTheme, queryLang, storedLang, browserLang>>

NextBuggyLang ==
  \/ ToggleTheme
  \/ OsThemeChange
  \/ UserSelectLangDesync

Spec == Init /\ [][Next]_vars
SpecBuggyClear == Init /\ [][NextBuggyClear]_vars
SpecBuggyLang == Init /\ [][NextBuggyLang]_vars
====
