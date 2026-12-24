# Studio state transitions

## What was checked

Run [EveryState](https://github.com/mattzcarey/everystate) 0.4.14 from the repository root.
Each normal config must exit 0. Negative controls must exit 12 for an invariant or 13 for an action property.

```sh
for model in FactReview PanelRefresh ItemRevision IngestJob PurgeLifecycle OneUse MemberAccess SnapshotCoverage DocumentWorkflow SitePreferences SiteSimulator LiveStream; do
  file="docs/formal/$model"
  everystate -workers 1 -config "$file.cfg" "$file.tla" || exit 1
  for control in "$file"-*.cfg; do
    result=0
    everystate -workers 1 -config "$control" "$file.tla" || result=$?
    expected=12
    case "$control" in
      docs/formal/SnapshotCoverage-stale.cfg|docs/formal/SitePreferences-retroactive-clear.cfg|docs/formal/SiteSimulator-agent-promote.cfg|docs/formal/LiveStream-old-count.cfg|docs/formal/LiveStream-member-numbered.cfg) expected=13 ;;
    esac
    test "$result" = "$expected" || exit 1
  done
done
everystate -workers 1 -config docs/formal/LiveStreamMember.cfg docs/formal/LiveStream.tla || exit 1
env -u NODE_OPTIONS bun test test/properties-hub.test.ts
```

| TLA+ model | Bound | Generated / distinct | Depth | Counterexample with guard removed |
| --- | --- | ---: | ---: | --- |
| FactReview | One fact, two reviewers, unacknowledged commit, recovery, source hiding | 27 / 16 | 5 | Start A → start B leaves both promotions running |
| PanelRefresh | One resource, two successive sessions, one late request, success or failure | 127 / 36 | 8 | Refresh → replace session → finish old request displays old data |
| SnapshotCoverage | Two resources, two event numbers, a current submission and one late completion | 217 / 84 | 8 | A newer response suppresses the other read (`ExactReads`). An old completion releases a new session’s mutation (`NoForeignFinish`). |
| ItemRevision | One logical item, five revisions, one or two occurrences per capture | 775 / 543 | 11 | Reserve draft → capture reuses its number. Two occurrences leave the primary on the first. A historical query returns a draft. |
| IngestJob | One ingest job, cancel race, pause/input-required, abort cleanup, rate-limit slot | 19 / 10 | 4 | Cancel while worker extracts → late worker commits artifact over cancelled job (`CancelledIsFinal`) |
| PurgeLifecycle | One artifact purge lifecycle: plan, redact, delete, shred, VACUUM+truncate, wal_scrub | 22 / 12 | 7 | Shred before SQLite delete (`DeleteBeforeShred`); advance `wal_scrub.scrubbed` before `[0,0,0]` WAL truncate (`ScrubAfterTruncate`) |
| OneUse | One grant, two competing requests and expiry before or after a claim | 7 / 6 | 4 | Deferring consumption until completion allows a second claim before the first finishes (`SingleUse`, exit 12). |
| MemberAccess | Active/disabled/removed member lifecycle, bearer token, legacy ticket, grant, in-flight job refresh | 132 / 32 | 8 | Disable/remove without dropping credentials (`DisabledOrRemovedHasNoCreds`); commit without re-checking member/grant (`NoCommitAfterRevoke`) |
| DocumentWorkflow | One living document path, direct puts, draft proposals, owner publish/discard, forward rollback | 48 / 31 | 6 | Draft visible in search (`DraftNeverInSearch`); double publish (`NoDoublePublish`); stale-base publish (`NoSilentStaleOverwrite`) |
| SitePreferences | Two-state theme pin vs OS shifts + query > storage > browser language precedence (`src/site/logic.ts`, `site/assets/boot.js`, `src/ui/theme-init.js`) | 540 / 108 | 3 | Buggy OS handler clears explicit pin (`NoUnexpectedClear`, exit 13); click desyncs `htmlLang` from query/storage (`LangMatchesPrecedence`, exit 12) |
| SiteSimulator | Client-side second-brain simulator capture, draft isolation, agent scope boundary & owner-only actions (`src/site/logic.ts`) | 204 / 40 | 6 | Agent promotes candidate (`NoAgentPromote`, exit 13); draft leaks into keyword search (`DraftNeverInSearch`, exit 12) |
| LiveStream | One resource, three writes, two faults: a dropped stream, a failed read, or a restart that counts from one again while an old answer is still on its way | 579,577 / 138,787 | 21 | Ignore the snapshot number, or compare numbers of two runs: the page stays stale (`NoLostUpdate`). Trust the last number while disconnected: an area opens without asking (`OfflineShowReads`, exit 13) |
| LiveStream, not the owner | The same page for an agent or a member, who is not told about writes of unknown scope | 1,053,806 / 234,524 | 20 | Give its reads a number: an area opens without asking (`OpenReads`, exit 13) |

[TLA-ts](https://tla-ts.com/llms.txt) 0.0.21 is a second, independent checker. It gave the same
verdict for all 12 models and their controls. It also explored the TypeScript of the theme toggle
(14 states), the guide's simulator (24) and the diff (225) without a violation, and found each of
three defects planted there. It is not a project dependency.

The console stores each resource’s lowest response sequence when its loader succeeds.
For event 2, a badge response at 2 and an inbox at 1 require only the inbox again.
The model follows the dispatch decision. The seeded property separately checks how
multiple responses become one sequence, including a rejected read. Browser checks
exercise a second writer after the first inbox response and before the badge response.

These are exhaustive safety checks of the finite models. They do not prove liveness, TypeScript
conformance, or correctness during process crashes, recovery, database corruption or network failure.
LiveStream does cover dropped connections, failed reads, server restarts and answers that arrive
from an earlier run.
The panel model counts shared navigation badges as visible. The fact model abstracts orphan
redaction as one atomic recovery step and ends before physical deletion.
The other flows below have implementation checks or tests only.

## One-use grants

`OneUse` counts successful claims, even if the caller never receives a response.
Removing a launch code before the redirect is the claim. For a purge the claim
is the transaction that both reserves the ledger entry and hides the source.
Expiry can stop a new claim while an earlier operation finishes. The model
abstracts the deadline and assumes the caller has already passed authorization.

`bun test test/one-use.test.ts` races requests for five launch codes, then uses
two SQLite connections to submit the same purge confirmation at the first
commit. Only one request per code may redirect and only one erasure may be
recorded. The delayed-consumption control reproduces the gap between reserving
an erasure and hiding its source in separate commits.

The same abstraction covers the legacy attachment ticket. Studio 0.12 removed
ticket issuance and redemption, so only the two current grants have runtime
checks here. Downloads use ordinary authenticated requests.

## Capture and historical search

The latest allocated revision and the current published head can differ. A draft or a
soft-deleted row still occupies its revision number. Within the immediate transaction,
`ingestExtractedArtifact` reads both values, supersedes the live canonical row if present,
and inserts the next revision. The first kind in a capture is primary. When that kind
occurs again, the primary pointer follows its last occurrence.

| Event | State after the event | Safety condition |
| --- | --- | --- |
| Capture a kind | New canonical head, previous live head superseded | Allocate above every retained revision. Only a live head becomes the predecessor. |
| Add a draft | Number reserved, current head unchanged | A draft cannot appear in a historical result. |
| Withdraw a head | Head hidden or moved to draft | The next capture can proceed even without a live predecessor. |
| Read at a cutoff | No change | Choose the highest eligible published revision at or before the cutoff. |

The model treats cutoffs as revision prefixes and withdrawals as changes to stored rows.
It excludes clock skew, physical deletion, scope checks and scoring. The three seeded
regressions in `test/properties-hub.test.ts` reproduced the failures in SQLite before the
fix. They exercise withdrawal through SQL, capture through two hubs, and reads through
zoom and historical search. The controls `-unguarded`, `-first` and `-draft` violate
`FreshNumber`, `PrimaryIsLive` and `PublishedOnly`, respectively.

## Recover an interrupted fact review

A decision returns HTTP 409 while another reviewer is promoting the fact or after the fact
has been decided. Refresh an already decided fact. For an active promotion, wait for it to
finish. A server restart alone cannot tell a crashed reviewer from a second live writer.

After a confirmed crash, stop other writers to this database and use a single Studio instance.
An owner can call `hub.resumePartialPurges(owner)` to recover promotions and purges together.
The owner HTTP endpoint `POST /api/purge/resume` also resumes unfinished purges across the
owner's scopes. Use it only when that broader recovery is intended. `remainingPartial` includes orphan memories that still need redaction.

An error before commit allows immediate retry. A lost acknowledgement after commit keeps
the reservation. If no note committed before a crash, recovery releases the reservation.
If the note committed without a
bridge, recovery redacts the orphan. Refresh the candidate and retry the decision if it is
still proposed. Each approval reservation has its own operation ID because an operation whose
note was redacted cannot be used again. Purge and backup replay retain the actual operation
references for both earlier and newer bridges. The HTTP regression in
`test/properties-hub.test.ts` checks both crash boundaries and the next purge.

## Where state changes

| Flow | Transitions | Invariant and implementation |
| --- | --- | --- |
| Fact review | Proposed → promoting → accepted, proposed → rejected, failed note → proposed | `reviewable` checks the owner first. Under an immediate transaction, `requireOpenReview` permits only a proposed fact without a running promotion. The existing ledger reserves it across the asynchronous note. A second decision returns HTTP 409. A hidden source leads to compensation instead of a bridge. |
| Promotion recovery | Running → done, pending compensation → done or failed | `settlePromotions` identifies orphan notes by operation ID and retries redaction. Hubs in the same JS runtime share active promotion UUIDs. Recovery assumes absent UUIDs are interrupted operations. Do not run recovery in a second process while a writer is active. |
| Erasure | Plan → claimed and hidden → unindexed → envelope shredded → WAL purged → `wal_scrub.scrubbed` updated, or partial / failed → resume | `planPurge`, `executePurge`, `resumePartialPurges`, `replayErasures` in `src/db/purge.ts` consume the plan once, only shred after SQLite delete, and only advance `wal_scrub.scrubbed` after `VACUUM` + `walCheckpointTruncate` returns `[0,0,0]`. |
| Ingestion | Queued → working → completed, input required, failed or cancelled (final) | `src/connectors/runner.ts` coordinates slots and aborts, guards every state transition with `WHERE state = ...`, re-checks state/abort before commit, and refreshes member access before writing. |
| Ingest capacity | Available → reserved → executing → released, or reserved → cancelled and released | `releaseJobSlot` removes the reservation before decrementing counters. Cancelling a running extraction holds its slot until cleanup. |
| Evidence | Draft → canonical → superseded, or soft-hidden → removed | `ingestExtractedArtifact` and `src/db/schema.sql` retain revision identity. Search filters scope, revision, time, freshness and license before scoring. A citation uses the commit on the matched item. Frozen evaluation queries use the persisted first revision as their time reference. |
| Source freshness | Fresh → stale, superseded, unreachable or archived-only. Recheck or recapture can restore freshness | `src/connectors/github.ts` and `artifact` store freshness separately from revision status. |
| Dossiers | Compiled → stale → recompiled | `src/db/dossiers.ts` derives freshness from the current revisions and records when a cited source was purged. |
| Claims | Cited → stale or removed | `citedArtifact` checks the scope, revision and passage of each citation. Purging a source removes claims that cite it. |
| Matrices | Current → stale → replaced | `upsertComparisonMatrix` requires every verified cell to cite an item and a passage belonging to its source. |
| Scope policies | Implicit defaults → explicit policy → updated policy | `readScopePolicies` resolves each requested scope in order, including unstored defaults. List results are the sorted union of readable and owned scopes. |
| Directory | Active ↔ disabled, grants added, replaced or removed | `src/org/directory.ts` records a generation and event per mutation. Derived members own no scopes. |
| Member lifetime | Issued → active → idle-expired, absolute-expired or revoked | At either deadline the member token is inactive. Passive stream checks never renew the idle deadline. |
| Temporary grants | Issued → consumed or expired | Launch codes and purge confirmations are consumed at the claim step. See `OneUse`. |
| Capture envelopes | Sealed → committed or discarded on rollback → shredded on purge | `ingestExtractedArtifact` tracks newly created envelope IDs so rollback only shreds files from that failed transaction. |
| Stream, server | Subscribe → revalidate and publish → close | `src/server/sse.ts` refreshes revocable clients and drops unresolved clients before delivery. A change of unknown scope calls `announce()`, which only the owner hears. The global number goes to the owner alone. Other streams number their own frames, and their reads carry no number. |
| Stream, page | Connecting → live → waiting → connecting, or refused | `src/ui/live-stream.ts` retries with backoff and treats 45 s of silence as a dead connection. A refused token ends the session, also during sign-in. |
| MCP input | Accumulating → dispatch or discard until newline → resume, EOF → drain | `src/mcp/stdio.ts` bounds frames and tracks outstanding requests. Notifications have no response. |
| UI | Disconnected → connecting → connected. Session change invalidates readers and clears views | `src/ui/app.js` uses a session epoch and abort controllers. Each resource goes idle → loading → dirty if another refresh arrives. Success or failure runs the queued read if the session is still current. An area is read again only when its last read is older than the last event number. An action that waits for its code is dropped if the session changes. The visible panel owns its badge during refresh. |
| Evaluation | Select visible sources → compare citations | The `kb_evaluate` prompt in `src/mcp/dispatcher.ts` uses at most five recent sources. The client evaluates them without creating a test corpus. |
| Living documents | Draft → published or discarded, rollback → new revision | `src/db/documents.ts` manages revision checks, draft limits and the canonical head. Drafts stay out of search. |

## Read performance

Run `env -u NODE_OPTIONS bun docs/formal/bench-read.ts` against each revision, using the same
script. It creates an isolated synthetic database and checks result counts and repeatability.
Only the public list calls are timed. Each row uses five warm-ups and 21 measured calls.
The reference used Bun 1.4.6 canary on a shared host. Tail latency varied materially under load.

| Workload | Baseline median / p95 (ms) | Batched median / p95 (ms) | Prepared statements |
| --- | ---: | ---: | ---: |
| 1 dossier and matrix | 0.518 / 0.891 | 0.179 / 0.539 | 12 → 3 |
| 100 of each | 108.177 / 433.814 | 3.475 / 7.171 | 1,002 → 3 |
| 300 of each | 116.890 / 203.281 | 16.012 / 138.459 | 3,002 → 3 |
| 1 implicit policy | 0.027 / 0.216 | 0.015 / 0.063 | 2 → 1 |
| 100 implicit policies | 2.236 / 43.570 | 0.064 / 0.176 | 101 → 1 |
| 1,000 implicit policies | 41.189 / 381.605 | 0.377 / 8.786 | 1,001 → 1 |

The first comparison batches dossiers (six single-source claims, 1 KiB body each) and
matrices (three verified cells each). The second batches scope resolution and removes a
redundant scan of the policy table. Statement counts follow the code paths. Indexed child
lookups still run inside SQLite. The gains apply to these workloads only.
