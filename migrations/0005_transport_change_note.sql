-- Windup Transport: a short "Updated: ..." note shown on the parent page when an event's times move.
ALTER TABLE transport_events ADD COLUMN change_note TEXT;
