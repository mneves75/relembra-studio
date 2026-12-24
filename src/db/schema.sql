-- Relembra Studio library, schema 4. A new library runs this file once. An older one is rebuilt
-- on it by src/db/upgrade.ts, so both end up identical.
--
-- A row never repeats what its parent says (scope, artifact, revision), so the two cannot disagree.
-- What can be worked out from other rows, such as whether a dossier is stale, is a view and not a
-- column. relembra keeps its own tables in the same file; none of them is defined or touched here.

CREATE TABLE schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO schema_meta(key, value) VALUES ('schema_version', '4');

-- What the owner allows in a scope. A scope without a row has the defaults of src/db/governance.ts.
CREATE TABLE scope_policy (
  scope                  TEXT PRIMARY KEY,
  allow_external_fetch   INTEGER NOT NULL CHECK (allow_external_fetch IN (0,1)),
  clean_room_mode        TEXT NOT NULL CHECK (clean_room_mode IN ('strict_mit','standard','unrestricted')),
  default_freshness_days INTEGER NOT NULL CHECK (default_freshness_days >= 1),
  updated_at             INTEGER NOT NULL,
  CHECK (scope NOT LIKE 'client/%' OR allow_external_fetch = 0)
);

-- ------------------------------------------------------------------------------------ the library

-- One source: a page, a repository, a PDF, a video, a note or a living document.
CREATE TABLE artifact (
  id                  TEXT PRIMARY KEY,
  scope               TEXT NOT NULL,
  modality            TEXT NOT NULL
                      CHECK (modality IN ('web_article','link','pdf_paper','video','github_repo','local_doc','agent_note')),
  canonical_key       TEXT NOT NULL,
  canonical_url       TEXT,
  title               TEXT NOT NULL,
  author_or_channel   TEXT,
  published_at        INTEGER,
  first_ingested_at   INTEGER NOT NULL,
  last_fetched_at     INTEGER NOT NULL,
  last_checked_at     INTEGER NOT NULL,
  freshness_ttl_days  INTEGER NOT NULL CHECK (freshness_ttl_days >= 1),
  freshness_status    TEXT NOT NULL DEFAULT 'fresh'
                      CHECK (freshness_status IN ('fresh','stale','superseded','unreachable','archived_only')),
  http_etag           TEXT,
  http_last_modified  TEXT,
  file_sha256         TEXT, -- of a PDF as it was received, to notice a replaced file
  repo_full_name      TEXT,
  repo_default_branch TEXT,
  repo_commit_sha     TEXT,
  license_spdx        TEXT,
  clean_room_tier     TEXT NOT NULL
                      CHECK (clean_room_tier IN ('permissive','weak_copyleft','strong_copyleft','proprietary','unlicensed','unknown','owner_authored')),
  duration_ms         INTEGER CHECK (duration_ms >= 0),
  doi_or_arxiv        TEXT,
  trust               TEXT NOT NULL CHECK (trust IN ('untrusted','agent','owner')),
  current_item_id     TEXT REFERENCES item(id) ON DELETE SET NULL,
  used_at             INTEGER, -- last time a search, a brief, a dossier or a comparison used it
  deleted_at          INTEGER, -- hidden from every reader while a purge is erasing it
  CHECK (modality <> 'github_repo' OR repo_commit_sha IS NOT NULL),
  -- The licence decides the tier, whatever the caller declares. LGPL is excluded from plain GPL.
  CHECK (
    license_spdx IS NULL
    OR upper(trim(license_spdx)) LIKE '% OR %'
    OR clean_room_tier = 'strong_copyleft'
    OR NOT (
      upper(trim(license_spdx)) LIKE '%AGPL%'
      OR upper(trim(license_spdx)) LIKE '%SSPL%'
      OR upper(trim(license_spdx)) LIKE '%CC-BY-SA%'
      OR upper(trim(license_spdx)) LIKE '%OSL-%'
      OR (upper(trim(license_spdx)) LIKE '%GPL%' AND upper(trim(license_spdx)) NOT LIKE '%LGPL%')
    )
  ),
  CHECK (
    license_spdx IS NULL
    OR upper(trim(license_spdx)) LIKE '% OR %'
    OR clean_room_tier IN ('weak_copyleft','strong_copyleft')
    OR NOT (
      upper(trim(license_spdx)) LIKE '%LGPL%'
      OR upper(trim(license_spdx)) LIKE '%MPL%'
      OR upper(trim(license_spdx)) LIKE '%EPL%'
      OR upper(trim(license_spdx)) LIKE '%EUPL%'
    )
  ),
  CHECK (
    license_spdx IS NULL
    OR clean_room_tier IN ('unlicensed','proprietary','unknown')
    OR upper(trim(license_spdx)) NOT IN ('UNLICENSED','PROPRIETARY','NOASSERTION','NONE','')
  )
);
CREATE UNIQUE INDEX artifact_key ON artifact(scope, canonical_key) WHERE deleted_at IS NULL;
CREATE INDEX artifact_current_item ON artifact(current_item_id);

-- One revision of one kind of content. Revision numbers are never reused: a retired draft keeps
-- its own (docs/formal/ItemRevision.tla). Short columns come first so filters skip the long text.
CREATE TABLE item (
  seq             INTEGER PRIMARY KEY,
  id              TEXT NOT NULL UNIQUE,
  artifact_id     TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  revision        INTEGER NOT NULL CHECK (revision >= 1),
  branch_status   TEXT NOT NULL
                  CHECK (branch_status IN ('canonical','superseded_branch','draft','retired_draft')),
  ingested_at     INTEGER NOT NULL,
  clean_room_tier TEXT NOT NULL
                  CHECK (clean_room_tier IN ('permissive','weak_copyleft','strong_copyleft','proprietary','unlicensed','unknown','owner_authored')),
  license_spdx    TEXT,
  trust           TEXT NOT NULL CHECK (trust IN ('untrusted','agent','owner')),
  supersedes_id   TEXT,
  envelope_id     TEXT, -- the sealed original: <vault>/envelopes/<envelope_id>.env
  author_raw      TEXT,
  git_commit_sha  TEXT,
  title           TEXT NOT NULL,
  text_hash       TEXT NOT NULL,
  text            TEXT NOT NULL,
  metadata_json   TEXT,
  UNIQUE (artifact_id, kind, revision)
);
CREATE UNIQUE INDEX item_head ON item(artifact_id, kind) WHERE branch_status = 'canonical';
CREATE INDEX item_open_draft ON item(artifact_id) WHERE branch_status = 'draft';

CREATE TRIGGER item_content_is_final
BEFORE UPDATE OF seq, id, artifact_id, kind, revision, ingested_at, clean_room_tier, license_spdx,
  trust, title, text_hash, text ON item
BEGIN
  SELECT RAISE(ABORT, 'the content of a revision never changes; add a new revision');
END;

-- The citable unit: a passage with its place in the source. Drafts have none.
CREATE TABLE span (
  seq            INTEGER PRIMARY KEY,
  id             TEXT NOT NULL UNIQUE,
  item_id        TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  ordinal        INTEGER NOT NULL CHECK (ordinal >= 0),
  term_count     INTEGER NOT NULL CHECK (term_count >= 1),
  page_number    INTEGER CHECK (page_number >= 1),
  time_start_ms  INTEGER CHECK (time_start_ms >= 0),
  time_end_ms    INTEGER CHECK (time_end_ms >= time_start_ms),
  section_path   TEXT,
  file_path      TEXT,
  symbol_name    TEXT,
  context_header TEXT NOT NULL,
  text           TEXT NOT NULL,
  UNIQUE (item_id, ordinal)
);
CREATE INDEX span_terms ON span(item_id, term_count);

-- Search terms only: the text of a span cannot be read back from here.
CREATE VIRTUAL TABLE span_fts USING fts5(words, stems, content='', contentless_delete=1, tokenize='ascii');
CREATE VIRTUAL TABLE span_vocab USING fts5vocab(span_fts, instance);

CREATE TRIGGER span_is_final
BEFORE UPDATE OF seq, id, item_id, ordinal, page_number, time_start_ms, time_end_ms, section_path,
  file_path, symbol_name, context_header, text ON span
BEGIN
  SELECT RAISE(ABORT, 'a span never changes');
END;
CREATE TRIGGER span_leaves_index
AFTER DELETE ON span
BEGIN
  DELETE FROM span_fts WHERE rowid = OLD.seq;
END;

-- Who saved a source, when and why.
CREATE TABLE capture_event (
  id                TEXT PRIMARY KEY,
  artifact_id       TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  principal_id      TEXT NOT NULL,
  op_id             TEXT NOT NULL,
  raw_submitted_ref TEXT NOT NULL,
  why_saved         TEXT NOT NULL,
  task_context      TEXT,
  tags_json         TEXT,
  agent             TEXT NOT NULL,
  harness           TEXT NOT NULL,
  model             TEXT NOT NULL,
  host              TEXT NOT NULL,
  captured_at       INTEGER NOT NULL,
  UNIQUE (principal_id, op_id)
);
CREATE INDEX capture_event_artifact ON capture_event(artifact_id, captured_at);

CREATE TABLE ingest_job (
  task_id        TEXT PRIMARY KEY,
  scope          TEXT NOT NULL,
  principal_id   TEXT NOT NULL,
  op_id          TEXT NOT NULL,
  request_hash   TEXT, -- NULL only for jobs older than 0.6.0, which cannot be compared
  artifact_id    TEXT REFERENCES artifact(id) ON DELETE CASCADE,
  submitted_url  TEXT,
  modality       TEXT NOT NULL,
  state          TEXT NOT NULL
                 CHECK (state IN ('queued','working','input_required','completed','failed','cancelled')),
  progress_pct   INTEGER NOT NULL CHECK (progress_pct BETWEEN 0 AND 100),
  stage          TEXT,
  extractor_used TEXT,
  error_code     TEXT,
  error_detail   TEXT,
  result_json    TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  UNIQUE (principal_id, op_id),
  CHECK (scope NOT LIKE 'client/%' OR submitted_url IS NULL)
);
CREATE INDEX ingest_job_recent ON ingest_job(scope, updated_at);
CREATE INDEX ingest_job_artifact ON ingest_job(artifact_id);

CREATE TRIGGER ingest_job_end_is_final
BEFORE UPDATE ON ingest_job
WHEN OLD.state IN ('completed','failed','cancelled')
BEGIN
  SELECT RAISE(ABORT, 'a finished job never changes');
END;

-- ------------------------------------------------------------------------- what is made from it

-- A statement an agent proposed from one span, and what the owner decided. Its source going away
-- takes it along, except for the relembra memory an approval wrote: the purge redacts that one.
CREATE TABLE fact (
  id         TEXT PRIMARY KEY,
  span_id    TEXT NOT NULL REFERENCES span(id) ON DELETE CASCADE,
  subject    TEXT NOT NULL,
  text       TEXT NOT NULL,
  rationale  TEXT,
  status     TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','rejected')),
  memory_id  TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  CHECK (status <> 'accepted' OR memory_id IS NOT NULL)
);
CREATE INDEX fact_span ON fact(span_id);
CREATE INDEX fact_open ON fact(created_at) WHERE status = 'proposed';

CREATE TABLE dossier (
  id               TEXT PRIMARY KEY,
  scope            TEXT NOT NULL,
  slug             TEXT NOT NULL,
  title            TEXT NOT NULL,
  topic_kind       TEXT NOT NULL,
  body_markdown    TEXT NOT NULL,
  compiled_at      INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  source_purged_at INTEGER, -- a source was erased since it was compiled, and its text with it
  UNIQUE (scope, slug)
);
CREATE TABLE dossier_claim (
  id           TEXT PRIMARY KEY,
  dossier_id   TEXT NOT NULL REFERENCES dossier(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL CHECK (ordinal >= 0),
  claim_text   TEXT NOT NULL,
  claim_status TEXT NOT NULL CHECK (claim_status IN ('supported','contradicted','stale')),
  confidence   REAL NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  UNIQUE (dossier_id, ordinal)
);
CREATE TABLE dossier_claim_source (
  claim_id TEXT NOT NULL REFERENCES dossier_claim(id) ON DELETE CASCADE,
  span_id  TEXT NOT NULL REFERENCES span(id) ON DELETE CASCADE,
  PRIMARY KEY (claim_id, span_id)
) WITHOUT ROWID;
CREATE INDEX dossier_claim_source_span ON dossier_claim_source(span_id);

CREATE TABLE comparison_matrix (
  id               TEXT PRIMARY KEY,
  scope            TEXT NOT NULL,
  slug             TEXT NOT NULL,
  title            TEXT NOT NULL,
  criteria_json    TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  source_purged_at INTEGER,
  UNIQUE (scope, slug)
);
CREATE TABLE comparison_cell (
  id             TEXT PRIMARY KEY,
  matrix_id      TEXT NOT NULL REFERENCES comparison_matrix(id) ON DELETE CASCADE,
  artifact_id    TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  criterion_key  TEXT NOT NULL,
  value_text     TEXT NOT NULL,
  verdict_status TEXT NOT NULL
                 CHECK (verdict_status IN ('verified','inferred','missing','contradicted','stale')),
  item_id        TEXT REFERENCES item(id) ON DELETE CASCADE,
  span_id        TEXT REFERENCES span(id) ON DELETE CASCADE,
  UNIQUE (matrix_id, artifact_id, criterion_key),
  CHECK (item_id IS NOT NULL OR span_id IS NULL),
  CHECK (verdict_status <> 'verified' OR span_id IS NOT NULL)
);
CREATE INDEX comparison_cell_artifact ON comparison_cell(artifact_id);
CREATE INDEX comparison_cell_item ON comparison_cell(item_id);
CREATE INDEX comparison_cell_span ON comparison_cell(span_id);

-- Why something made from a revision no longer holds, or NULL while it does. The only rule for
-- when a claim, a cell, a dossier or a comparison is stale.
CREATE VIEW item_state AS
SELECT i.id AS item_id, i.artifact_id, i.revision, i.branch_status, a.scope,
  CASE
    WHEN a.deleted_at IS NOT NULL THEN 'artifact_deleted'
    WHEN i.branch_status <> 'canonical' THEN 'newer_source_revision'
    WHEN a.freshness_status <> 'fresh' THEN 'artifact_freshness_changed'
  END AS stale_reason
FROM item i JOIN artifact a ON a.id = i.artifact_id;

-- --------------------------------------------------------------------------- erasure and records

-- Every purge, and every promotion of a fact to a memory, from before its first step to after its
-- last. `running`: under way, or cut short by a crash. `partial`: something is left to erase.
-- `proof_json` names what must go before the rows that say so are gone (src/db/purge.ts).
CREATE TABLE deletion_ledger (
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  completed_at INTEGER,
  reason       TEXT NOT NULL CHECK (reason IN ('owner_purge','pending_fact_promotion')),
  status       TEXT NOT NULL CHECK (status IN ('running','partial','done')),
  proof_json   TEXT NOT NULL CHECK (json_valid(proof_json))
);
CREATE INDEX deletion_ledger_open ON deletion_ledger(reason, scope) WHERE status <> 'done';

CREATE TABLE audit_read (
  id           TEXT PRIMARY KEY,
  at           INTEGER NOT NULL,
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL,
  scope        TEXT NOT NULL,
  query_hash   TEXT,
  result_count INTEGER,
  egress       INTEGER NOT NULL DEFAULT 0 CHECK (egress IN (0,1)),
  detail       TEXT
);
CREATE INDEX audit_read_at ON audit_read(at DESC);

CREATE TABLE security_audit_event (
  id         TEXT PRIMARY KEY,
  at         INTEGER NOT NULL,
  actor      TEXT NOT NULL,
  event_type TEXT NOT NULL,
  scope      TEXT,
  outcome    TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX security_audit_event_at ON security_audit_event(at DESC);
