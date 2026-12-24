# Bug-history properties

Each Studio invariant derived from historical bugs or TLA+ formal models (`IngestJob`,
`PurgeLifecycle`, `MemberAccess`, `Policy` and `Promotion`) is pinned by a deterministic seeded
property under `test/properties-hub.test.ts`. Running `bun test test/properties-hub.test.ts`
executes every property with fixed PRNG seeds (`samples(seed)`) in ~1.6 s.

## Mutation-verified properties

Every newly added or updated property was tested against a targeted temporary mutation in `src/`
that reintroduces the failure mode, verified to fail (`CAUGHT_BY_PROPERTY`), and restored byte for
byte afterwards.

| Bug / Model Invariant | Property (`test/properties-hub.test.ts`) | Temporary Mutation Checked | Fails without fix |
| --- | --- | --- | --- |
| Partial panel response mistaken for complete event coverage (`0.7.1`) | `a panel covers exactly the events included by every successful read` | Start from 0 and accumulate `Math.max` in `loadSnapshot` | yes |
| Scope policy read/owner filtering across implicit and explicit scopes (`0.4.0`) | `policy lists agree with independent reads, including implicit and owner-only scopes` | — | covered in 0.4.0 |
| Fact promotion atomicity & orphan reconciliation across concurrent reviews (`0.4.0`) | `a fact has one decision, even before note resolves` / `a lost note acknowledgement cannot leave two live memories after retry` / `an owner can explicitly recover interrupted reviews before or after note commit` | — | covered in 0.4.0 |
| Foreign vs nonexistent reference indistinguishability (`0.3.3`) | `HN-01/02/03: foreign and missing references yield the same result` | — | covered in 0.3.3 |
| Passive credential check never extends idle TTL (`0.3.3`) | `SEC-03: passive checks never extend either expiry deadline` | — | covered in 0.3.3 |
| Oversized/deeply nested SPDX parser caps (`0.3.3`) | `F-01: oversized SPDX expressions never imply a license` | — | covered in 0.3.3 |
| Capture revision monotonicity across drafts/hidden rows (`0.5.0`) | `capture advances beyond every reserved revision but supersedes only a live head` / `the primary item stays canonical across repeated kinds in one capture` / `as-of search skips drafts and retains the last published revision` | — | covered in 0.5.0 |
| Historical Git commit citations (`0.6.0`) | `historical Git citations identify the matching item revision` | — | covered in 0.6.0 |
| `IngestJob` cancel-before-commit race guard (`0.7.0`) | `IngestJobRunner preserves monotonic cancellation and slot release under mid-flight cancel races` | Ignore `completed.changes` when the job completes in `src/connectors/runner.ts` | yes |
| `PurgeLifecycle` `wal_scrub` advancement strictly after `VACUUM` + truncate (`0.7.0`) | `PurgeLifecycle runs VACUUM and walCheckpointTruncate strictly before advancing wal_scrub.scrubbed` | Advance `wal_scrub.scrubbed` before checking `walCheckpointTruncate()` in `src/db/hub.ts` | yes |
| `MemberAccess` host/origin token boundary & directory grant isolation (`0.7.0`) | `MemberAccess enforces loopback vs public token rules and exact OrgDirectory grant isolation` | Relax `isTokenAllowedOnHost` regex in `src/ui/session-handoff.js` | yes |
| `opId` conflict detection across all request fields (`0.6.0` / `0.7.0`) | `opId request-hash detects any altered capture field while replaying equivalent retries idempotently` | Omit `req.tags` from `requestHash` in `src/connectors/runner.ts` | yes |
| `DocumentWorkflow` monotonic revisions, draft isolation & stale-base refusal (`0.8.0`) | `DocumentWorkflow: living doc revisions stay monotonic, drafts never surface in search, and stale publishes refuse unless forced` | Disable stale-base guard in `publishDocumentDraft` (`src/db/hub.ts`) | yes |
| `SitePreferences` query > storage > browser precedence (`0.9.0`) | `SitePreferences keeps query > storage > browser precedence` | Read storage before the query in `site/assets/boot.js`; ignore storage, or take only the first language, in `src/ui/theme-init.js` | yes |
| `SiteSimulator` SSRF/SPDX/draft isolation, agent scope boundaries & owner-only actions (`0.9.0`) | `SiteSimulator enforces SSRF, SPDX, draft isolation, scope boundaries, and owner-only actions` | Remove `if (rec.status === "draft") return false;` in `visibleSimRecords` (`src/site/logic.ts`) | yes |
| Live updates lost after a drop, an error or a split frame (`0.11.0`) | `LiveStream: the page learns the last event number across drops, errors and split frames` | Skip the snapshot number in `src/ui/live-stream.ts` | yes |
| Event numbers of two server runs compared with each other (`0.11.0`) | `a panel covers exactly the events included by every successful read` | Ignore `run` in `loadSnapshot` | yes |
| A stream request that never gets an answer (`0.11.0`) | `LiveStream: a server that never answers is asked again, and close leaves no timer` | Remove the time limit from `open`; leave the retry timer on `close` | yes |

## Audit regressions

`test/regressions-0.11.test.ts` holds one test for each server, connector and command defect that
the 0.11.0 audit found. All ten failed on the code before the fixes.

## Browser regressions

These need a real page, so `scripts/measure-ui.mjs` holds them. Each one failed with the defect
planted back.

| Bug (`0.11.0`) | Flow |
| --- | --- |
| A write before the subscription, during a drop, or by another process never reaches the page | `live` |
| A read from before a restart hides newer data | `live` |
| The overview shows old data after a capture in another area | `console` |
| Two submits store two captures | `interaction` |
| An action or a read that waited for its code runs in the next session, or leaves a button blocked there | `token` |
| Text typed after a submit is sent instead of what was submitted | `late` |
| An older search replaces the results of a newer one | `late` |
| An incomplete purge is reported as done, or results keep quoting the purged reference | `late` |
| Reuse counts stay old after a search | `late` |
| A fixed text stays in Portuguese, or an area overflows in English | `english` |
| An agent's page hears that someone wrote in a scope it cannot read, or misses such a write when an area opens | `agent`, and the stream check in `test/http-security.test.ts` |
| A token revoked during sign-in leaves a session open without updates | `token` |
| An owner token leaves the browser off loopback, or a link signs a reader in | `token` |
| A page that arrives in pieces moves | `partial pages` |
