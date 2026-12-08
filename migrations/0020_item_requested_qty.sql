-- Windup Purchases: the quantity a person asked for, kept when an admin (or the Claude connector,
-- from an order confirmation) changes how many were actually ordered. NULL = never changed, so
-- `qty` is still what was requested.
ALTER TABLE purchase_items ADD COLUMN requested_qty INTEGER;
