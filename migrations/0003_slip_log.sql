-- History of permission slip events, shown on the Activity page alongside RSVP changes.
-- (The slips table only holds each student's current status.)
CREATE TABLE slip_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id  TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL,              -- the student
  action    TEXT NOT NULL,              -- submitted | verified | paper | rejected | cleared
  files     INTEGER,                    -- photos uploaded (submitted)
  note      TEXT,                       -- rejection note
  by_email  TEXT,                       -- admin who acted; NULL when the student uploaded
  at        INTEGER NOT NULL
);
CREATE INDEX idx_slip_log_event ON slip_log (event_id, at);
CREATE INDEX idx_slip_log_user ON slip_log (user_id, at);
CREATE INDEX idx_slip_log_at ON slip_log (at);
