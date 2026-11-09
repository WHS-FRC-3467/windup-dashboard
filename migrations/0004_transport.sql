-- Windup Transport (docs/TRANSPORT_PLAN.md). All timestamps are ms since epoch (UTC).

-- Calendar events that need transport. Found by transport.rules (independent of attendance
-- event types); linked to the attendance event (events.id) when attendance tracks it too.
CREATE TABLE transport_events (
  id             TEXT PRIMARY KEY,                 -- internal uuid
  calendar_id    TEXT NOT NULL,
  gcal_event_id  TEXT NOT NULL,
  rule_id        TEXT,                             -- matching transport rule; NULL if only enabled by an admin
  event_id       TEXT REFERENCES events(id) ON DELETE SET NULL,  -- Windup Attendance event, if any
  title          TEXT NOT NULL,
  location       TEXT,
  start_at       INTEGER NOT NULL,
  end_at         INTEGER NOT NULL,
  all_day        INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | cancelled
  enabled        INTEGER NOT NULL DEFAULT 1,        -- admin can switch transport off for one event
  modes          TEXT,                              -- JSON array overriding the rule's modes; NULL = rule default
  deadline_at    INTEGER,                           -- override; NULL = start - rule.deadline_before
  locked         INTEGER NOT NULL DEFAULT 0,        -- admin closed sign-ups early
  announced_at   INTEGER,                           -- when students were DMed that sign-ups are open
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (calendar_id, gcal_event_id)
);
CREATE INDEX idx_tevents_start ON transport_events (start_at);
CREATE INDEX idx_tevents_event ON transport_events (event_id);

-- Buses (from templates or added by mentors) and cars (offered by students).
CREATE TABLE transport_vehicles (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tevent_id       TEXT NOT NULL REFERENCES transport_events(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,                    -- bus | car
  label           TEXT NOT NULL,
  leg             TEXT NOT NULL DEFAULT 'both',     -- to | from | both
  capacity        INTEGER NOT NULL,
  depart_at       INTEGER,                          -- "to" departure (or the only one for a one-leg car)
  return_at       INTEGER,                          -- "from" departure
  depart_location TEXT,
  notes           TEXT,
  template_id     TEXT,                             -- bus template that created it
  driver_kind     TEXT,                             -- parent | student (cars only)
  driver_user_id  TEXT,                             -- Slack id of a student driver
  driver_name     TEXT,                             -- typed by the student for parent drivers
  driver_phone    TEXT,
  offered_by      TEXT,                             -- Slack id of the student who offered the car
  status          TEXT NOT NULL DEFAULT 'open',     -- pending_approval | open | cancelled
  approved_by     TEXT,
  approved_at     INTEGER,
  created_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_tvehicles_event ON transport_vehicles (tevent_id);

-- Mentors chaperoning a bus.
CREATE TABLE transport_chaperones (
  vehicle_id    INTEGER NOT NULL REFERENCES transport_vehicles(id) ON DELETE CASCADE,
  person        TEXT NOT NULL,                      -- mentor's email
  name          TEXT,
  phone         TEXT,
  signed_up_at  INTEGER NOT NULL,
  assigned_by   TEXT,                               -- admin email when assigned by someone else
  PRIMARY KEY (vehicle_id, person)
);

-- A mentor's phone, entered once and reused for every bus they chaperone.
CREATE TABLE mentor_profiles (
  email       TEXT PRIMARY KEY,
  name        TEXT,
  phone       TEXT,
  updated_at  INTEGER NOT NULL
);

-- Each student's answer per event and leg.
CREATE TABLE transport_signups (
  tevent_id    TEXT NOT NULL REFERENCES transport_events(id) ON DELETE CASCADE,
  user_id      TEXT NOT NULL,                       -- Slack user id
  leg          TEXT NOT NULL,                       -- to | from
  mode         TEXT NOT NULL,                       -- see TransportMode in src/config/schema.ts
  vehicle_id   INTEGER REFERENCES transport_vehicles(id) ON DELETE SET NULL,
  note         TEXT,
  approved_by  TEXT,                                -- for modes that need approval (drive_self)
  approved_at  INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (tevent_id, user_id, leg)
);
CREATE INDEX idx_tsignups_vehicle ON transport_signups (vehicle_id);
CREATE INDEX idx_tsignups_user ON transport_signups (user_id);

-- Every change, for the activity history.
CREATE TABLE transport_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tevent_id  TEXT NOT NULL REFERENCES transport_events(id) ON DELETE CASCADE,
  user_id    TEXT,                                  -- student affected, if any
  action     TEXT NOT NULL,                         -- e.g. signup, vehicle_offered, vehicle_approved, chaperone_added
  detail     TEXT,                                  -- JSON
  actor      TEXT NOT NULL,                         -- Slack id, email, or 'system'
  at         INTEGER NOT NULL
);
CREATE INDEX idx_tlog_event ON transport_log (tevent_id, at);

-- No-login parent links, one active per event. Only a hash of the token is stored.
CREATE TABLE parent_links (
  token_hash  TEXT PRIMARY KEY,
  tevent_id   TEXT NOT NULL REFERENCES transport_events(id) ON DELETE CASCADE,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  revoked_at  INTEGER,
  view_count  INTEGER NOT NULL DEFAULT 0,
  last_viewed_at INTEGER
);
CREATE INDEX idx_parent_links_event ON parent_links (tevent_id);
