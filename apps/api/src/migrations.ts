// Migration 1 = specs/schema.sql from the documentation pack (PRAGMAs are applied by db.ts).
// Keep this list append-only: never edit an applied migration.
export const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
  csrf_hash TEXT NOT NULL CHECK(length(csrf_hash) = 64),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE TABLE investigations (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 100),
  view_revision INTEGER NOT NULL DEFAULT 0 CHECK(view_revision >= 0),
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(id, owner_session_id)
) STRICT;

CREATE TABLE investigation_versions (
  investigation_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  view_revision INTEGER NOT NULL CHECK(view_revision >= 0),
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  created_at TEXT NOT NULL,
  change_reason TEXT NOT NULL,
  PRIMARY KEY(investigation_id, view_revision),
  UNIQUE(investigation_id, view_revision, owner_session_id),
  FOREIGN KEY(investigation_id, owner_session_id)
    REFERENCES investigations(id, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL,
  investigation_id TEXT NOT NULL,
  view_revision INTEGER NOT NULL CHECK(view_revision >= 0),
  series_key TEXT NOT NULL,
  data_revision TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  cutoff_at TEXT,
  content_hash TEXT NOT NULL CHECK(length(content_hash) = 64),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  bar_count INTEGER NOT NULL CHECK(bar_count BETWEEN 0 AND 5000),
  UNIQUE(id, owner_session_id),
  FOREIGN KEY(investigation_id, view_revision, owner_session_id)
    REFERENCES investigation_versions(investigation_id, view_revision, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE evaluations (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL,
  primary_snapshot_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('query','claim','next_close','sensitivity','comparison')),
  query_hash TEXT NOT NULL CHECK(length(query_hash) = 64),
  engine_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('complete','partial','insufficient_data','unavailable')),
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  response_json TEXT NOT NULL CHECK(json_valid(response_json)),
  created_at TEXT NOT NULL,
  UNIQUE(id, owner_session_id),
  FOREIGN KEY(primary_snapshot_id, owner_session_id)
    REFERENCES snapshots(id, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE evaluation_inputs (
  evaluation_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  owner_session_id TEXT NOT NULL,
  PRIMARY KEY(evaluation_id, snapshot_id),
  FOREIGN KEY(evaluation_id, owner_session_id)
    REFERENCES evaluations(id, owner_session_id) ON DELETE CASCADE,
  FOREIGN KEY(snapshot_id, owner_session_id)
    REFERENCES snapshots(id, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE evidence (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL,
  evaluation_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at TEXT NOT NULL,
  UNIQUE(id, owner_session_id),
  FOREIGN KEY(evaluation_id, owner_session_id)
    REFERENCES evaluations(id, owner_session_id) ON DELETE CASCADE,
  FOREIGN KEY(snapshot_id, owner_session_id)
    REFERENCES snapshots(id, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL,
  investigation_id TEXT NOT NULL,
  base_view_revision INTEGER NOT NULL CHECK(base_view_revision >= 0),
  snapshot_id TEXT NOT NULL,
  proposed_document_json TEXT NOT NULL CHECK(json_valid(proposed_document_json)),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  applied_view_revision INTEGER,
  FOREIGN KEY(investigation_id, base_view_revision, owner_session_id)
    REFERENCES investigation_versions(investigation_id, view_revision, owner_session_id) ON DELETE CASCADE,
  FOREIGN KEY(snapshot_id, owner_session_id)
    REFERENCES snapshots(id, owner_session_id) ON DELETE CASCADE,
  FOREIGN KEY(investigation_id, applied_view_revision, owner_session_id)
    REFERENCES investigation_versions(investigation_id, view_revision, owner_session_id)
) STRICT;

CREATE TABLE briefing_versions (
  briefing_id TEXT NOT NULL,
  document_version INTEGER NOT NULL CHECK(document_version >= 0),
  owner_session_id TEXT NOT NULL,
  investigation_id TEXT NOT NULL,
  view_revision INTEGER NOT NULL CHECK(view_revision >= 0),
  document_json TEXT NOT NULL CHECK(json_valid(document_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(briefing_id, document_version),
  UNIQUE(briefing_id, document_version, owner_session_id),
  FOREIGN KEY(investigation_id, view_revision, owner_session_id)
    REFERENCES investigation_versions(investigation_id, view_revision, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE share_capabilities (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
  target_kind TEXT NOT NULL CHECK(target_kind IN ('snapshot','investigation_version','briefing_version')),
  snapshot_id TEXT,
  investigation_id TEXT,
  view_revision INTEGER,
  briefing_id TEXT,
  document_version INTEGER,
  allowed_references_json TEXT NOT NULL CHECK(json_valid(allowed_references_json)),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK(
    (target_kind='snapshot' AND snapshot_id IS NOT NULL AND investigation_id IS NULL AND view_revision IS NULL AND briefing_id IS NULL AND document_version IS NULL)
    OR (target_kind='investigation_version' AND snapshot_id IS NULL AND investigation_id IS NOT NULL AND view_revision IS NOT NULL AND briefing_id IS NULL AND document_version IS NULL)
    OR (target_kind='briefing_version' AND snapshot_id IS NULL AND investigation_id IS NULL AND view_revision IS NULL AND briefing_id IS NOT NULL AND document_version IS NOT NULL)
  ),
  FOREIGN KEY(snapshot_id, owner_session_id) REFERENCES snapshots(id, owner_session_id) ON DELETE CASCADE,
  FOREIGN KEY(investigation_id, view_revision, owner_session_id)
    REFERENCES investigation_versions(investigation_id, view_revision, owner_session_id) ON DELETE CASCADE,
  FOREIGN KEY(briefing_id, document_version, owner_session_id)
    REFERENCES briefing_versions(briefing_id, document_version, owner_session_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE agent_credentials (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK(length(token_hash) = 64),
  scopes_json TEXT NOT NULL CHECK(json_valid(scopes_json)),
  allowed_resources_json TEXT NOT NULL CHECK(json_valid(allowed_resources_json)),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE INDEX idx_investigations_owner_updated ON investigations(owner_session_id, updated_at);
CREATE INDEX idx_snapshots_owner_created ON snapshots(owner_session_id, captured_at);
CREATE INDEX idx_snapshots_series_revision ON snapshots(series_key, data_revision);
CREATE INDEX idx_evaluations_cache ON evaluations(primary_snapshot_id, query_hash, engine_version);
CREATE INDEX idx_evidence_evaluation ON evidence(evaluation_id);
CREATE INDEX idx_share_expiry ON share_capabilities(expires_at);
CREATE INDEX idx_sessions_expiry ON sessions(expires_at);

CREATE TRIGGER immutable_snapshots BEFORE UPDATE ON snapshots BEGIN
  SELECT RAISE(ABORT, 'snapshot payloads are immutable; create a new snapshot');
END;
CREATE TRIGGER immutable_investigation_versions BEFORE UPDATE ON investigation_versions BEGIN
  SELECT RAISE(ABORT, 'investigation versions are immutable');
END;
CREATE TRIGGER immutable_evaluations BEFORE UPDATE ON evaluations BEGIN
  SELECT RAISE(ABORT, 'evaluations are immutable');
END;
CREATE TRIGGER immutable_evidence BEFORE UPDATE ON evidence BEGIN
  SELECT RAISE(ABORT, 'evidence is immutable');
END;
CREATE TRIGGER immutable_briefing_versions BEFORE UPDATE ON briefing_versions BEGIN
  SELECT RAISE(ABORT, 'briefing versions are immutable');
END;
`,
  },
  {
    // Implementation extension: AI analyst. Keys are AES-256-GCM encrypted with a key derived from
    // TRACE_SESSION_SECRET; only a short hint is ever readable. Everything cascades with the owning session.
    version: 2,
    sql: `
CREATE TABLE ai_settings (
  owner_session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('gemini','anthropic','openai')),
  model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 128),
  key_source TEXT NOT NULL CHECK(key_source IN ('own','server')),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE ai_keys (
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK(provider IN ('gemini','anthropic','openai')),
  ciphertext BLOB NOT NULL,
  iv BLOB NOT NULL CHECK(length(iv) = 12),
  tag BLOB NOT NULL CHECK(length(tag) = 16),
  key_hint TEXT NOT NULL CHECK(length(key_hint) <= 16),
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_session_id, provider)
) STRICT;

CREATE TABLE agent_turns (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  investigation_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  view_revision INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('answered','unsupported','unavailable')),
  message TEXT NOT NULL,
  answer TEXT NOT NULL,
  tool_trace_json TEXT NOT NULL CHECK(json_valid(tool_trace_json)),
  latency_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_agent_turns_owner_created ON agent_turns(owner_session_id, created_at);
`,
  },
  {
    // Implementation extension: the Twelve Data credit governor's spend per UTC day, so a restart or redeploy does
    // not forget what the key already used today (market/creditStore.ts). One row per provider and UTC day; nothing
    // session-owned. Rows older than 14 days are pruned at start.
    version: 3,
    sql: `
CREATE TABLE provider_credit_days (
  provider TEXT NOT NULL CHECK(length(provider) BETWEEN 1 AND 32),
  utc_day TEXT NOT NULL CHECK(length(utc_day) = 10),
  used INTEGER NOT NULL CHECK(used >= 0),
  blocked_until TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (provider, utc_day)
) STRICT;
`,
  },
  {
    // Implementation extension: phone calls (phone/). One number per session, price alerts that phone the person,
    // timed reminder calls, and a log of calls placed (it also counts the daily cap across restarts). Every table
    // carries owner_session_id, so the expired-session purge removes them with their session.
    version: 4,
    sql: `
CREATE TABLE phone_numbers (
  owner_session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  e164 TEXT NOT NULL CHECK(length(e164) BETWEEN 8 AND 16),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE phone_alerts (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  series_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  price TEXT NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('above','below')),
  label TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('armed','fired','cancelled','expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  fired_at TEXT
) STRICT;
CREATE INDEX idx_phone_alerts_owner ON phone_alerts(owner_session_id, status);
CREATE INDEX idx_phone_alerts_status ON phone_alerts(status);

CREATE TABLE phone_reminders (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  due_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','called','cancelled','missed')),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_phone_reminders_owner ON phone_reminders(owner_session_id, status);
CREATE INDEX idx_phone_reminders_status ON phone_reminders(status);

CREATE TABLE phone_calls (
  id TEXT PRIMARY KEY,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('alert','reminder','test')),
  summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('placed','failed')),
  provider_sid TEXT,
  error TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_phone_calls_owner ON phone_calls(owner_session_id, created_at);
CREATE INDEX idx_phone_calls_created ON phone_calls(created_at);
`,
  },
];
