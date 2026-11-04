-- Admin override of the response lock.
--   NULL     follow the event type's response_lock schedule
--   'open'   reopened by an admin: responses accepted until the event starts
--   'closed' closed early by an admin
ALTER TABLE events ADD COLUMN responses_override TEXT;
ALTER TABLE events ADD COLUMN responses_override_by TEXT;
ALTER TABLE events ADD COLUMN responses_override_at INTEGER;
