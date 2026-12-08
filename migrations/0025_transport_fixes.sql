-- Windup Transport: keep staff changes to daily shuttles across calendar syncs.

-- Who cancelled a vehicle: a staff email, a student's Slack id, or 'system' (NULL for rows cancelled
-- before this migration). The shuttle sync never recreates a day's shuttle that staff cancelled.
ALTER TABLE transport_vehicles ADD COLUMN cancelled_by TEXT;

-- Daily shuttles: JSON array of the columns a staff member changed by hand
-- (label, capacity, depart_at, return_at, depart_location). The shuttle sync leaves those columns
-- alone and keeps updating the others from the rule. NULL = nobody edited the row.
ALTER TABLE transport_vehicles ADD COLUMN staff_edited TEXT;
