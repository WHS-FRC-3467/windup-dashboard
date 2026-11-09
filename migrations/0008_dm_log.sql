-- Every Slack DM the bot sends (or tries to send), for the Activity feed's "Show bot DMs" filter.
-- Written by SlackClient.postDm (src/slack/api.ts); kind says what the DM was for (src/slack/dmLog.ts).
CREATE TABLE dm_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id   TEXT NOT NULL,
  kind      TEXT NOT NULL,
  event_id  TEXT,                 -- Windup Attendance event, if the DM was about one
  text      TEXT NOT NULL,        -- the message as plain text
  ok        INTEGER NOT NULL DEFAULT 1,
  error     TEXT,                 -- Slack error when ok = 0
  at        INTEGER NOT NULL
);
CREATE INDEX idx_dm_log_at ON dm_log (at);
CREATE INDEX idx_dm_log_user ON dm_log (user_id, at);
CREATE INDEX idx_dm_log_event ON dm_log (event_id, at);
