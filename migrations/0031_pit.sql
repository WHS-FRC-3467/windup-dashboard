-- Windup Pit (docs/PIT_PLAN.md): pit shifts, calls to the pit, and the pit computer's sign-in.
-- Times are ms since epoch (UTC).

CREATE TABLE pit_shifts (
  id         TEXT PRIMARY KEY,
  label      TEXT NOT NULL DEFAULT '',
  start_at   INTEGER NOT NULL,
  end_at     INTEGER NOT NULL CHECK (end_at > start_at),
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_pit_shifts_end ON pit_shifts (end_at);

CREATE TABLE pit_shift_people (
  shift_id TEXT NOT NULL REFERENCES pit_shifts (id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL,
  PRIMARY KEY (shift_id, user_id)
);
CREATE INDEX idx_pit_shift_people_user ON pit_shift_people (user_id);

-- One row per call. ok: NULL while sending, then 1 or 0. It stays NULL if Slack never answered.
CREATE TABLE pit_calls (
  id      INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL,
  at      INTEGER NOT NULL,
  ok      INTEGER
);
CREATE INDEX idx_pit_calls_at ON pit_calls (at);

-- The checklist items. No row = the pit uses its own list.
CREATE TABLE pit_checklist (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  source     TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Pit computers that may sign in. Only a hash of the key is kept; it is shown once, when it is made.
CREATE TABLE pit_devices (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  revoked_at   INTEGER,
  last_seen_at INTEGER,
  -- The latest pitStatusSchema (pit/shared/online.ts), as JSON.
  status       TEXT
);
