-- Slack DMs waiting to be sent (src/slack/outbox.ts). Anything that DMs many people at once
-- (reminders, cancellations, "responses reopened") queues its DMs here in one statement, and a
-- cron run of its own sends a few each minute. A Worker invocation on Cloudflare's free plan may
-- make only 50 subrequests (Slack calls and D1 queries both count), and one DM costs two Slack
-- calls, so sending them all in the run that decided to send them stops partway.
-- A row is deleted once it is sent or given up on; dm_log keeps the record either way.
CREATE TABLE dm_outbox (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL,
  text        TEXT NOT NULL,
  blocks      TEXT,                          -- Block Kit JSON, or NULL for a plain-text DM
  kind        TEXT NOT NULL,                 -- DmKind (src/slack/dmLog.ts)
  event_id    TEXT,                          -- Windup Attendance event, if the DM is about one
  attempts    INTEGER NOT NULL DEFAULT 0,    -- sends started for this row
  claimed_at  INTEGER,                       -- set while a run is sending it; NULL = waiting
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_dm_outbox_waiting ON dm_outbox (claimed_at, id);
