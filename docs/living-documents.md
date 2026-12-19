# Living Documents, Diffs, Drafts & Markdown Sync

Relembra Studio `v0.8.1` supports versioned living documents directly inside SQLite + the AES-256-GCM vault without requiring an external Git repository.

## Concepts

- **Stable document path (`docPath`):** NFC-normalized relative POSIX path (e.g. `editorial/newsletter.md`), stored under canonical key `doc:<path>` with single canonical `project_doc` head regardless of ingest modality (`local_doc` or `agent_note`). Rejects empty strings, `> 240` chars, leading/trailing/double `/`, `\`, `:`, `.`, `..`, `.git`, and control/invisible characters (`src/docs/path.ts`). Prefix filters use case-sensitive `substr`.
- **Optimistic concurrency (`expectedRevision`):** passing `expectedRevision` on `put`, `propose`, `publish`, or `rollback` rejects stale writers with `OpConflictError` (HTTP `409`). Non-integer/negative values are rejected (`400` / `RangeError`); `asDraft` must be boolean and `docPath` must be a string.
- **Revision history & bounded diff:** every canonical edit appends an immutable revision (`item.revision`) and marks the prior live head `superseded_branch`. Publish and rollback share `commitCanonicalRevision` with pre-seal `(principal_id, op_id)` conflict checks. Line-based unified diffs (`src/docs/diff.ts`) cap inputs at `MAX_DIFF_LINES = 4_000` (`MAX_LCS_CELLS = 1_600_000`) to prevent CWE-400/OOM.
- **PR-style draft workflow:** agents and company members with `write` access can propose drafts (`branch_status = 'draft'`, capped at `20` open drafts per document and `100` per scope, with precomputed `addedLines`/`removedLines`). Drafts store **zero `span` rows**, keeping `span_fts`, live `search()`, and `asOf` queries completely free of unapproved text. Only the human scope owner can publish (merge) or roll back; authors and scope owners can discard open drafts. Discarding the last draft of an orphan rev-0 artifact hard-deletes the artifact, shreds its vault envelope post-commit, and writes an `audit_read` `shred` row plus `draft_orphan_discarded` security event with zero content/canary (non-orphan discards record `draft_discarded`); retired drafts remain visible as metadata-only (`text: null`, `draftState`) in history. Stale-base publishes fail closed unless `force: true` is explicitly passed.
- **Forward rollback:** `rollback` accepts `doc:*` artifacts only, restores an older revision as a new forward canonical revision preserving target title and `trust`, keeps history append-only, and fires SQL `auto-stale` triggers on dependent dossiers and matrices.
- **Portable Markdown sync (CLI-only):** `export --out <dir>` paginates past `500` documents, creates/tightens directories with mode `0700` and files with mode `0600`, records an `audit_read` `export` entry (counts only) for every exported scope, encodes scopes and dossier slugs as collision-safe single POSIX segments, validates NFC + uppercase/lowercase (`ß`/`ss`, `σ`/`ς`) and file/directory conflicts before creating `manifest.json`, and refuses symlinks (including dangling `--out` symlinks). `import-dir <dir>` imports `.md`/`.txt` files idempotently by post-redaction SHA-256 with `expectedRevision` and random `opId` (so transient failures never block retries), verifying the live head hash/revision after each write and skipping unchanged files, symlinks, dot-dirs, and `.git`.

## Surfaces

| Surface | Capabilities |
| --- | --- |
| CLI | `add --path/--expected-rev/--draft`, `doc list\|put\|history\|diff\|propose\|drafts\|publish\|discard\|rollback`, `export`, `import-dir`, `supersede` |
| HTTP | `GET /api/docs`, `GET /api/artifacts/:id/revisions`, `GET /api/artifacts/:id/diff`, `POST /api/artifacts/:id/rollback`, `GET/POST /api/drafts`, `POST /api/drafts/:itemId/publish\|discard`, `POST /api/relembra/supersede`, extended `POST /api/ingest`, `GET /api/overview`, `GET /api/inbox` |
| MCP (`16` tools) | `kb_doc` (`list`, `put`, `history`, `diff`, `propose_draft`, `list_drafts`, `publish_draft`, `discard_draft`, `rollback`), `supersede`, and `kb_ingest` (`docPath`, `expectedRevision`) |
| Web UI | `#ingest-doc-path`, `#ingest-as-draft`, `#drafts-stage` table, lazy-loaded `/doc-inspector.js` + `/doc-inspector.css` inside `#zoom-dialog` |

See [state transitions](formal/README.md) for the bounded `DocumentWorkflow` TLA+ model and [bug properties](bug-properties.md) for the mutation-verified seeded property.
