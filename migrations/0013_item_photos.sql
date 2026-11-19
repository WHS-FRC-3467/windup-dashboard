-- Windup Purchases: when we last tried to find a product photo for an item that has none
-- (orders recorded by hand or from email are stored without one). NULL = not tried yet.
ALTER TABLE purchase_items ADD COLUMN photo_checked_at INTEGER;
CREATE INDEX idx_purchase_items_photo ON purchase_items (photo_checked_at) WHERE image_url IS NULL;
