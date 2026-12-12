# Studio state transitions

## What was checked

Run [EveryState](https://github.com/mattzcarey/everystate) 0.4.9 from the repository root.
Each normal config must exit 0. Each negative control disables one guard and must exit 12.

```sh
for model in FactReview PanelRefresh; do
  file="docs/formal/$model"
  everystate -workers 1 -config "$file.cfg" "$file.tla" || exit 1
  result=0
  everystate -workers 1 -config "$file-unguarded.cfg" "$file.tla" || result=$?
  test "$result" = 12 || exit 1
done
env -u NODE_OPTIONS bun test test/properties-hub.test.ts
```

| TLA+ model | Bound | Generated / distinct | Depth | Counterexample with guard removed |
| --- | --- | ---: | ---: | --- |
| FactReview | One fact, two reviewers, unacknowledged commit, recovery, source hiding | 27 / 16 | 5 | Start A → start B leaves both promotions running |
| PanelRefresh | One resource, two successive sessions, one late request, success or failure | 127 / 36 | 8 | Refresh → replace session → finish old request displays old data |

These are exhaustive safety checks of the finite models. They do not prove liveness, TypeScript
conformance, or correctness during process crashes, recovery, database corruption or network failure.
The panel model counts shared navigation badges as visible. The fact model abstracts orphan
redaction as one atomic recovery step and ends before physical deletion.
The other flows below have implementation checks or tests only.

## Recover an interrupted fact review

A decision returns HTTP 409 while another reviewer is promoting the fact or after the fact
has been decided. Refresh an already decided fact. For an active promotion, wait for it to
finish. A server restart alone cannot tell a crashed reviewer from a second live writer.

After a confirmed crash, stop other writers to this database and use a single Studio instance.
An owner can call `StudioHub.reconcilePendingPromotions(owner)` for promotions alone.
The owner HTTP endpoint `POST /api/purge/resume` also resumes unfinished purges across the
owner's scopes. Use it only when that broader recovery is intended. Its counters cover purges.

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
| Fact review | Proposed → promoting → accepted, proposed → rejected, failed note → proposed | `StudioHub.ownedFact` checks the owner first. Under an immediate transaction, `requireOpenReview` permits only a proposed fact without a running promotion. The existing ledger reserves it across the asynchronous note. A second decision returns HTTP 409. A hidden source leads to compensation instead of a bridge. |
| Promotion recovery | Running → done, pending compensation → done or failed | `reconcilePendingPromotions` identifies orphan notes by operation ID and retries redaction. Hubs in the same JS runtime share active promotion UUIDs. Recovery assumes absent UUIDs are interrupted operations. Do not run recovery in a second process while a writer is active. |
| Erasure | Plan → claimed and hidden → unindexed → envelope shredded → WAL purged, or partial / failed → resume | `planPurge`, `executePurge`, `resumePartialPurges` in `src/db/hub.ts` check the owner, artifact and five-minute deadline, consume the plan once and verify the final checkpoint after writing the proof. |
| Ingestion | Queued → working → completed, input required, failed or cancelled | `src/connectors/runner.ts` coordinates slots and aborts. A repeated operation must agree with the original. A deferred write refreshes the member before commit. |
| Evidence | Draft → canonical → superseded, or soft-hidden → removed | `ingestExtractedArtifact` and `sql/schema.sql` retain revision identity. Search filters scope, revision, time, freshness and license before scoring. |
| Source freshness | Fresh → stale, superseded, unreachable or archived-only. Recheck or recapture can restore freshness | `src/connectors/github.ts` and `artifact` store freshness separately from revision status. |
| Dossiers | Rebuilding → fresh → stale or archived. Recompile starts rebuilding | Schema triggers require a supported claim with sources before publication. Source loss or supersession marks dependents stale. `readDossiers` preserves claim order and native floating-point confidence. |
| Matrices | Fresh → stale or archived. Replacement rebuilds cells | `comparison_cell` checks the source of verified cells. Missing values may lack both references. Lookup prefers exact IDs, then readable slugs. |
| Scope policies | Implicit defaults → explicit policy → updated policy | `readScopePolicies` resolves each requested scope in order, including unstored defaults. List results are the sorted union of readable and owned scopes. |
| Directory | Active → disabled, grants added, replaced or removed | `src/org/directory.ts` records a generation and event per mutation. Derived members own no scopes. |
| Member lifetime | Issued → active → idle-expired, absolute-expired or revoked | At either deadline the member token is inactive. Passive stream checks never renew the idle deadline. |
| Temporary grants | Issued → consumed or expired | Launch codes in `src/server/http.ts` and attachment tickets in `StudioHub` are one-use, with separate deadlines. |
| Stream | Subscribe → revalidate and publish → close | `src/server/sse.ts` refreshes revocable clients and drops unresolved clients before delivery. |
| MCP input | Accumulating → dispatch or discard until newline → resume, EOF → drain | `src/mcp/stdio.ts` bounds frames and tracks outstanding requests. Notifications have no response. |
| UI | Disconnected → connecting → connected. Session change invalidates readers and clears views | `src/ui/app.js` uses a session epoch and abort controllers. Each resource goes idle → loading → dirty if another refresh arrives. Success or failure runs the queued read if the session is still current. Hidden panels share the inbox and fact counters. |
| Evaluation | Started → results → finished | `src/eval/suite.ts`, `eval_run` and `eval_result` keep the corpus and per-question records tied to a run. |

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
