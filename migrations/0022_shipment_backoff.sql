-- Windup Purchases (#41): back off from tracking numbers 17TRACK keeps failing on, and stop after a few.
--   track_failures    consecutive failed lookups (0 = healthy); a success resets it. At 5 the cron stops.
--   track_retry_at    while failing: the cron tries again no sooner than this (ms). NULL when healthy.
--   track_error       17TRACK's reason (or the error) of the last failure, for the Tracking page.
--   track_error_kind  'rejected' (17TRACK turned the number down) or 'error' (no usable answer).
ALTER TABLE purchase_shipments ADD COLUMN track_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchase_shipments ADD COLUMN track_retry_at INTEGER;
ALTER TABLE purchase_shipments ADD COLUMN track_error TEXT;
ALTER TABLE purchase_shipments ADD COLUMN track_error_kind TEXT CHECK (track_error_kind IN ('rejected', 'error'));
