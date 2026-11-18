-- One-time backfill for "checking in implies attending" (src/checkin/attend.ts):
-- check-ins recorded before that rule existed, where the student hadn't answered "attending",
-- become "attending" at the time they checked in, logged with source 'checkin'.
-- Data only: no Slack post updates or DMs. Cancelled events are left alone.

-- Log first, so `previous` still holds the old answer.
INSERT INTO response_log (event_id, user_id, action, previous, at, source, late, rejected)
SELECT c.event_id, c.user_id, 'attending', r.status, c.checked_in_at, 'checkin', 0, 0
  FROM checkins c
  JOIN events e ON e.id = c.event_id
  LEFT JOIN responses r ON r.event_id = c.event_id AND r.user_id = c.user_id
 WHERE e.status != 'cancelled' AND (r.status IS NULL OR r.status != 'attending');

INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at)
SELECT c.event_id, c.user_id, 'attending', c.checked_in_at, c.checked_in_at
  FROM checkins c
  JOIN events e ON e.id = c.event_id
  LEFT JOIN responses r ON r.event_id = c.event_id AND r.user_id = c.user_id
 WHERE e.status != 'cancelled' AND (r.status IS NULL OR r.status != 'attending')
ON CONFLICT(event_id, user_id) DO UPDATE SET status = 'attending', responded_at = excluded.responded_at;
