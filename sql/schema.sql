-- Segundo cérebro & Hub de Pesquisa para Agentes (Relembra Studio): esquema canônico unificado (SQLite).
-- Status: proposta rev 3.1 (pós-interrogate Rodada 3), 2026-12-08. Não é migração de produção.
--
-- Pré-requisitos obrigatórios em TODA conexão (inclusive ao integrar no relembra/src/sqlite/database.ts,
-- que na 1.0.0-beta.15 ainda não emite PRAGMA foreign_keys = ON nem PRAGMA recursive_triggers = ON):
--   PRAGMA foreign_keys = ON;
--   PRAGMA recursive_triggers = ON;   -- necessário para disparar AFTER DELETE em ON CONFLICT REPLACE (F9)
--   PRAGMA secure_delete = ON;
--
-- Invariantes provados em disco + modo WAL por verify_schema.py:
--   * Preserva 100% dos invariantes Rev 2.1 (PASS 01-20): item.seq INTEGER PRIMARY KEY,
--     FTS5/trigram contentful com secure-delete=1, scope NOT NULL, FKs compostas em span,
--     wal_scrub monotônico e firewall participant_merge.
--   * Hub de Agentes & Pesquisa Rev 3.0 + correções Rodada 3 (PASS 21-40):
--     - scope_policy imutável para client/* (0,0) e default-deny para APIs externas sem opt-in;
--     - artifact valida licença SPDX/clean-room contra substrings/aliases;
--     - v_clean_room_spans e v_clean_room_items aplicam allowlist estrita em strict_mit;
--     - item e span são imutáveis quanto ao texto; triggers bloqueiam mudança de scope;
--     - dossier exige >=1 fonte em claims 'supported', bloqueia loop dossier_topic, e mantém
--       dossier_purge_trail para rastrear texto derivado mesmo após DELETE FROM item;
--     - attachment_ticket limita TTL a 300s, proíbe reabrir consumed_at e exige item vivo;
--     - capture_event.why_saved exige >=12 chars não-brancos (incluindo tab/NBSP/ZWSP/CR/LF).

PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA secure_delete = ON;

-- ---------------------------------------------------------------- metadados e estado WAL

CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO schema_meta(key, value) VALUES ('schema_version', '3.1')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value;

-- Contadores monotônicos (padrão relembra/src/sqlite/migrations.ts & index.ts):
CREATE TABLE IF NOT EXISTS wal_scrub (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted >= 0),
  scrubbed INTEGER NOT NULL DEFAULT 0 CHECK (scrubbed >= 0)
);

INSERT OR IGNORE INTO wal_scrub(id, redacted, scrubbed) VALUES (1, 0, 0);

-- ---------------------------------------------------------------- política de escopo e firewall clean-room

CREATE TABLE IF NOT EXISTS scope_policy (
  scope                  TEXT PRIMARY KEY,
  allow_external_fetch   INTEGER NOT NULL DEFAULT 1 CHECK (allow_external_fetch IN (0,1)),
  allow_external_apis    INTEGER NOT NULL DEFAULT 0 CHECK (allow_external_apis IN (0,1)),
  clean_room_mode        TEXT NOT NULL DEFAULT 'standard'
                         CHECK (clean_room_mode IN ('strict_mit','standard','unrestricted')),
  default_freshness_days INTEGER NOT NULL DEFAULT 30 CHECK (default_freshness_days >= 1),
  retention_days         INTEGER CHECK (retention_days IS NULL OR retention_days >= 1),
  updated_at             INTEGER NOT NULL,
  CHECK (scope NOT LIKE 'client/%' OR (allow_external_fetch = 0 AND allow_external_apis = 0))
);

-- Impede remoção de policy de escopo client/* para evitar drift documental (a proteção já é default-deny em ingest_job).
CREATE TRIGGER IF NOT EXISTS scope_policy_client_delete_guard
BEFORE DELETE ON scope_policy
WHEN OLD.scope LIKE 'client/%'
BEGIN
  SELECT RAISE(ABORT, 'client/* scope_policy cannot be deleted while active');
END;

-- ---------------------------------------------------------------- fontes e envelopes cifrados (NIST SP 800-88r2)

CREATE TABLE IF NOT EXISTS source_account (
  id            TEXT PRIMARY KEY,
  source        TEXT NOT NULL,
  account_label TEXT NOT NULL,
  default_scope TEXT NOT NULL,
  account_kind  TEXT NOT NULL DEFAULT 'personal'
                CHECK (account_kind IN ('personal','work','project','client','shared','system','research','agent_fleet')),
  owner_note    TEXT,
  created_at    INTEGER NOT NULL,
  UNIQUE (source, account_label)
);

CREATE TABLE IF NOT EXISTS vault_envelope (
  id                   TEXT PRIMARY KEY,
  scope                TEXT NOT NULL,
  source               TEXT NOT NULL,
  account_id           TEXT NOT NULL REFERENCES source_account(id),
  key_id               TEXT NOT NULL,
  cipher               TEXT NOT NULL DEFAULT 'aes-256-gcm',
  vault_path           TEXT NOT NULL,
  ciphertext_sha256    TEXT NOT NULL,
  plaintext_bytes      INTEGER NOT NULL CHECK (plaintext_bytes >= 0),
  raw_archive_retained INTEGER NOT NULL DEFAULT 0 CHECK (raw_archive_retained IN (0,1)),
  raw_archive_note     TEXT,
  created_at           INTEGER NOT NULL,
  shredded_at          INTEGER,
  UNIQUE (vault_path)
);

CREATE INDEX IF NOT EXISTS vault_envelope_scope
  ON vault_envelope(scope, shredded_at);

CREATE TABLE IF NOT EXISTS ingest_run (
  id              TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  account_id      TEXT NOT NULL REFERENCES source_account(id),
  scope           TEXT NOT NULL,
  input_path      TEXT,
  input_sha256    TEXT,
  parser          TEXT NOT NULL,
  parser_version  TEXT NOT NULL,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER,
  cursor_before   TEXT,
  cursor_after    TEXT,
  committed_at    INTEGER,
  status          TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running','ok','partial','failed')),
  items_seen      INTEGER NOT NULL DEFAULT 0,
  items_written   INTEGER NOT NULL DEFAULT 0,
  items_skipped   INTEGER NOT NULL DEFAULT 0,
  secrets_blocked INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  metadata_json   TEXT
);

-- ---------------------------------------------------------------- conversas / documentos / repositórios

CREATE TABLE IF NOT EXISTS conversation (
  id            TEXT PRIMARY KEY,
  scope         TEXT NOT NULL,
  source        TEXT NOT NULL,
  account_id    TEXT NOT NULL REFERENCES source_account(id),
  envelope_id   TEXT REFERENCES vault_envelope(id),
  native_id     TEXT,
  synthetic_key TEXT,
  title         TEXT,
  kind          TEXT NOT NULL DEFAULT 'chat'
                CHECK (kind IN (
                  'chat','email_thread','channel','group','project_doc','git_repo','calendar','session',
                  'web_article','video','pdf_paper','github_repo','agent_note_thread','dossier_topic'
                )),
  started_at    INTEGER,
  ended_at      INTEGER,
  metadata_json TEXT,
  CHECK (native_id IS NOT NULL OR synthetic_key IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS conversation_native_unique
  ON conversation(source, account_id, native_id)
  WHERE native_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS conversation_synthetic_unique
  ON conversation(source, account_id, synthetic_key)
  WHERE synthetic_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS conversation_scope
  ON conversation(scope, source, ended_at);

-- ---------------------------------------------------------------- pessoas e identidade (firewall de escopo + anti-ciclo)

CREATE TABLE IF NOT EXISTS participant (
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  display_name TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT 'unknown'
               CHECK (kind IN ('human','agent','system','unknown')),
  notes        TEXT,
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS participant_scope
  ON participant(scope, display_name);

CREATE TABLE IF NOT EXISTS participant_identifier (
  id               TEXT PRIMARY KEY,
  participant_id   TEXT NOT NULL REFERENCES participant(id) ON DELETE CASCADE,
  source           TEXT NOT NULL,
  account_id       TEXT NOT NULL REFERENCES source_account(id),
  kind             TEXT NOT NULL
                   CHECK (kind IN ('phone','email','username','native','alias')),
  value            TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  confidence       REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  method           TEXT NOT NULL DEFAULT 'deterministic'
                   CHECK (method IN ('deterministic','probabilistic','manual')),
  verified_at      INTEGER,
  UNIQUE (source, account_id, kind, normalized_value, participant_id)
);

CREATE INDEX IF NOT EXISTS participant_identifier_lookup
  ON participant_identifier(normalized_value, kind);

CREATE TABLE IF NOT EXISTS participant_merge (
  id                   TEXT PRIMARY KEY,
  scope                TEXT NOT NULL,
  from_participant_id  TEXT NOT NULL REFERENCES participant(id),
  to_participant_id    TEXT NOT NULL REFERENCES participant(id),
  method               TEXT NOT NULL
                       CHECK (method IN ('deterministic','probabilistic','manual')),
  confidence           REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  cross_scope_approved INTEGER NOT NULL DEFAULT 0 CHECK (cross_scope_approved IN (0,1)),
  reviewed_by          TEXT,
  reviewed_at          INTEGER,
  reverted_at          INTEGER,
  note                 TEXT,
  CHECK (from_participant_id <> to_participant_id),
  CHECK (method <> 'probabilistic' OR reviewed_by IS NOT NULL),
  CHECK (cross_scope_approved = 0 OR reviewed_by IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS participant_merge_active_from
  ON participant_merge(from_participant_id)
  WHERE reverted_at IS NULL;

CREATE INDEX IF NOT EXISTS participant_merge_to
  ON participant_merge(to_participant_id, reverted_at);

CREATE TRIGGER IF NOT EXISTS participant_merge_guard_insert
BEFORE INSERT ON participant_merge
WHEN NEW.reverted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'cross-scope participant merge requires cross_scope_approved=1 and reviewed_by')
  WHERE (SELECT scope FROM participant WHERE id = NEW.from_participant_id)
     <> (SELECT scope FROM participant WHERE id = NEW.to_participant_id)
    AND (NEW.cross_scope_approved <> 1 OR NEW.reviewed_by IS NULL);

  SELECT RAISE(ABORT, 'participant merge cycle detected')
  WHERE EXISTS (
    SELECT 1 FROM participant_merge
    WHERE reverted_at IS NULL
      AND from_participant_id = NEW.to_participant_id
      AND to_participant_id = NEW.from_participant_id
  );
END;

CREATE TRIGGER IF NOT EXISTS participant_merge_guard_update
BEFORE UPDATE OF from_participant_id, to_participant_id, cross_scope_approved, reviewed_by, reverted_at ON participant_merge
WHEN NEW.reverted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'cross-scope participant merge requires cross_scope_approved=1 and reviewed_by')
  WHERE (SELECT scope FROM participant WHERE id = NEW.from_participant_id)
     <> (SELECT scope FROM participant WHERE id = NEW.to_participant_id)
    AND (NEW.cross_scope_approved <> 1 OR NEW.reviewed_by IS NULL);

  SELECT RAISE(ABORT, 'participant merge cycle detected')
  WHERE EXISTS (
    SELECT 1 FROM participant_merge
    WHERE reverted_at IS NULL
      AND id <> NEW.id
      AND from_participant_id = NEW.to_participant_id
      AND to_participant_id = NEW.from_participant_id
  );
END;

-- ---------------------------------------------------------------- artefatos canônicos de pesquisa (Rev 3.1)

CREATE TABLE IF NOT EXISTS artifact (
  id                   TEXT PRIMARY KEY,
  scope                TEXT NOT NULL,
  modality             TEXT NOT NULL
                       CHECK (modality IN ('web_article','link','pdf_paper','video','github_repo','local_doc','agent_note')),
  canonical_key        TEXT NOT NULL,
  canonical_url        TEXT,
  title                TEXT,
  author_or_channel    TEXT,
  published_at         INTEGER,
  first_ingested_at    INTEGER NOT NULL,
  last_fetched_at      INTEGER,
  last_checked_at      INTEGER,
  freshness_ttl_days   INTEGER NOT NULL DEFAULT 30 CHECK (freshness_ttl_days >= 1),
  freshness_status     TEXT NOT NULL DEFAULT 'fresh'
                       CHECK (freshness_status IN ('fresh','stale','superseded','unreachable','archived_only')),
  superseded_by_id     TEXT REFERENCES artifact(id) ON DELETE SET NULL,
  http_status          INTEGER,
  http_etag            TEXT,
  http_last_modified   TEXT,
  snapshot_envelope_id TEXT REFERENCES vault_envelope(id) ON DELETE SET NULL,
  snapshot_sha256      TEXT,
  snapshot_format      TEXT CHECK (snapshot_format IS NULL OR snapshot_format IN ('singlefile_html','markdown','pdf','warc','json')),
  repo_full_name       TEXT,
  repo_default_branch  TEXT,
  repo_commit_sha      TEXT,
  repo_pushed_at       INTEGER,
  repo_archived        INTEGER CHECK (repo_archived IS NULL OR repo_archived IN (0,1)),
  license_spdx         TEXT,
  clean_room_tier      TEXT NOT NULL DEFAULT 'unknown'
                       CHECK (clean_room_tier IN ('permissive','weak_copyleft','strong_copyleft','proprietary','unlicensed','unknown','owner_authored')),
  duration_ms          INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  doi_or_arxiv         TEXT,
  trust                TEXT NOT NULL DEFAULT 'untrusted'
                       CHECK (trust IN ('untrusted','agent','owner')),
  current_item_id      TEXT REFERENCES item(id) ON DELETE SET NULL,
  deleted_at           INTEGER,
  metadata_json        TEXT,
  CHECK (superseded_by_id IS NULL OR superseded_by_id <> id),
  CHECK (modality <> 'github_repo' OR last_fetched_at IS NULL OR repo_commit_sha IS NOT NULL),
  -- F1 fix: LGPL antes do check de GPL genérico; qualquer expressão com GPL/AGPL/SSPL/CC-BY-SA/OSL
  -- exige obrigatoriamente 'strong_copyleft'; LGPL/MPL/EPL/EUPL exigem weak/strong_copyleft;
  -- NOASSERTION/NONE/UNLICENSED/PROPRIETARY exigem unlicensed/proprietary/unknown.
  CHECK (
    license_spdx IS NULL
    OR upper(trim(license_spdx)) LIKE '% OR %'
    OR (
      NOT (
        upper(trim(license_spdx)) LIKE '%AGPL%'
        OR upper(trim(license_spdx)) LIKE '%SSPL%'
        OR upper(trim(license_spdx)) LIKE '%CC-BY-SA%'
        OR upper(trim(license_spdx)) LIKE '%OSL-%'
        OR (upper(trim(license_spdx)) LIKE '%GPL%' AND upper(trim(license_spdx)) NOT LIKE '%LGPL%')
      )
      OR clean_room_tier = 'strong_copyleft'
    )
  ),
  CHECK (
    license_spdx IS NULL
    OR upper(trim(license_spdx)) LIKE '% OR %'
    OR (
      NOT (
        upper(trim(license_spdx)) LIKE '%LGPL%'
        OR upper(trim(license_spdx)) LIKE '%MPL%'
        OR upper(trim(license_spdx)) LIKE '%EPL%'
        OR upper(trim(license_spdx)) LIKE '%EUPL%'
      )
      OR clean_room_tier IN ('weak_copyleft','strong_copyleft')
    )
  ),
  CHECK (
    license_spdx IS NULL
    OR upper(trim(license_spdx)) NOT IN ('UNLICENSED','PROPRIETARY','NOASSERTION','NONE','')
    OR clean_room_tier IN ('unlicensed','proprietary','unknown')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS artifact_scope_canonical_unique
  ON artifact(scope, canonical_key)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS artifact_scope_modality
  ON artifact(scope, modality, freshness_status, deleted_at);

CREATE INDEX IF NOT EXISTS artifact_repo_lookup
  ON artifact(scope, repo_full_name)
  WHERE repo_full_name IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS artifact_guards_insert
BEFORE INSERT ON artifact
BEGIN
  SELECT RAISE(ABORT, 'artifact current_item_id scope or artifact_id mismatch')
  WHERE NEW.current_item_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM item i
      WHERE i.id = NEW.current_item_id
        AND (i.scope <> NEW.scope OR (i.artifact_id IS NOT NULL AND i.artifact_id <> NEW.id))
    );

  SELECT RAISE(ABORT, 'artifact superseded_by_id scope mismatch')
  WHERE NEW.superseded_by_id IS NOT NULL
    AND (SELECT scope FROM artifact WHERE id = NEW.superseded_by_id) <> NEW.scope;

  SELECT RAISE(ABORT, 'artifact snapshot_envelope_id scope mismatch')
  WHERE NEW.snapshot_envelope_id IS NOT NULL
    AND (SELECT scope FROM vault_envelope WHERE id = NEW.snapshot_envelope_id) <> NEW.scope;
END;

CREATE TRIGGER IF NOT EXISTS artifact_guards_update
BEFORE UPDATE OF scope, current_item_id, superseded_by_id, snapshot_envelope_id ON artifact
BEGIN
  SELECT RAISE(ABORT, 'artifact scope is immutable')
  WHERE NEW.scope <> OLD.scope;

  SELECT RAISE(ABORT, 'artifact current_item_id scope or artifact_id mismatch')
  WHERE NEW.current_item_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM item i
      WHERE i.id = NEW.current_item_id
        AND (i.scope <> NEW.scope OR (i.artifact_id IS NOT NULL AND i.artifact_id <> NEW.id))
    );

  SELECT RAISE(ABORT, 'artifact superseded_by_id scope mismatch')
  WHERE NEW.superseded_by_id IS NOT NULL
    AND (SELECT scope FROM artifact WHERE id = NEW.superseded_by_id) <> NEW.scope;

  SELECT RAISE(ABORT, 'artifact snapshot_envelope_id scope mismatch')
  WHERE NEW.snapshot_envelope_id IS NOT NULL
    AND (SELECT scope FROM vault_envelope WHERE id = NEW.snapshot_envelope_id) <> NEW.scope;
END;

-- ---------------------------------------------------------------- itens canônicos (imutáveis por revisão)

CREATE TABLE IF NOT EXISTS item (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT NOT NULL UNIQUE,
  scope                 TEXT NOT NULL,
  artifact_id           TEXT REFERENCES artifact(id) ON DELETE CASCADE,
  logical_id            TEXT NOT NULL,
  revision              INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  supersedes_id         TEXT REFERENCES item(id) ON DELETE SET NULL,
  branch_status         TEXT NOT NULL DEFAULT 'canonical'
                        CHECK (branch_status IN ('canonical','superseded_branch','draft')),
  source                TEXT NOT NULL,
  account_id            TEXT NOT NULL REFERENCES source_account(id),
  envelope_id           TEXT REFERENCES vault_envelope(id),
  native_id             TEXT,
  synthetic_key         TEXT,
  id_quality            TEXT NOT NULL
                        CHECK (id_quality IN ('native','synthetic')),
  kind                  TEXT NOT NULL
                        CHECK (kind IN (
                          'message','email','document','project_doc','event','note','transcript','attachment_text',
                          'web_article','video_transcript','video_keyframe','pdf_paper','github_doc','github_ast_map','github_release','agent_note'
                        )),
  conversation_id       TEXT REFERENCES conversation(id),
  conversation_title    TEXT,
  author_participant_id TEXT REFERENCES participant(id),
  author_raw            TEXT,
  author_role           TEXT
                        CHECK (author_role IN ('owner','other','assistant','system','unknown')),
  sent_at               INTEGER,
  source_seq            INTEGER NOT NULL DEFAULT 0,
  ingested_at           INTEGER NOT NULL,
  edited_at             INTEGER,
  deleted_at            INTEGER,
  text                  TEXT,
  context_header        TEXT,
  text_hash             TEXT NOT NULL,
  lang                  TEXT,
  reply_to_id           TEXT REFERENCES item(id) ON DELETE SET NULL,
  thread_id             TEXT,
  source_url            TEXT,
  git_commit_sha        TEXT,
  raw_ref               TEXT NOT NULL,
  raw_sha256            TEXT NOT NULL,
  parser_version        TEXT NOT NULL,
  license_spdx          TEXT,
  clean_room_tier       TEXT NOT NULL DEFAULT 'unknown'
                        CHECK (clean_room_tier IN ('permissive','weak_copyleft','strong_copyleft','proprietary','unlicensed','unknown','owner_authored')),
  trust                 TEXT NOT NULL DEFAULT 'untrusted'
                        CHECK (trust IN ('untrusted','agent','owner')),
  metadata_json         TEXT,
  CHECK (
    (id_quality = 'native' AND native_id IS NOT NULL AND synthetic_key IS NULL) OR
    (id_quality = 'synthetic' AND synthetic_key IS NOT NULL AND native_id IS NULL)
  ),
  CHECK (supersedes_id IS NULL OR supersedes_id <> id),
  CHECK (revision > 1 OR supersedes_id IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS item_logical_revision_unique
  ON item(logical_id, revision);

CREATE UNIQUE INDEX IF NOT EXISTS item_one_live_canonical_per_logical
  ON item(logical_id)
  WHERE deleted_at IS NULL AND branch_status = 'canonical';

CREATE UNIQUE INDEX IF NOT EXISTS item_native_revision_unique
  ON item(source, account_id, native_id, revision)
  WHERE native_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS item_synthetic_revision_unique
  ON item(source, account_id, synthetic_key, revision)
  WHERE synthetic_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS item_scope_timeline
  ON item(scope, deleted_at, branch_status, sent_at, source_seq, id);

CREATE INDEX IF NOT EXISTS item_scope_ingested
  ON item(scope, deleted_at, ingested_at);

CREATE INDEX IF NOT EXISTS item_conversation_order
  ON item(conversation_id, sent_at, source_seq, id);

CREATE INDEX IF NOT EXISTS item_author_time
  ON item(author_participant_id, sent_at);

CREATE INDEX IF NOT EXISTS item_envelope
  ON item(envelope_id);

CREATE INDEX IF NOT EXISTS item_text_hash
  ON item(text_hash);

CREATE INDEX IF NOT EXISTS item_artifact
  ON item(artifact_id, deleted_at, branch_status);

CREATE TRIGGER IF NOT EXISTS item_guards_insert
BEFORE INSERT ON item
BEGIN
  SELECT RAISE(ABORT, 'item scope does not match artifact scope')
  WHERE NEW.artifact_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id);

  SELECT RAISE(ABORT, 'item scope does not match conversation scope')
  WHERE NEW.conversation_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM conversation WHERE id = NEW.conversation_id);
END;

-- F4 & F8 fix: scope, artifact_id, text e text_hash de item são imutáveis após criação.
CREATE TRIGGER IF NOT EXISTS item_guards_update
BEFORE UPDATE OF scope, artifact_id, text, text_hash, kind ON item
BEGIN
  SELECT RAISE(ABORT, 'item immutable field cannot be updated; insert a new revision')
  WHERE NEW.scope <> OLD.scope
     OR COALESCE(NEW.artifact_id, '') <> COALESCE(OLD.artifact_id, '')
     OR COALESCE(NEW.text, '') <> COALESCE(OLD.text, '')
     OR NEW.text_hash <> OLD.text_hash
     OR NEW.kind <> OLD.kind;
END;

CREATE TRIGGER IF NOT EXISTS item_populate_conv_title_insert
AFTER INSERT ON item
WHEN NEW.conversation_id IS NOT NULL AND NEW.conversation_title IS NULL
BEGIN
  UPDATE item
  SET conversation_title = (SELECT title FROM conversation WHERE id = NEW.conversation_id)
  WHERE seq = NEW.seq
    AND (SELECT title FROM conversation WHERE id = NEW.conversation_id) IS NOT NULL;
END;

CREATE TRIGGER IF NOT EXISTS conversation_title_sync
AFTER UPDATE OF title ON conversation
WHEN COALESCE(OLD.title, '') <> COALESCE(NEW.title, '')
BEGIN
  UPDATE item
  SET conversation_title = NEW.title
  WHERE conversation_id = NEW.id;
END;

-- ---------------------------------------------------------------- intenção de captura & jobs MCP assíncronos (Rev 3.1)

CREATE TABLE IF NOT EXISTS capture_event (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL,
  artifact_id       TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  principal_id      TEXT NOT NULL,
  op_id             TEXT NOT NULL,
  raw_submitted_ref TEXT NOT NULL,
  -- F13 fix: remove espaços, tabs, CR/LF, NBSP (160) e ZWSP/BOM (8203, 65279) antes de exigir >= 12 chars reais
  why_saved         TEXT NOT NULL CHECK (
    length(
      replace(replace(replace(replace(replace(replace(replace(
        trim(why_saved),
        char(9), ''), char(10), ''), char(13), ''), char(160), ''), char(8203), ''), char(65279), ''), ' ', '')
    ) >= 12
  ),
  task_context      TEXT,
  tags_json         TEXT,
  agent             TEXT NOT NULL,
  harness           TEXT NOT NULL,
  model             TEXT NOT NULL,
  host              TEXT NOT NULL,
  captured_at       INTEGER NOT NULL,
  UNIQUE (principal_id, op_id)
);

CREATE INDEX IF NOT EXISTS capture_event_artifact
  ON capture_event(artifact_id, captured_at);

CREATE TRIGGER IF NOT EXISTS capture_event_scope_guard_insert
BEFORE INSERT ON capture_event
WHEN NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id)
BEGIN
  SELECT RAISE(ABORT, 'capture_event scope does not match artifact scope');
END;

CREATE TRIGGER IF NOT EXISTS capture_event_scope_guard_update
BEFORE UPDATE OF scope, artifact_id ON capture_event
WHEN NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id)
BEGIN
  SELECT RAISE(ABORT, 'capture_event scope does not match artifact scope');
END;

CREATE TABLE IF NOT EXISTS ingest_job (
  task_id          TEXT PRIMARY KEY,
  scope            TEXT NOT NULL,
  principal_id     TEXT NOT NULL,
  op_id            TEXT NOT NULL,
  request_hash     TEXT,
  artifact_id      TEXT REFERENCES artifact(id) ON DELETE CASCADE,
  capture_event_id TEXT REFERENCES capture_event(id) ON DELETE CASCADE,
  submitted_url    TEXT,
  modality         TEXT NOT NULL
                   CHECK (modality IN ('web_article','link','pdf_paper','video','github_repo','local_doc','agent_note','refresh')),
  state            TEXT NOT NULL DEFAULT 'queued'
                   CHECK (state IN ('queued','working','input_required','completed','failed','cancelled')),
  progress_pct     INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100),
  stage            TEXT,
  retriable        INTEGER NOT NULL DEFAULT 1 CHECK (retriable IN (0,1)),
  attempts         INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts     INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  extractor_used   TEXT,
  ssrf_policy_ok   INTEGER NOT NULL DEFAULT 0 CHECK (ssrf_policy_ok IN (0,1)),
  error_code       TEXT,
  error_detail     TEXT,
  result_json      TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  CHECK (expires_at > created_at),
  CHECK (state <> 'completed' OR submitted_url IS NULL OR ssrf_policy_ok = 1),
  UNIQUE (principal_id, op_id)
);

CREATE INDEX IF NOT EXISTS ingest_job_state
  ON ingest_job(scope, state, updated_at);

-- F3 & F12 fix: default-deny para APIs externas sem scope_policy explícito,
-- allowlist de extratores locais, bloqueio incondicional de client/* e validação SSRF em refresh.
CREATE TRIGGER IF NOT EXISTS ingest_job_guards_insert
BEFORE INSERT ON ingest_job
BEGIN
  SELECT RAISE(ABORT, 'external API extractor requires explicit scope_policy.allow_external_apis=1 and never client/*')
  WHERE NEW.extractor_used IS NOT NULL
    AND (
      NEW.scope LIKE 'client/%'
      OR COALESCE((SELECT allow_external_apis FROM scope_policy WHERE scope = NEW.scope), 0) = 0
    )
    AND lower(trim(NEW.extractor_used)) NOT IN (
      'local_readability','trafilatura','docling','macos_vision',
      'yt_dlp','parakeet_mlx','mlx_whisper','tree_sitter',
      'git_sparse','manual_upload','inline_note','local_refresh'
    );

  SELECT RAISE(ABORT, 'external fetch blocked by client/* or scope_policy.allow_external_fetch=0')
  WHERE (
      NEW.scope LIKE 'client/%'
      OR EXISTS (SELECT 1 FROM scope_policy WHERE scope = NEW.scope AND allow_external_fetch = 0)
    )
    AND NEW.submitted_url IS NOT NULL;

  SELECT RAISE(ABORT, 'refresh job on external artifact canonical_url requires ssrf_policy_ok=1')
  WHERE NEW.state = 'completed'
    AND NEW.modality = 'refresh'
    AND NEW.artifact_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM artifact a WHERE a.id = NEW.artifact_id AND a.canonical_url IS NOT NULL)
    AND NEW.ssrf_policy_ok <> 1;

  SELECT RAISE(ABORT, 'ingest_job artifact scope mismatch')
  WHERE NEW.artifact_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id);

  SELECT RAISE(ABORT, 'ingest_job capture_event scope mismatch')
  WHERE NEW.capture_event_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM capture_event WHERE id = NEW.capture_event_id);
END;

CREATE TRIGGER IF NOT EXISTS ingest_job_guards_update
BEFORE UPDATE OF scope, state, progress_pct, extractor_used, ssrf_policy_ok, result_json, submitted_url, artifact_id, capture_event_id ON ingest_job
BEGIN
  -- F12 fix: bloqueia qualquer mutação relevante em job terminal (inclusive result_json/progress/ssrf)
  SELECT RAISE(ABORT, 'terminal ingest_job is immutable')
  WHERE OLD.state IN ('completed','failed','cancelled')
    AND (
      NEW.state <> OLD.state
      OR NEW.progress_pct <> OLD.progress_pct
      OR COALESCE(NEW.result_json, '') <> COALESCE(OLD.result_json, '')
      OR COALESCE(NEW.extractor_used, '') <> COALESCE(OLD.extractor_used, '')
      OR NEW.ssrf_policy_ok <> OLD.ssrf_policy_ok
      OR COALESCE(NEW.submitted_url, '') <> COALESCE(OLD.submitted_url, '')
      OR NEW.scope <> OLD.scope
    );

  -- Permite cancelar/falhar um job já existente mesmo após flip de scope_policy (F12 fix)
  SELECT RAISE(ABORT, 'external API extractor requires explicit scope_policy.allow_external_apis=1 and never client/*')
  WHERE NEW.state NOT IN ('failed','cancelled')
    AND NEW.extractor_used IS NOT NULL
    AND (
      NEW.scope LIKE 'client/%'
      OR COALESCE((SELECT allow_external_apis FROM scope_policy WHERE scope = NEW.scope), 0) = 0
    )
    AND lower(trim(NEW.extractor_used)) NOT IN (
      'local_readability','trafilatura','docling','macos_vision',
      'yt_dlp','parakeet_mlx','mlx_whisper','tree_sitter',
      'git_sparse','manual_upload','inline_note','local_refresh'
    );

  SELECT RAISE(ABORT, 'external fetch blocked by client/* or scope_policy.allow_external_fetch=0')
  WHERE NEW.state NOT IN ('failed','cancelled')
    AND (
      NEW.scope LIKE 'client/%'
      OR EXISTS (SELECT 1 FROM scope_policy WHERE scope = NEW.scope AND allow_external_fetch = 0)
    )
    AND NEW.submitted_url IS NOT NULL;

  SELECT RAISE(ABORT, 'refresh job on external artifact canonical_url requires ssrf_policy_ok=1')
  WHERE NEW.state = 'completed'
    AND NEW.modality = 'refresh'
    AND NEW.artifact_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM artifact a WHERE a.id = NEW.artifact_id AND a.canonical_url IS NOT NULL)
    AND NEW.ssrf_policy_ok <> 1;

  SELECT RAISE(ABORT, 'ingest_job artifact scope mismatch')
  WHERE NEW.artifact_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id);

  SELECT RAISE(ABORT, 'ingest_job capture_event scope mismatch')
  WHERE NEW.capture_event_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM capture_event WHERE id = NEW.capture_event_id);
END;

-- F12 fix: impede REPLACE (que faz DELETE antes de INSERT quando recursive_triggers=ON) de resetar job terminal vivo.
CREATE TRIGGER IF NOT EXISTS ingest_job_terminal_delete_guard
BEFORE DELETE ON ingest_job
WHEN OLD.state IN ('completed','failed','cancelled')
 AND OLD.artifact_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM artifact WHERE id = OLD.artifact_id)
 AND OLD.expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, 'cannot delete/replace active terminal ingest_job before expiry or artifact purge');
END;

-- ---------------------------------------------------------------- anexos

CREATE TABLE IF NOT EXISTS attachment (
  id                TEXT PRIMARY KEY,
  item_id           TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  envelope_id       TEXT REFERENCES vault_envelope(id),
  sha256            TEXT NOT NULL,
  mime              TEXT,
  bytes             INTEGER,
  filename          TEXT,
  kind              TEXT
                    CHECK (kind IN ('image','audio','video','pdf','document','other')),
  text_extracted    TEXT,
  extractor         TEXT,
  extractor_version TEXT,
  metadata_json     TEXT,
  UNIQUE (item_id, sha256)
);

CREATE INDEX IF NOT EXISTS attachment_sha
  ON attachment(sha256);

-- ---------------------------------------------------------------- trechos citáveis (Passage / Span)

CREATE TABLE IF NOT EXISTS span (
  seq                    INTEGER PRIMARY KEY AUTOINCREMENT,
  id                     TEXT NOT NULL UNIQUE,
  scope                  TEXT NOT NULL,
  item_id                TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  ordinal                INTEGER NOT NULL CHECK (ordinal >= 0),
  start_offset           INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset             INTEGER NOT NULL CHECK (end_offset >= start_offset),
  text                   TEXT NOT NULL,
  context_header         TEXT,
  text_hash              TEXT NOT NULL,
  section_path           TEXT,
  time_start_ms          INTEGER CHECK (time_start_ms IS NULL OR time_start_ms >= 0),
  time_end_ms            INTEGER CHECK (time_end_ms IS NULL OR (time_start_ms IS NOT NULL AND time_end_ms >= time_start_ms)),
  page_number            INTEGER CHECK (page_number IS NULL OR page_number >= 1),
  file_path              TEXT,
  symbol_name            TEXT,
  keyframe_attachment_id TEXT REFERENCES attachment(id) ON DELETE SET NULL,
  parser_version         TEXT NOT NULL,
  UNIQUE (item_id, ordinal)
);

CREATE INDEX IF NOT EXISTS span_scope_item
  ON span(scope, item_id, ordinal);

CREATE UNIQUE INDEX IF NOT EXISTS span_item_span_unique
  ON span(item_id, id);

CREATE INDEX IF NOT EXISTS span_video_time
  ON span(item_id, time_start_ms)
  WHERE time_start_ms IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS span_scope_guards_insert
BEFORE INSERT ON span
BEGIN
  SELECT RAISE(ABORT, 'span scope does not match item scope')
  WHERE NEW.scope <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'span keyframe_attachment_id scope mismatch')
  WHERE NEW.keyframe_attachment_id IS NOT NULL
    AND NEW.scope <> (
      SELECT i.scope
      FROM attachment a
      JOIN item i ON i.id = a.item_id
      WHERE a.id = NEW.keyframe_attachment_id
    );
END;

-- F8 fix: span é evidência imutável após criação (muda só se apagar o item/criar nova revisão).
CREATE TRIGGER IF NOT EXISTS span_guards_update
BEFORE UPDATE ON span
BEGIN
  SELECT RAISE(ABORT, 'span evidence is immutable; create a new item revision');
END;

-- ---------------------------------------------------------------- embeddings opcionais (pós-gate lexical)

CREATE TABLE IF NOT EXISTS span_embedding (
  span_id      TEXT NOT NULL REFERENCES span(id) ON DELETE CASCADE,
  scope        TEXT NOT NULL,
  model_id     TEXT NOT NULL,
  dim          INTEGER NOT NULL CHECK (dim > 0),
  quantization TEXT NOT NULL CHECK (quantization IN ('float32','int8','binary')),
  vector_blob  BLOB NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (span_id, model_id, dim, quantization)
);

CREATE INDEX IF NOT EXISTS span_embedding_scope_model
  ON span_embedding(scope, model_id, dim, quantization);

-- F5 fix: impede cross-scope em span_embedding
CREATE TRIGGER IF NOT EXISTS span_embedding_scope_guard_insert
BEFORE INSERT ON span_embedding
WHEN NEW.scope <> (SELECT scope FROM span WHERE id = NEW.span_id)
BEGIN
  SELECT RAISE(ABORT, 'span_embedding scope does not match span scope');
END;

CREATE TRIGGER IF NOT EXISTS span_embedding_scope_guard_update
BEFORE UPDATE OF scope, span_id ON span_embedding
WHEN NEW.scope <> (SELECT scope FROM span WHERE id = NEW.span_id)
BEGIN
  SELECT RAISE(ABORT, 'span_embedding scope does not match span scope');
END;

-- ---------------------------------------------------------------- entidades e grafo (opcional; pós-gate híbrido)

CREATE TABLE IF NOT EXISTS entity (
  id            TEXT PRIMARY KEY,
  scope         TEXT NOT NULL,
  kind          TEXT NOT NULL
                CHECK (kind IN ('person','organization','project','place','commitment','event','topic','other')),
  name          TEXT NOT NULL,
  canonical     INTEGER NOT NULL DEFAULT 1 CHECK (canonical IN (0,1)),
  confidence    REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS entity_scope_kind
  ON entity(scope, kind, name);

CREATE TABLE IF NOT EXISTS participant_entity_link (
  id             TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participant(id) ON DELETE CASCADE,
  entity_id      TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  method         TEXT NOT NULL
                 CHECK (method IN ('deterministic','probabilistic','manual')),
  confidence     REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  scope          TEXT NOT NULL,
  reviewed_by    TEXT,
  reviewed_at    INTEGER,
  reverted_at    INTEGER,
  UNIQUE (participant_id, entity_id, scope)
);

CREATE TRIGGER IF NOT EXISTS participant_entity_link_scope_guard_insert
BEFORE INSERT ON participant_entity_link
BEGIN
  SELECT RAISE(ABORT, 'participant_entity_link participant scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM participant WHERE id = NEW.participant_id);

  SELECT RAISE(ABORT, 'participant_entity_link entity scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.entity_id);
END;

CREATE TRIGGER IF NOT EXISTS participant_entity_link_scope_guard_update
BEFORE UPDATE OF scope, participant_id, entity_id ON participant_entity_link
BEGIN
  SELECT RAISE(ABORT, 'participant_entity_link participant scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM participant WHERE id = NEW.participant_id);

  SELECT RAISE(ABORT, 'participant_entity_link entity scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.entity_id);
END;

CREATE TABLE IF NOT EXISTS entity_alias (
  id         TEXT PRIMARY KEY,
  entity_id  TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  alias      TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  UNIQUE (entity_id, alias, source)
);

CREATE TABLE IF NOT EXISTS entity_mention (
  id         TEXT PRIMARY KEY,
  scope      TEXT NOT NULL,
  entity_id  TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  item_id    TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  span_id    TEXT,
  method     TEXT NOT NULL
             CHECK (method IN ('exact','alias','model','manual')),
  confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  FOREIGN KEY (item_id, span_id) REFERENCES span(item_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS entity_mention_unique
  ON entity_mention(entity_id, item_id, COALESCE(span_id, ''), method);

CREATE INDEX IF NOT EXISTS entity_mention_scope_item
  ON entity_mention(scope, item_id);

-- F5 fix: entity_mention precisa ter mesmo escopo que entity e item
CREATE TRIGGER IF NOT EXISTS entity_mention_scope_guard_insert
BEFORE INSERT ON entity_mention
BEGIN
  SELECT RAISE(ABORT, 'entity_mention entity scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.entity_id);

  SELECT RAISE(ABORT, 'entity_mention item scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM item WHERE id = NEW.item_id);
END;

CREATE TRIGGER IF NOT EXISTS entity_mention_scope_guard_update
BEFORE UPDATE OF scope, entity_id, item_id ON entity_mention
BEGIN
  SELECT RAISE(ABORT, 'entity_mention entity scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.entity_id);

  SELECT RAISE(ABORT, 'entity_mention item scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM item WHERE id = NEW.item_id);
END;

-- ---------------------------------------------------------------- fatos bitemporais (append-only, escopo e span travados)

CREATE TABLE IF NOT EXISTS fact (
  id                TEXT PRIMARY KEY,
  scope             TEXT NOT NULL,
  subject_entity_id TEXT NOT NULL REFERENCES entity(id),
  predicate         TEXT NOT NULL,
  object_text       TEXT,
  object_entity_id  TEXT REFERENCES entity(id),
  valid_from        INTEGER,
  valid_to          INTEGER,
  asserted_at       INTEGER NOT NULL,
  ingested_at       INTEGER NOT NULL,
  supersedes_id     TEXT REFERENCES fact(id) ON DELETE SET NULL,
  superseded_by     TEXT REFERENCES fact(id) ON DELETE SET NULL,
  confidence        REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
  status            TEXT NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed','accepted','rejected','superseded','contradicted')),
  source_item_id    TEXT REFERENCES item(id) ON DELETE CASCADE,
  source_span_id    TEXT,
  created_at        INTEGER NOT NULL,
  CHECK (status <> 'accepted' OR source_item_id IS NOT NULL),
  CHECK (object_text IS NOT NULL OR object_entity_id IS NOT NULL),
  CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_to >= valid_from),
  CHECK (supersedes_id IS NULL OR supersedes_id <> id),
  CHECK (superseded_by IS NULL OR superseded_by <> id),
  FOREIGN KEY (source_item_id, source_span_id) REFERENCES span(item_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS fact_scope_subject
  ON fact(scope, subject_entity_id, predicate, valid_from, valid_to);

CREATE INDEX IF NOT EXISTS fact_scope_status
  ON fact(scope, status, ingested_at);

-- F5 fix: valida escopo contra source_item_id, subject_entity_id e object_entity_id
CREATE TRIGGER IF NOT EXISTS fact_scope_guard_insert
BEFORE INSERT ON fact
BEGIN
  SELECT RAISE(ABORT, 'fact scope does not match source item scope')
  WHERE NEW.source_item_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM item WHERE id = NEW.source_item_id);

  SELECT RAISE(ABORT, 'fact scope does not match subject_entity scope')
  WHERE NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.subject_entity_id);

  SELECT RAISE(ABORT, 'fact scope does not match object_entity scope')
  WHERE NEW.object_entity_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.object_entity_id);
END;

CREATE TRIGGER IF NOT EXISTS fact_scope_guard_update
BEFORE UPDATE OF scope, source_item_id, subject_entity_id, object_entity_id ON fact
BEGIN
  SELECT RAISE(ABORT, 'fact scope does not match source item scope')
  WHERE NEW.source_item_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM item WHERE id = NEW.source_item_id);

  SELECT RAISE(ABORT, 'fact scope does not match subject_entity scope')
  WHERE NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.subject_entity_id);

  SELECT RAISE(ABORT, 'fact scope does not match object_entity scope')
  WHERE NEW.object_entity_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM entity WHERE id = NEW.object_entity_id);
END;

-- ---------------------------------------------------------------- citações e ponte unificada com o relembra

CREATE TABLE IF NOT EXISTS citation (
  id         TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL
             CHECK (owner_kind IN ('fact','memory','answer','summary','brief','dossier_claim','comparison_cell','agent_note')),
  owner_id   TEXT NOT NULL,
  item_id    TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  span_id    TEXT,
  quote      TEXT,
  quote_hash TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (item_id, span_id) REFERENCES span(item_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS citation_owner_unique
  ON citation(owner_kind, owner_id, item_id, COALESCE(span_id, ''));

CREATE INDEX IF NOT EXISTS citation_owner
  ON citation(owner_kind, owner_id);

CREATE INDEX IF NOT EXISTS citation_item
  ON citation(item_id);

-- F5 fix: valida escopo de citation contra proprietários estruturados
CREATE TRIGGER IF NOT EXISTS citation_scope_guard_insert
BEFORE INSERT ON citation
BEGIN
  SELECT RAISE(ABORT, 'citation fact owner scope mismatch')
  WHERE NEW.owner_kind = 'fact'
    AND (SELECT scope FROM fact WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'citation dossier_claim owner scope mismatch')
  WHERE NEW.owner_kind = 'dossier_claim'
    AND (SELECT scope FROM dossier_claim WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'citation comparison_cell owner scope mismatch')
  WHERE NEW.owner_kind = 'comparison_cell'
    AND (SELECT scope FROM comparison_cell WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'citation agent_note owner scope mismatch')
  WHERE NEW.owner_kind = 'agent_note'
    AND (SELECT scope FROM item WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);
END;

CREATE TRIGGER IF NOT EXISTS citation_scope_guard_update
BEFORE UPDATE OF owner_kind, owner_id, item_id ON citation
BEGIN
  SELECT RAISE(ABORT, 'citation fact owner scope mismatch')
  WHERE NEW.owner_kind = 'fact'
    AND (SELECT scope FROM fact WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'citation dossier_claim owner scope mismatch')
  WHERE NEW.owner_kind = 'dossier_claim'
    AND (SELECT scope FROM dossier_claim WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'citation comparison_cell owner scope mismatch')
  WHERE NEW.owner_kind = 'comparison_cell'
    AND (SELECT scope FROM comparison_cell WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'citation agent_note owner scope mismatch')
  WHERE NEW.owner_kind = 'agent_note'
    AND (SELECT scope FROM item WHERE id = NEW.owner_id) <> (SELECT scope FROM item WHERE id = NEW.item_id);
END;

CREATE TABLE IF NOT EXISTS memory_citation_bridge (
  id                 TEXT PRIMARY KEY,
  relembra_memory_id TEXT NOT NULL,
  relembra_scope     TEXT NOT NULL,
  relembra_revision  INTEGER NOT NULL CHECK (relembra_revision >= 1),
  fact_id            TEXT REFERENCES fact(id) ON DELETE SET NULL,
  item_id            TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  span_id            TEXT,
  promoted_by        TEXT NOT NULL,
  promoted_at        INTEGER NOT NULL,
  redacted_at        INTEGER,
  FOREIGN KEY (item_id, span_id) REFERENCES span(item_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS memory_bridge_unique
  ON memory_citation_bridge(relembra_memory_id, item_id, COALESCE(span_id, ''));

CREATE INDEX IF NOT EXISTS memory_bridge_item
  ON memory_citation_bridge(item_id, redacted_at);

-- F5 fix: ponte do relembra exige mesmo escopo entre relembra_scope, item e fact
CREATE TRIGGER IF NOT EXISTS memory_bridge_scope_guard_insert
BEFORE INSERT ON memory_citation_bridge
BEGIN
  SELECT RAISE(ABORT, 'memory_citation_bridge item scope mismatch')
  WHERE NEW.relembra_scope <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'memory_citation_bridge fact scope mismatch')
  WHERE NEW.fact_id IS NOT NULL
    AND NEW.relembra_scope <> (SELECT scope FROM fact WHERE id = NEW.fact_id);
END;

CREATE TRIGGER IF NOT EXISTS memory_bridge_scope_guard_update
BEFORE UPDATE OF relembra_scope, fact_id, item_id ON memory_citation_bridge
BEGIN
  SELECT RAISE(ABORT, 'memory_citation_bridge item scope mismatch')
  WHERE NEW.relembra_scope <> (SELECT scope FROM item WHERE id = NEW.item_id);

  SELECT RAISE(ABORT, 'memory_citation_bridge fact scope mismatch')
  WHERE NEW.fact_id IS NOT NULL
    AND NEW.relembra_scope <> (SELECT scope FROM fact WHERE id = NEW.fact_id);
END;

-- ---------------------------------------------------------------- dossiês compilados & matrizes comparativas (Rev 3.1)

-- Camada 2 derivada: todo claim precisa citar >=1 span imutável via dossier_claim_source.
-- Proíbe loops autorreferenciais (dossier_topic/wiki->wiki) e propaga 'stale' + trilha de purga.
CREATE TABLE IF NOT EXISTS dossier (
  id                      TEXT PRIMARY KEY,
  scope                   TEXT NOT NULL,
  slug                    TEXT NOT NULL,
  title                   TEXT NOT NULL,
  topic_kind              TEXT NOT NULL
                          CHECK (topic_kind IN ('topic','entity','technology','architecture','project')),
  status                  TEXT NOT NULL DEFAULT 'rebuilding'
                          CHECK (status IN ('fresh','stale','rebuilding','archived')),
  stale_reason            TEXT,
  body_markdown           TEXT NOT NULL,
  compiled_at             INTEGER NOT NULL,
  compiler_model          TEXT,
  compiler_prompt_version TEXT,
  updated_at              INTEGER NOT NULL,
  UNIQUE (scope, slug)
);

CREATE INDEX IF NOT EXISTS dossier_scope_status
  ON dossier(scope, status, updated_at);

-- F6 & F8 fix: um dossier nunca nasce 'fresh' vazio nem transiciona para 'fresh'
-- enquanto tiver claims 'draft'/'stale' ou 0 claims apoiados.
CREATE TRIGGER IF NOT EXISTS dossier_guards_insert
BEFORE INSERT ON dossier
WHEN NEW.status = 'fresh'
BEGIN
  SELECT RAISE(ABORT, 'new dossier must start rebuilding before attaching supported claims');
END;

CREATE TRIGGER IF NOT EXISTS dossier_guards_update
BEFORE UPDATE OF scope, status ON dossier
BEGIN
  SELECT RAISE(ABORT, 'dossier scope is immutable')
  WHERE NEW.scope <> OLD.scope;

  SELECT RAISE(ABORT, 'dossier cannot become fresh without supported claims or with draft/stale claims')
  WHERE NEW.status = 'fresh'
    AND (
      NOT EXISTS (
        SELECT 1 FROM dossier_claim dc
        WHERE dc.dossier_id = NEW.id AND dc.claim_status IN ('supported','contradicted')
      )
      OR EXISTS (
        SELECT 1 FROM dossier_claim dc
        WHERE dc.dossier_id = NEW.id AND dc.claim_status IN ('draft','stale')
      )
    );
END;

CREATE TABLE IF NOT EXISTS dossier_claim (
  id           TEXT PRIMARY KEY,
  dossier_id   TEXT NOT NULL REFERENCES dossier(id) ON DELETE CASCADE,
  scope        TEXT NOT NULL,
  ordinal      INTEGER NOT NULL CHECK (ordinal >= 0),
  claim_text   TEXT NOT NULL,
  claim_status TEXT NOT NULL DEFAULT 'draft'
               CHECK (claim_status IN ('draft','supported','contradicted','stale','retracted')),
  confidence   REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (dossier_id, ordinal)
);

CREATE INDEX IF NOT EXISTS dossier_claim_scope_status
  ON dossier_claim(scope, claim_status);

-- F4 & F6 fix: escopo imutável + 'supported' exige >=1 fonte em dossier_claim_source
CREATE TRIGGER IF NOT EXISTS dossier_claim_guards_insert
BEFORE INSERT ON dossier_claim
BEGIN
  SELECT RAISE(ABORT, 'dossier_claim scope does not match dossier scope')
  WHERE NEW.scope <> (SELECT scope FROM dossier WHERE id = NEW.dossier_id);

  SELECT RAISE(ABORT, 'supported dossier_claim requires at least one dossier_claim_source')
  WHERE NEW.claim_status = 'supported';
END;

CREATE TRIGGER IF NOT EXISTS dossier_claim_guards_update
BEFORE UPDATE OF scope, dossier_id, claim_status ON dossier_claim
BEGIN
  SELECT RAISE(ABORT, 'dossier_claim scope is immutable')
  WHERE NEW.scope <> OLD.scope;

  SELECT RAISE(ABORT, 'dossier_claim scope does not match dossier scope')
  WHERE NEW.scope <> (SELECT scope FROM dossier WHERE id = NEW.dossier_id);

  SELECT RAISE(ABORT, 'supported dossier_claim requires at least one dossier_claim_source')
  WHERE NEW.claim_status = 'supported'
    AND NOT EXISTS (SELECT 1 FROM dossier_claim_source WHERE claim_id = NEW.id);
END;

CREATE TABLE IF NOT EXISTS dossier_claim_source (
  id              TEXT PRIMARY KEY,
  claim_id        TEXT NOT NULL REFERENCES dossier_claim(id) ON DELETE CASCADE,
  item_id         TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  span_id         TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK (source_revision >= 1),
  created_at      INTEGER NOT NULL,
  UNIQUE (claim_id, item_id, span_id),
  FOREIGN KEY (item_id, span_id) REFERENCES span(item_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS dossier_claim_source_item
  ON dossier_claim_source(item_id, span_id);

-- F7 & F8 fix: proíbe fontes inativas/soft-deleted (item OU artifact) e bloqueia loops dossier_topic/source='dossier'
CREATE TRIGGER IF NOT EXISTS dossier_claim_source_guard_insert
BEFORE INSERT ON dossier_claim_source
BEGIN
  SELECT RAISE(ABORT, 'dossier_claim_source scope mismatch, inactive source, or compiled-dossier loop')
  WHERE NOT EXISTS (
    SELECT 1
    FROM dossier_claim dc
    JOIN item i ON i.id = NEW.item_id
    LEFT JOIN artifact a ON a.id = i.artifact_id
    LEFT JOIN conversation c ON c.id = i.conversation_id
    WHERE dc.id = NEW.claim_id
      AND dc.scope = i.scope
      AND i.deleted_at IS NULL
      AND i.branch_status = 'canonical'
      AND (a.id IS NULL OR a.deleted_at IS NULL)
      AND (c.id IS NULL OR c.kind <> 'dossier_topic')
      AND lower(i.source) NOT IN ('dossier','comparison')
  );
END;

CREATE TRIGGER IF NOT EXISTS dossier_claim_source_guard_update
BEFORE UPDATE OF claim_id, item_id, span_id ON dossier_claim_source
BEGIN
  SELECT RAISE(ABORT, 'dossier_claim_source scope mismatch, inactive source, or compiled-dossier loop')
  WHERE NOT EXISTS (
    SELECT 1
    FROM dossier_claim dc
    JOIN item i ON i.id = NEW.item_id
    LEFT JOIN artifact a ON a.id = i.artifact_id
    LEFT JOIN conversation c ON c.id = i.conversation_id
    WHERE dc.id = NEW.claim_id
      AND dc.scope = i.scope
      AND i.deleted_at IS NULL
      AND i.branch_status = 'canonical'
      AND (a.id IS NULL OR a.deleted_at IS NULL)
      AND (c.id IS NULL OR c.kind <> 'dossier_topic')
      AND lower(i.source) NOT IN ('dossier','comparison')
  );
END;

-- F10 fix: trilha durável de purga (IDs apenas, zero texto!) garantindo que apagar um item/span
-- jamais perca o ponteiro para textos derivados em dossier/claim/comparison_cell.
CREATE TABLE IF NOT EXISTS derived_purge_trail (
  id             TEXT PRIMARY KEY,
  scope          TEXT NOT NULL,
  derived_kind   TEXT NOT NULL CHECK (derived_kind IN ('dossier','dossier_claim','comparison_matrix','comparison_cell')),
  derived_id     TEXT NOT NULL,
  purged_item_id TEXT NOT NULL,
  recorded_at    INTEGER NOT NULL,
  cleared_at     INTEGER
);

CREATE INDEX IF NOT EXISTS derived_purge_trail_pending
  ON derived_purge_trail(scope, cleared_at, derived_kind);

CREATE TRIGGER IF NOT EXISTS dossier_claim_source_stale_ad
AFTER DELETE ON dossier_claim_source
BEGIN
  INSERT OR IGNORE INTO derived_purge_trail(id, scope, derived_kind, derived_id, purged_item_id, recorded_at)
  SELECT
    'dpt_dc_' || OLD.claim_id || '_' || OLD.item_id,
    dc.scope,
    'dossier_claim',
    dc.id,
    OLD.item_id,
    CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM dossier_claim dc
  WHERE dc.id = OLD.claim_id;

  INSERT OR IGNORE INTO derived_purge_trail(id, scope, derived_kind, derived_id, purged_item_id, recorded_at)
  SELECT
    'dpt_d_' || dc.dossier_id || '_' || OLD.item_id,
    dc.scope,
    'dossier',
    dc.dossier_id,
    OLD.item_id,
    CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM dossier_claim dc
  WHERE dc.id = OLD.claim_id;

  UPDATE dossier_claim
  SET claim_status = 'stale'
  WHERE id = OLD.claim_id
    AND claim_status <> 'retracted';

  UPDATE dossier
  SET status = 'stale',
      stale_reason = COALESCE(stale_reason, 'source_deleted')
  WHERE id = (SELECT dossier_id FROM dossier_claim WHERE id = OLD.claim_id)
    AND status <> 'archived';
END;

CREATE TRIGGER IF NOT EXISTS item_stale_dossiers_au
AFTER UPDATE OF deleted_at, branch_status ON item
WHEN NEW.deleted_at IS NOT NULL OR NEW.branch_status <> 'canonical'
BEGIN
  UPDATE dossier_claim
  SET claim_status = 'stale'
  WHERE claim_status <> 'retracted'
    AND id IN (SELECT claim_id FROM dossier_claim_source WHERE item_id = NEW.id);

  UPDATE dossier
  SET status = 'stale',
      stale_reason = 'source_hidden_or_superseded'
  WHERE status <> 'archived'
    AND id IN (
      SELECT dc.dossier_id
      FROM dossier_claim dc
      JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
      WHERE dcs.item_id = NEW.id
    );
END;

CREATE TRIGGER IF NOT EXISTS item_new_rev_stale_dossiers_ai
AFTER INSERT ON item
WHEN NEW.artifact_id IS NOT NULL
 AND NEW.deleted_at IS NULL
 AND NEW.branch_status = 'canonical'
BEGIN
  UPDATE dossier_claim
  SET claim_status = 'stale'
  WHERE claim_status <> 'retracted'
    AND id IN (
      SELECT dcs.claim_id
      FROM dossier_claim_source dcs
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.artifact_id
        AND i.id <> NEW.id
    );

  UPDATE dossier
  SET status = 'stale',
      stale_reason = 'newer_source_revision'
  WHERE status <> 'archived'
    AND id IN (
      SELECT dc.dossier_id
      FROM dossier_claim dc
      JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.artifact_id
        AND i.id <> NEW.id
    );
END;

-- F8 fix: promoção de draft -> canonical também marca dossiês antigos do mesmo artefato como stale
CREATE TRIGGER IF NOT EXISTS item_promote_to_canonical_stale_au
AFTER UPDATE OF branch_status ON item
WHEN OLD.branch_status <> 'canonical'
 AND NEW.branch_status = 'canonical'
 AND NEW.deleted_at IS NULL
 AND NEW.artifact_id IS NOT NULL
BEGIN
  UPDATE dossier_claim
  SET claim_status = 'stale'
  WHERE claim_status <> 'retracted'
    AND id IN (
      SELECT dcs.claim_id
      FROM dossier_claim_source dcs
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.artifact_id
        AND i.id <> NEW.id
    );

  UPDATE dossier
  SET status = 'stale',
      stale_reason = 'newer_source_revision'
  WHERE status <> 'archived'
    AND id IN (
      SELECT dc.dossier_id
      FROM dossier_claim dc
      JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.artifact_id
        AND i.id <> NEW.id
    );
END;

-- F8 fix: soft-delete no artifact + freshness_status incluindo 'archived_only'
CREATE TRIGGER IF NOT EXISTS artifact_soft_delete_stale_au
AFTER UPDATE OF deleted_at ON artifact
WHEN NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE dossier_claim
  SET claim_status = 'stale'
  WHERE claim_status <> 'retracted'
    AND id IN (
      SELECT dcs.claim_id
      FROM dossier_claim_source dcs
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.id
    );

  UPDATE dossier
  SET status = 'stale',
      stale_reason = 'artifact_deleted'
  WHERE status <> 'archived'
    AND id IN (
      SELECT dc.dossier_id
      FROM dossier_claim dc
      JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.id
    );

  UPDATE comparison_matrix
  SET status = 'stale',
      stale_reason = 'artifact_deleted'
  WHERE status <> 'archived'
    AND id IN (SELECT matrix_id FROM comparison_cell WHERE artifact_id = NEW.id);

  UPDATE comparison_cell
  SET verdict_status = 'stale'
  WHERE artifact_id = NEW.id
    AND verdict_status = 'verified';
END;

CREATE TRIGGER IF NOT EXISTS artifact_freshness_stale_dossiers_au
AFTER UPDATE OF freshness_status ON artifact
WHEN NEW.freshness_status IN ('stale','superseded','unreachable','archived_only')
BEGIN
  UPDATE dossier_claim
  SET claim_status = 'stale'
  WHERE claim_status <> 'retracted'
    AND id IN (
      SELECT dcs.claim_id
      FROM dossier_claim_source dcs
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.id
    );

  UPDATE dossier
  SET status = 'stale',
      stale_reason = 'artifact_freshness_changed'
  WHERE status <> 'archived'
    AND id IN (
      SELECT dc.dossier_id
      FROM dossier_claim dc
      JOIN dossier_claim_source dcs ON dcs.claim_id = dc.id
      JOIN item i ON i.id = dcs.item_id
      WHERE i.artifact_id = NEW.id
    );
END;

CREATE TABLE IF NOT EXISTS comparison_matrix (
  id            TEXT PRIMARY KEY,
  scope         TEXT NOT NULL,
  slug          TEXT NOT NULL,
  title         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'fresh'
                CHECK (status IN ('fresh','stale','archived')),
  stale_reason  TEXT,
  criteria_json TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (scope, slug)
);

-- F4 fix: scope imutável em comparison_matrix
CREATE TRIGGER IF NOT EXISTS comparison_matrix_scope_guard_update
BEFORE UPDATE OF scope ON comparison_matrix
WHEN NEW.scope <> OLD.scope
BEGIN
  SELECT RAISE(ABORT, 'comparison_matrix scope is immutable');
END;

CREATE TABLE IF NOT EXISTS comparison_cell (
  id             TEXT PRIMARY KEY,
  matrix_id      TEXT NOT NULL REFERENCES comparison_matrix(id) ON DELETE CASCADE,
  scope          TEXT NOT NULL,
  artifact_id    TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  criterion_key  TEXT NOT NULL,
  value_text     TEXT NOT NULL,
  verdict_status TEXT NOT NULL DEFAULT 'verified'
                 CHECK (verdict_status IN ('verified','inferred','missing','contradicted','stale')),
  item_id        TEXT REFERENCES item(id) ON DELETE SET NULL,
  span_id        TEXT,
  updated_at     INTEGER NOT NULL,
  UNIQUE (matrix_id, artifact_id, criterion_key),
  CHECK (item_id IS NOT NULL OR span_id IS NULL),
  CHECK (verdict_status <> 'verified' OR (item_id IS NOT NULL AND span_id IS NOT NULL)),
  FOREIGN KEY (item_id, span_id) REFERENCES span(item_id, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS comparison_cell_item
  ON comparison_cell(item_id, span_id);

-- F4 & F11 fix: valida escopo, imutabilidade de scope, item vivo e pertence ao artifact_id da célula
CREATE TRIGGER IF NOT EXISTS comparison_cell_scope_guards_insert
BEFORE INSERT ON comparison_cell
BEGIN
  SELECT RAISE(ABORT, 'comparison_cell matrix scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM comparison_matrix WHERE id = NEW.matrix_id);

  SELECT RAISE(ABORT, 'comparison_cell artifact scope mismatch or deleted')
  WHERE NOT EXISTS (
    SELECT 1 FROM artifact a WHERE a.id = NEW.artifact_id AND a.scope = NEW.scope AND a.deleted_at IS NULL
  );

  SELECT RAISE(ABORT, 'comparison_cell item scope/liveness/artifact mismatch')
  WHERE NEW.item_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM item i
      WHERE i.id = NEW.item_id
        AND i.scope = NEW.scope
        AND i.deleted_at IS NULL
        AND i.branch_status = 'canonical'
        AND (i.artifact_id IS NULL OR i.artifact_id = NEW.artifact_id)
    );
END;

CREATE TRIGGER IF NOT EXISTS comparison_cell_scope_guards_update
BEFORE UPDATE OF matrix_id, scope, artifact_id, item_id, span_id ON comparison_cell
BEGIN
  SELECT RAISE(ABORT, 'comparison_cell scope is immutable')
  WHERE NEW.scope <> OLD.scope;

  SELECT RAISE(ABORT, 'comparison_cell matrix scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM comparison_matrix WHERE id = NEW.matrix_id);

  SELECT RAISE(ABORT, 'comparison_cell artifact scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id);

  SELECT RAISE(ABORT, 'comparison_cell item scope/liveness/artifact mismatch')
  WHERE NEW.item_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM item i
      WHERE i.id = NEW.item_id
        AND i.scope = NEW.scope
        AND i.deleted_at IS NULL
        AND i.branch_status = 'canonical'
        AND (i.artifact_id IS NULL OR i.artifact_id = NEW.artifact_id)
    );
END;

CREATE TRIGGER IF NOT EXISTS item_stale_comparison_bd
BEFORE DELETE ON item
BEGIN
  INSERT OR IGNORE INTO derived_purge_trail(id, scope, derived_kind, derived_id, purged_item_id, recorded_at)
  SELECT
    'dpt_cc_' || id || '_' || OLD.id,
    scope,
    'comparison_cell',
    id,
    OLD.id,
    CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM comparison_cell
  WHERE item_id = OLD.id;

  INSERT OR IGNORE INTO derived_purge_trail(id, scope, derived_kind, derived_id, purged_item_id, recorded_at)
  SELECT
    'dpt_cm_' || matrix_id || '_' || OLD.id,
    scope,
    'comparison_matrix',
    matrix_id,
    OLD.id,
    CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM comparison_cell
  WHERE item_id = OLD.id;

  UPDATE comparison_matrix
  SET status = 'stale',
      stale_reason = 'source_deleted'
  WHERE status <> 'archived'
    AND id IN (SELECT matrix_id FROM comparison_cell WHERE item_id = OLD.id);

  UPDATE comparison_cell
  SET verdict_status = CASE WHEN verdict_status = 'missing' THEN 'missing' ELSE 'stale' END,
      item_id = NULL,
      span_id = NULL
  WHERE item_id = OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS span_stale_comparison_bd
BEFORE DELETE ON span
BEGIN
  UPDATE comparison_matrix
  SET status = 'stale',
      stale_reason = 'source_deleted'
  WHERE status <> 'archived'
    AND id IN (SELECT matrix_id FROM comparison_cell WHERE item_id = OLD.item_id AND span_id = OLD.id);

  UPDATE comparison_cell
  SET verdict_status = CASE WHEN verdict_status = 'missing' THEN 'missing' ELSE 'stale' END,
      item_id = NULL,
      span_id = NULL
  WHERE item_id = OLD.item_id
    AND span_id = OLD.id;
END;

-- F11 fix: deleting an artifact (even with inferred/missing cells) marks parent comparison_matrix stale!
CREATE TRIGGER IF NOT EXISTS comparison_cell_cascade_stale_ad
AFTER DELETE ON comparison_cell
BEGIN
  UPDATE comparison_matrix
  SET status = 'stale',
      stale_reason = COALESCE(stale_reason, 'artifact_or_cell_deleted')
  WHERE id = OLD.matrix_id
    AND status <> 'archived';
END;

CREATE TRIGGER IF NOT EXISTS item_stale_comparison_au
AFTER UPDATE OF deleted_at, branch_status ON item
WHEN NEW.deleted_at IS NOT NULL OR NEW.branch_status <> 'canonical'
BEGIN
  UPDATE comparison_matrix
  SET status = 'stale',
      stale_reason = 'source_hidden_or_superseded'
  WHERE status <> 'archived'
    AND id IN (SELECT matrix_id FROM comparison_cell WHERE item_id = NEW.id);

  UPDATE comparison_cell
  SET verdict_status = 'stale'
  WHERE item_id = NEW.id
    AND verdict_status = 'verified';
END;

CREATE TRIGGER IF NOT EXISTS artifact_freshness_stale_comparison_au
AFTER UPDATE OF freshness_status ON artifact
WHEN NEW.freshness_status IN ('stale','superseded','unreachable','archived_only')
BEGIN
  UPDATE comparison_matrix
  SET status = 'stale',
      stale_reason = 'artifact_freshness_changed'
  WHERE status <> 'archived'
    AND id IN (SELECT matrix_id FROM comparison_cell WHERE artifact_id = NEW.id);

  UPDATE comparison_cell
  SET verdict_status = 'stale'
  WHERE artifact_id = NEW.id
    AND verdict_status = 'verified';
END;

-- ---------------------------------------------------------------- links pendentes, capability URLs e métrica de uso (Rev 3.1)

CREATE TABLE IF NOT EXISTS unresolved_link (
  id                   TEXT PRIMARY KEY,
  scope                TEXT NOT NULL,
  from_item_id         TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  raw_target           TEXT NOT NULL,
  target_kind          TEXT NOT NULL
                       CHECK (target_kind IN ('wikilink','url','github_repo','arxiv','doi','path')),
  canonical_target_key TEXT,
  resolved_artifact_id TEXT REFERENCES artifact(id) ON DELETE SET NULL,
  created_at           INTEGER NOT NULL,
  resolved_at          INTEGER,
  UNIQUE (scope, from_item_id, target_kind, raw_target)
);

CREATE INDEX IF NOT EXISTS unresolved_link_pending
  ON unresolved_link(scope, canonical_target_key)
  WHERE resolved_artifact_id IS NULL;

CREATE TRIGGER IF NOT EXISTS unresolved_link_guards_insert
BEFORE INSERT ON unresolved_link
BEGIN
  SELECT RAISE(ABORT, 'unresolved_link from_item_id scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM item WHERE id = NEW.from_item_id);

  SELECT RAISE(ABORT, 'unresolved_link resolved_artifact_id scope mismatch')
  WHERE NEW.resolved_artifact_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.resolved_artifact_id);
END;

CREATE TRIGGER IF NOT EXISTS unresolved_link_guards_update
BEFORE UPDATE OF scope, from_item_id, resolved_artifact_id ON unresolved_link
BEGIN
  SELECT RAISE(ABORT, 'unresolved_link from_item_id scope mismatch')
  WHERE NEW.scope <> (SELECT scope FROM item WHERE id = NEW.from_item_id);

  SELECT RAISE(ABORT, 'unresolved_link resolved_artifact_id scope mismatch')
  WHERE NEW.resolved_artifact_id IS NOT NULL
    AND NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.resolved_artifact_id);
END;

-- F13 fix: TTL máximo 300s (300000 ms), exige item vivo e impede reabrir consumed_at
CREATE TABLE IF NOT EXISTS attachment_ticket (
  ticket_id     TEXT PRIMARY KEY,
  scope         TEXT NOT NULL,
  principal_id  TEXT NOT NULL,
  attachment_id TEXT NOT NULL REFERENCES attachment(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  consumed_at   INTEGER,
  CHECK (expires_at > created_at AND (expires_at - created_at) <= 300000)
);

CREATE INDEX IF NOT EXISTS attachment_ticket_exp
  ON attachment_ticket(expires_at, consumed_at);

CREATE TRIGGER IF NOT EXISTS attachment_ticket_scope_guard_insert
BEFORE INSERT ON attachment_ticket
BEGIN
  SELECT RAISE(ABORT, 'attachment_ticket scope mismatch or inactive attachment item')
  WHERE NOT EXISTS (
    SELECT 1
    FROM attachment a
    JOIN item i ON i.id = a.item_id
    LEFT JOIN artifact art ON art.id = i.artifact_id
    WHERE a.id = NEW.attachment_id
      AND i.scope = NEW.scope
      AND i.deleted_at IS NULL
      AND i.branch_status = 'canonical'
      AND (art.id IS NULL OR art.deleted_at IS NULL)
  );
END;

CREATE TRIGGER IF NOT EXISTS attachment_ticket_scope_guard_update
BEFORE UPDATE OF scope, attachment_id, consumed_at ON attachment_ticket
BEGIN
  SELECT RAISE(ABORT, 'attachment_ticket scope mismatch')
  WHERE NEW.scope <> (
    SELECT i.scope
    FROM attachment a
    JOIN item i ON i.id = a.item_id
    WHERE a.id = NEW.attachment_id
  );

  SELECT RAISE(ABORT, 'attachment_ticket already consumed; cannot reset or overwrite consumed_at')
  WHERE OLD.consumed_at IS NOT NULL
    AND COALESCE(NEW.consumed_at, -1) <> OLD.consumed_at;
END;

CREATE TABLE IF NOT EXISTS artifact_usage (
  id          TEXT PRIMARY KEY,
  scope       TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  action      TEXT NOT NULL
              CHECK (action IN ('search_hit','brief_cited','dossier_cited','compare_cited','opened_ui')),
  actor_kind  TEXT NOT NULL CHECK (actor_kind IN ('human','agent')),
  at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS artifact_usage_scope_art
  ON artifact_usage(scope, artifact_id, at);

CREATE TRIGGER IF NOT EXISTS artifact_usage_scope_guard_insert
BEFORE INSERT ON artifact_usage
WHEN NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id)
BEGIN
  SELECT RAISE(ABORT, 'artifact_usage scope does not match artifact scope');
END;

CREATE TRIGGER IF NOT EXISTS artifact_usage_scope_guard_update
BEFORE UPDATE OF scope, artifact_id ON artifact_usage
WHEN NEW.scope <> (SELECT scope FROM artifact WHERE id = NEW.artifact_id)
BEGIN
  SELECT RAISE(ABORT, 'artifact_usage scope does not match artifact scope');
END;

-- ---------------------------------------------------------------- apagamento (4 estados verificáveis + prova WAL)

CREATE TABLE IF NOT EXISTS deletion_ledger (
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  completed_at INTEGER,
  reason       TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','running','done','partial','failed')),
  proof_json   TEXT
);

CREATE TABLE IF NOT EXISTS deletion_target (
  id          TEXT PRIMARY KEY,
  ledger_id   TEXT NOT NULL REFERENCES deletion_ledger(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL
              CHECK (target_kind IN (
                'envelope','envelope_key','item','span','attachment',
                'fts','span_fts','trigram','vector','graph','fact',
                'relembra_memory','citation','eval','wal_truncate','carrier','backup',
                'artifact','capture_event','ingest_job','dossier','comparison','unresolved_link'
              )),
  target_id   TEXT NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending'
              CHECK (state IN ('pending','hidden','unindexed','envelope_shredded','wal_purged','purged','unsupported','failed')),
  proof_kind  TEXT
              CHECK (proof_kind IS NULL OR proof_kind IN (
                'search','scan','vacuum','wal_checkpoint_truncate','key_zeroized','relembra_redact','rebuild','restore','provider','none'
              )),
  detail      TEXT,
  updated_at  INTEGER NOT NULL,
  UNIQUE (ledger_id, target_kind, target_id)
);

-- ---------------------------------------------------------------- avaliação (holdout selado, cutoff, classes de dano)

CREATE TABLE IF NOT EXISTS eval_question (
  id           TEXT PRIMARY KEY,
  question     TEXT NOT NULL,
  answer_gold  TEXT NOT NULL,
  as_of        INTEGER,
  cutoff_at    INTEGER,
  future_only  INTEGER NOT NULL DEFAULT 0 CHECK (future_only IN (0,1)),
  valid_from   INTEGER,
  valid_to     INTEGER,
  category     TEXT NOT NULL
               CHECK (category IN (
                 'extraction','multi_session','temporal','update','abstention','citation','aggregation','contradiction',
                 'video_visual','repo_architecture','freshness','comparison','clean_room'
               )),
  difficulty   TEXT NOT NULL DEFAULT 'medium'
               CHECK (difficulty IN ('easy','medium','hard')),
  source_scope TEXT,
  split        TEXT NOT NULL DEFAULT 'dev'
               CHECK (split IN ('dev','test','holdout','synthetic')),
  notes        TEXT,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS eval_evidence (
  id          TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES eval_question(id) ON DELETE CASCADE,
  item_id     TEXT REFERENCES item(id) ON DELETE CASCADE,
  span_id     TEXT,
  quote       TEXT NOT NULL,
  FOREIGN KEY (item_id, span_id) REFERENCES span(item_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS eval_evidence_unique
  ON eval_evidence(question_id, COALESCE(item_id, ''), COALESCE(span_id, ''), quote);

CREATE TABLE IF NOT EXISTS eval_run (
  id                TEXT PRIMARY KEY,
  pipeline          TEXT NOT NULL,
  model             TEXT,
  prompt_version    TEXT,
  judge_config_hash TEXT,
  corpus_hash       TEXT NOT NULL,
  started_at        INTEGER NOT NULL,
  finished_at       INTEGER,
  metrics_json      TEXT,
  cost_usd          REAL
);

CREATE TABLE IF NOT EXISTS eval_result (
  id                 TEXT PRIMARY KEY,
  run_id             TEXT NOT NULL REFERENCES eval_run(id) ON DELETE CASCADE,
  question_id        TEXT NOT NULL REFERENCES eval_question(id) ON DELETE CASCADE,
  answer             TEXT,
  verdict            TEXT CHECK (verdict IN ('correct','partial','incorrect','abstained_correct','abstained_incorrect','judge_error')),
  citation_precision REAL,
  citation_recall    REAL,
  latency_ms         INTEGER,
  cost_usd           REAL,
  harm_class         TEXT
                     CHECK (harm_class IS NULL OR harm_class IN ('none','stale','wrong_person','wrong_fact','unsupported','privacy','injection')),
  judge              TEXT,
  judge_blind        INTEGER NOT NULL DEFAULT 1 CHECK (judge_blind IN (0,1)),
  error              TEXT,
  UNIQUE (run_id, question_id)
);

-- ---------------------------------------------------------------- auditoria de leitura e egress

CREATE TABLE IF NOT EXISTS audit_read (
  id           TEXT PRIMARY KEY,
  at           INTEGER NOT NULL,
  actor        TEXT NOT NULL,
  action       TEXT NOT NULL
               CHECK (action IN (
                 'search','ask','brief','timeline','export','mcp_call','shred',
                 'ingest','compare','dossier_read','dossier_compile','refresh_check','license_block','ssrf_block'
               )),
  scope        TEXT NOT NULL,
  query_hash   TEXT,
  result_count INTEGER,
  egress       INTEGER NOT NULL DEFAULT 0 CHECK (egress IN (0,1)),
  detail       TEXT
);

CREATE INDEX IF NOT EXISTS audit_read_at
  ON audit_read(at, scope);

CREATE TABLE IF NOT EXISTS security_audit_event (
  id         TEXT PRIMARY KEY,
  at         INTEGER NOT NULL,
  actor      TEXT NOT NULL,
  event_type TEXT NOT NULL,
  scope      TEXT,
  outcome    TEXT NOT NULL,
  detail     TEXT
);

CREATE INDEX IF NOT EXISTS idx_security_audit_at
  ON security_audit_event(at DESC);

-- ---------------------------------------------------------------- views

CREATE VIEW IF NOT EXISTS item_live AS
SELECT *
FROM item
WHERE deleted_at IS NULL
  AND branch_status = 'canonical';

CREATE VIEW IF NOT EXISTS fact_current AS
SELECT f.*
FROM fact f
JOIN item i ON i.id = f.source_item_id
WHERE f.status = 'accepted'
  AND f.scope = i.scope
  AND f.superseded_by IS NULL
  AND (f.valid_from IS NULL OR f.valid_from <= CAST(unixepoch('subsec') * 1000 AS INTEGER))
  AND (f.valid_to IS NULL OR f.valid_to > CAST(unixepoch('subsec') * 1000 AS INTEGER))
  AND i.deleted_at IS NULL
  AND i.branch_status = 'canonical';

-- F2 & F8 fix: allowlist clean-room em AMBOS os níveis (item e span), respeitando artifact.deleted_at IS NULL
-- e nunca herdando tier permissivo do artifact para itens com clean_room_tier = 'unknown'.
CREATE VIEW IF NOT EXISTS v_clean_room_items AS
SELECT
  i.*,
  a.modality AS artifact_modality,
  a.canonical_key AS artifact_canonical_key,
  a.freshness_status AS artifact_freshness_status,
  COALESCE(i.license_spdx, a.license_spdx) AS artifact_license_spdx,
  COALESCE(i.clean_room_tier, 'unknown') AS artifact_clean_room_tier
FROM item i
LEFT JOIN artifact a ON a.id = i.artifact_id
LEFT JOIN scope_policy sp ON sp.scope = i.scope
WHERE i.deleted_at IS NULL
  AND i.branch_status = 'canonical'
  AND (a.id IS NULL OR a.deleted_at IS NULL)
  AND NOT (
    COALESCE(sp.clean_room_mode, 'standard') = 'standard'
    AND a.id IS NOT NULL
    AND a.modality IN ('github_repo', 'local_doc')
    AND COALESCE(i.clean_room_tier, 'unknown') IN ('unlicensed', 'proprietary', 'unknown')
  )
  AND NOT (
    COALESCE(sp.clean_room_mode, 'standard') = 'strict_mit'
    AND (
      (
        a.id IS NOT NULL
        AND a.modality IN ('github_repo', 'local_doc')
        AND (
          COALESCE(i.clean_room_tier, 'unknown') IN ('unlicensed', 'proprietary', 'unknown')
          OR (
            COALESCE(i.clean_room_tier, 'unknown') NOT IN ('permissive', 'owner_authored')
            AND i.kind <> 'github_release'
          )
        )
      )
      OR (i.kind IN ('github_ast_map', 'github_doc') AND a.id IS NULL)
    )
  );

CREATE VIEW IF NOT EXISTS v_clean_room_spans AS
SELECT
  s.*,
  i.kind AS item_kind,
  i.trust AS item_trust,
  i.ingested_at AS item_ingested_at,
  i.git_commit_sha AS item_git_commit_sha,
  i.artifact_id,
  i.artifact_modality,
  i.artifact_canonical_key,
  i.artifact_freshness_status,
  i.artifact_license_spdx,
  i.artifact_clean_room_tier
FROM span s
JOIN v_clean_room_items i ON i.id = s.item_id AND i.scope = s.scope;

CREATE VIEW IF NOT EXISTS v_cemetery_stats AS
SELECT
  a.scope,
  a.modality,
  COUNT(DISTINCT a.id) AS total_artifacts,
  COUNT(DISTINCT CASE WHEN u.artifact_id IS NOT NULL THEN a.id END) AS used_artifacts,
  ROUND(
    CAST(COUNT(DISTINCT CASE WHEN u.artifact_id IS NOT NULL THEN a.id END) AS REAL) /
    MAX(1, COUNT(DISTINCT a.id)),
    4
  ) AS reuse_rate
FROM artifact a
LEFT JOIN artifact_usage u ON u.artifact_id = a.id AND u.scope = a.scope
WHERE a.deleted_at IS NULL
GROUP BY a.scope, a.modality;

-- ---------------------------------------------------------------- FTS5 contentful com secure-delete (imune a rebuild/integrity-check(1))

CREATE VIRTUAL TABLE IF NOT EXISTS item_fts USING fts5(
  text,
  context_header,
  author_raw,
  conversation_title,
  tokenize='unicode61 remove_diacritics 2'
);

INSERT INTO item_fts(item_fts, rank) VALUES('secure-delete', 1);

CREATE TRIGGER IF NOT EXISTS item_fts_ai AFTER INSERT ON item
WHEN new.deleted_at IS NULL AND new.branch_status = 'canonical'
BEGIN
  INSERT INTO item_fts(rowid, text, context_header, author_raw, conversation_title)
  VALUES (new.seq, new.text, new.context_header, new.author_raw, new.conversation_title);
END;

CREATE TRIGGER IF NOT EXISTS item_fts_ad AFTER DELETE ON item
BEGIN
  DELETE FROM item_fts WHERE rowid = old.seq;
END;

CREATE TRIGGER IF NOT EXISTS item_fts_au AFTER UPDATE ON item BEGIN
  DELETE FROM item_fts WHERE rowid = old.seq;
  INSERT INTO item_fts(rowid, text, context_header, author_raw, conversation_title)
  SELECT new.seq, new.text, new.context_header, new.author_raw, new.conversation_title
  WHERE new.deleted_at IS NULL AND new.branch_status = 'canonical';
END;

CREATE VIRTUAL TABLE IF NOT EXISTS span_fts USING fts5(
  text,
  context_header,
  section_path,
  tokenize='unicode61 remove_diacritics 2'
);

INSERT INTO span_fts(span_fts, rank) VALUES('secure-delete', 1);

CREATE TRIGGER IF NOT EXISTS span_fts_ai AFTER INSERT ON span
WHEN EXISTS (SELECT 1 FROM item WHERE id = new.item_id AND deleted_at IS NULL AND branch_status = 'canonical')
BEGIN
  INSERT INTO span_fts(rowid, text, context_header, section_path)
  VALUES (new.seq, new.text, new.context_header, new.section_path);
END;

CREATE TRIGGER IF NOT EXISTS span_fts_ad AFTER DELETE ON span
BEGIN
  DELETE FROM span_fts WHERE rowid = old.seq;
END;

CREATE TRIGGER IF NOT EXISTS span_fts_au AFTER UPDATE ON span BEGIN
  DELETE FROM span_fts WHERE rowid = old.seq;
  INSERT INTO span_fts(rowid, text, context_header, section_path)
  SELECT new.seq, new.text, new.context_header, new.section_path
  WHERE EXISTS (SELECT 1 FROM item WHERE id = new.item_id AND deleted_at IS NULL AND branch_status = 'canonical');
END;

CREATE TRIGGER IF NOT EXISTS item_sync_span_fts_au
AFTER UPDATE OF deleted_at, branch_status ON item
BEGIN
  DELETE FROM span_fts WHERE rowid IN (SELECT seq FROM span WHERE item_id = old.id);
  INSERT INTO span_fts(rowid, text, context_header, section_path)
  SELECT s.seq, s.text, s.context_header, s.section_path
  FROM span s
  WHERE s.item_id = new.id
    AND new.deleted_at IS NULL
    AND new.branch_status = 'canonical';
END;

CREATE VIRTUAL TABLE IF NOT EXISTS item_trigram USING fts5(
  text,
  tokenize='trigram'
);

INSERT INTO item_trigram(item_trigram, rank) VALUES('secure-delete', 1);

CREATE TRIGGER IF NOT EXISTS item_trigram_ai AFTER INSERT ON item
WHEN new.deleted_at IS NULL AND new.branch_status = 'canonical'
BEGIN
  INSERT INTO item_trigram(rowid, text) VALUES (new.seq, new.text);
END;

CREATE TRIGGER IF NOT EXISTS item_trigram_ad AFTER DELETE ON item
BEGIN
  DELETE FROM item_trigram WHERE rowid = old.seq;
END;

CREATE TRIGGER IF NOT EXISTS item_trigram_au AFTER UPDATE ON item BEGIN
  DELETE FROM item_trigram WHERE rowid = old.seq;
  INSERT INTO item_trigram(rowid, text)
  SELECT new.seq, new.text
  WHERE new.deleted_at IS NULL AND new.branch_status = 'canonical';
END;
