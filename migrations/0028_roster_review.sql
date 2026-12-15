-- Monthly roster review and varsity letter progress (Windup Attendance, src/api/review.ts).
-- Staff-only notes per student per month ("YYYY-MM" in the team timezone), e.g. from a check-in
-- with two mentors. Never sent to the student API or the Claude connector.
CREATE TABLE roster_notes (
  user_id    TEXT NOT NULL,      -- Slack user id
  month      TEXT NOT NULL,      -- 'YYYY-MM'
  note       TEXT NOT NULL,
  updated_by TEXT NOT NULL,      -- staff email
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, month)
);

-- Varsity letter: a leadership role or significant project in a season, ticked by an admin.
-- The student sees the tick and the note on their own progress card.
CREATE TABLE leadership_marks (
  user_id   TEXT NOT NULL,
  season    INTEGER NOT NULL,    -- calendar year the season starts in
  note      TEXT,                -- e.g. "Build captain"
  marked_by TEXT NOT NULL,
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, season)
);

-- Seasons a student was on the team before Windup kept records (count toward "two seasons").
CREATE TABLE prior_seasons (
  user_id    TEXT PRIMARY KEY,
  seasons    INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
