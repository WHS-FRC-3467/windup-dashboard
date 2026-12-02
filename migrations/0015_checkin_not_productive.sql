-- "Not Productive" mark on a check-in (admin-only, from the event page). The person still counts as
-- checked in (check-in count, attendance rate), but the event credits them no hours.
-- Kept on the check-in row: undoing the check-in also removes the mark.
ALTER TABLE checkins ADD COLUMN not_productive_by TEXT;     -- admin email who marked it; NULL = not marked
ALTER TABLE checkins ADD COLUMN not_productive_at INTEGER;  -- ms since epoch
