-- Admin cancellation from the dashboard (POST /api/events/:id/cancel).
-- cancelled_by is set only for dashboard cancels: calendar sync leaves those events alone
-- (it never reinstates them), and only they can be reinstated from the dashboard.
-- The optional reason is stored in change_note, which the Slack post and DMs already show.
ALTER TABLE events ADD COLUMN cancelled_by TEXT;
ALTER TABLE events ADD COLUMN cancelled_at INTEGER;
