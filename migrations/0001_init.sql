-- Initial schema for Windham Watcher.
-- All timestamps are milliseconds since the Unix epoch (UTC).

-- Calendar events that matched an event type. Rows exist before publishing
-- (published_at NULL) so the dashboard can show upcoming events and "post now".
CREATE TABLE events (
  id              TEXT PRIMARY KEY,            -- internal uuid
  calendar_id     TEXT NOT NULL,
  gcal_event_id   TEXT NOT NULL,               -- instance id (singleEvents=true)
  type_id         TEXT NOT NULL,               -- event_types[].id from config
  title           TEXT NOT NULL,
  description     TEXT,
  location        TEXT,
  start_at        INTEGER NOT NULL,
  end_at          INTEGER NOT NULL,
  all_day         INTEGER NOT NULL DEFAULT 0,
  html_link       TEXT,
  status          TEXT NOT NULL DEFAULT 'scheduled',   -- scheduled | cancelled
  channel_id      TEXT,                                -- channel it was posted to
  message_ts      TEXT,                                -- Slack message ts
  published_at    INTEGER,
  fingerprint     TEXT,                                -- hash of details last posted
  change_note     TEXT,                                -- e.g. "Time changed" shown on post
  slip_folder_id  TEXT,                                -- Drive folder for permission slips
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (calendar_id, gcal_event_id)
);
CREATE INDEX idx_events_start ON events (start_at);
CREATE INDEX idx_events_type_start ON events (type_id, start_at);

-- Current answer per person per event.
CREATE TABLE responses (
  event_id            TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id             TEXT NOT NULL,           -- Slack user id
  status              TEXT NOT NULL,           -- attending | not_attending
  first_responded_at  INTEGER NOT NULL,
  responded_at        INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id)
);

-- Every click, including changes and rejected (locked) attempts. Powers the Activity tab.
CREATE TABLE response_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id   TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  action     TEXT NOT NULL,                    -- attending | not_attending
  previous   TEXT,                             -- previous status or NULL for first response
  at         INTEGER NOT NULL,
  source     TEXT NOT NULL,                    -- channel | reminder_dm | dashboard
  late       INTEGER NOT NULL DEFAULT 0,       -- 1 if after response lock
  rejected   INTEGER NOT NULL DEFAULT 0        -- 1 if not applied because locked
);
CREATE INDEX idx_log_event ON response_log (event_id, at);
CREATE INDEX idx_log_user ON response_log (user_id, at);
CREATE INDEX idx_log_at ON response_log (at);

-- Cached Slack profiles.
CREATE TABLE slack_users (
  user_id       TEXT PRIMARY KEY,
  name          TEXT,           -- handle
  real_name     TEXT,
  display_name  TEXT,
  email         TEXT,
  avatar_url    TEXT,
  is_bot        INTEGER NOT NULL DEFAULT 0,
  deleted       INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

-- Slack user groups and their members (the roster for "no response").
CREATE TABLE usergroups (
  id          TEXT PRIMARY KEY,
  handle      TEXT,
  name        TEXT,
  updated_at  INTEGER NOT NULL
);
CREATE TABLE usergroup_members (
  usergroup_id  TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  PRIMARY KEY (usergroup_id, user_id)
);
CREATE INDEX idx_ugm_user ON usergroup_members (user_id);

-- Actual attendance.
CREATE TABLE checkins (
  event_id       TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id        TEXT NOT NULL,
  checked_in_at  INTEGER NOT NULL,
  method         TEXT NOT NULL,              -- qr | manual
  late           INTEGER NOT NULL DEFAULT 0,
  by_email       TEXT,                       -- admin email for manual check-ins
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX idx_checkins_user ON checkins (user_id);

-- Active QR displays: scans only count while an admin is displaying the code.
CREATE TABLE qr_displays (
  event_id     TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  admin_email  TEXT NOT NULL,
  started_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL             -- extended by heartbeat
);

-- Permission slips.
CREATE TABLE slips (
  event_id        TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL,
  status          TEXT NOT NULL,             -- submitted | verified | rejected  (absent row = missing)
  drive_file_ids  TEXT,                      -- JSON array
  submitted_at    INTEGER,
  verified_by     TEXT,
  verified_at     INTEGER,
  note            TEXT,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id)
);

-- Reminder bookkeeping so each reminder is sent once.
CREATE TABLE reminders_sent (
  event_id      TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,               -- rsvp | slip
  reminder_key  TEXT NOT NULL,               -- the "before" value, e.g. 24h
  sent_at       INTEGER NOT NULL,
  PRIMARY KEY (event_id, kind, reminder_key)
);

-- Active configuration (single row) and history.
CREATE TABLE config (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  yaml         TEXT NOT NULL,
  version      INTEGER NOT NULL,
  repo_hash    TEXT,                         -- sha256 of the bundled (repo) config last applied
  updated_by   TEXT,
  updated_at   INTEGER NOT NULL,
  commit_sha   TEXT,
  commit_url   TEXT
);
CREATE TABLE config_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  yaml        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  source      TEXT NOT NULL,                 -- dashboard | repo
  updated_by  TEXT,
  updated_at  INTEGER NOT NULL,
  commit_sha  TEXT,
  commit_url  TEXT
);

-- Idempotency for scheduled jobs (e.g. weekly publish for a given week).
CREATE TABLE job_runs (
  job      TEXT NOT NULL,
  run_key  TEXT NOT NULL,
  ran_at   INTEGER NOT NULL,
  PRIMARY KEY (job, run_key)
);

-- Calendar incremental sync state.
CREATE TABLE calendar_sync (
  calendar_id     TEXT PRIMARY KEY,
  sync_token      TEXT,
  last_synced_at  INTEGER
);

-- Login sessions. kind=google for dashboard users, kind=slack for students checking in.
CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,                 -- google | slack
  subject     TEXT NOT NULL,                 -- email (google) or Slack user id (slack)
  name        TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX idx_sessions_expires ON sessions (expires_at);

-- OAuth state values (CSRF protection) for Google and Slack sign-in.
CREATE TABLE oauth_states (
  state       TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  redirect    TEXT,
  nonce       TEXT,
  expires_at  INTEGER NOT NULL
);

-- Admin actions.
CREATE TABLE audit_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  detail  TEXT,                              -- JSON
  at      INTEGER NOT NULL
);
CREATE INDEX idx_audit_at ON audit_log (at);
