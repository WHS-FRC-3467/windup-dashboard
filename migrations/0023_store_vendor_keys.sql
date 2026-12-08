-- One vendor key per store name (issue #40). storeKey() (src/apps/purchases/vendors/sites.ts) now
-- drops a leading "www-" and one trailing "-com"/"-net"/"-org"/"-io" from the store slug, so
-- "Amazon", "amazon.com" and "Amazon.com" are all store:amazon. This rewrites keys stored before
-- with the same two steps. Only "store:" keys change; supported vendors ('wcp', 'rev', ...) keep
-- theirs. Vendor keys live in purchase_orders and purchase_items; purchase_vendor_cache and
-- purchase_catalog hold supported vendors only.

-- Old key -> new key, for every store key that changes.
CREATE TABLE _vendor_key_map AS
  SELECT old_key,
         CASE WHEN s LIKE 'www-_%' THEN substr(s, 5) ELSE s END AS w,
         CAST(NULL AS TEXT) AS new_key
  FROM (
    SELECT vendor_key AS old_key, substr(vendor_key, 7) AS s
    FROM (SELECT vendor_key FROM purchase_orders UNION SELECT vendor_key FROM purchase_items)
    WHERE vendor_key LIKE 'store:%'
  );
UPDATE _vendor_key_map SET new_key = 'store:' || CASE
  WHEN w LIKE '_%-com' OR w LIKE '_%-net' OR w LIKE '_%-org' THEN substr(w, 1, length(w) - 4)
  WHEN w LIKE '_%-io' THEN substr(w, 1, length(w) - 3)
  ELSE w END;
DELETE FROM _vendor_key_map WHERE new_key = old_key;

-- Open carts: at most one per vendor key (idx_purchase_orders_open_cart). Where two store carts
-- end up with the same key ("store:amazon" and "store:amazon-com"), one cart keeps the parts of
-- both: the one already on the new key, else the oldest. The other is left empty with its old key
-- (empty carts are not listed), so nothing is deleted and the unique index always holds.
CREATE TABLE _vendor_key_carts AS
  SELECT o.id, COALESCE(m.new_key, o.vendor_key) AS new_key, (m.new_key IS NOT NULL) AS renamed, o.created_at
  FROM purchase_orders o LEFT JOIN _vendor_key_map m ON m.old_key = o.vendor_key
  WHERE o.status = 'cart' AND o.vendor_key LIKE 'store:%';
ALTER TABLE _vendor_key_carts ADD COLUMN keeper TEXT;
UPDATE _vendor_key_carts SET keeper = (
  SELECT k.id FROM _vendor_key_carts k WHERE k.new_key = _vendor_key_carts.new_key ORDER BY k.renamed, k.created_at, k.id LIMIT 1
);

UPDATE purchase_items SET order_id = (SELECT c.keeper FROM _vendor_key_carts c WHERE c.id = purchase_items.order_id)
WHERE order_id IN (SELECT id FROM _vendor_key_carts WHERE keeper != id);

UPDATE purchase_orders SET vendor_key = (SELECT c.new_key FROM _vendor_key_carts c WHERE c.id = purchase_orders.id)
WHERE id IN (SELECT id FROM _vendor_key_carts WHERE keeper = id AND renamed = 1);

-- Placed, received and cancelled orders, and every item: no unique key, rewrite them all.
UPDATE purchase_orders SET vendor_key = (SELECT m.new_key FROM _vendor_key_map m WHERE m.old_key = purchase_orders.vendor_key)
WHERE status != 'cart' AND vendor_key IN (SELECT old_key FROM _vendor_key_map);

UPDATE purchase_items SET vendor_key = (SELECT m.new_key FROM _vendor_key_map m WHERE m.old_key = purchase_items.vendor_key)
WHERE vendor_key IN (SELECT old_key FROM _vendor_key_map);

DROP TABLE _vendor_key_carts;
DROP TABLE _vendor_key_map;
