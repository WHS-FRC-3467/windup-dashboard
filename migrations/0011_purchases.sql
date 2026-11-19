-- Windup Purchases (docs/PURCHASES_PLAN.md): part requests, per-vendor carts/orders, shipments,
-- receipts, reimbursements, tags, and the vendor lookup cache + polite-client guard.
-- Money is integer cents; times are ms since epoch (UTC).

-- A request from one person: one or more items, approved item by item.
CREATE TABLE purchase_requests (
  id             TEXT PRIMARY KEY,
  requester_kind TEXT NOT NULL CHECK (requester_kind IN ('slack', 'google')),
  requester_id   TEXT NOT NULL,          -- Slack user id or Google email
  requester_name TEXT,
  title          TEXT,
  reason         TEXT,
  needed_by      TEXT,                   -- YYYY-MM-DD
  priority       TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent')),
  source         TEXT NOT NULL DEFAULT 'dashboard' CHECK (source IN ('dashboard', 'slack', 'past_order')),
  withdrawn_at   INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_purchase_requests_requester ON purchase_requests (requester_kind, requester_id, created_at);
CREATE INDEX idx_purchase_requests_created ON purchase_requests (created_at);

-- One vendor's cart (status 'cart'), which becomes an order once placed.
CREATE TABLE purchase_orders (
  id              TEXT PRIMARY KEY,
  vendor_key      TEXT NOT NULL,         -- 'wcp', 'rev', ... or a normalized store name ('amazon')
  vendor_name     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('cart', 'ordered', 'received', 'cancelled')),
  vendor_order_no TEXT,
  placed_by       TEXT,
  placed_at       INTEGER,
  subtotal_cents  INTEGER,
  shipping_cents  INTEGER,
  tax_cents       INTEGER,
  total_cents     INTEGER,
  notes           TEXT,
  -- 'past_order': recorded after the fact (bought before this app, or outside it); skips approval.
  origin          TEXT NOT NULL DEFAULT 'cart' CHECK (origin IN ('cart', 'past_order')),
  received_at     INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
-- At most one open cart per vendor.
CREATE UNIQUE INDEX idx_purchase_orders_open_cart ON purchase_orders (vendor_key) WHERE status = 'cart';
CREATE INDEX idx_purchase_orders_status ON purchase_orders (status, placed_at);

CREATE TABLE purchase_items (
  id                  TEXT PRIMARY KEY,
  request_id          TEXT NOT NULL REFERENCES purchase_requests (id) ON DELETE CASCADE,
  vendor_key          TEXT NOT NULL,
  vendor_name         TEXT NOT NULL,
  source              TEXT NOT NULL CHECK (source IN ('vendor', 'link', 'manual')),
  handle              TEXT,               -- Shopify product handle
  variant_id          TEXT,               -- Shopify numeric variant id (cart permalinks)
  sku                 TEXT,
  name                TEXT NOT NULL,
  variant_label       TEXT,
  url                 TEXT,
  image_url           TEXT,
  unit_price_cents    INTEGER NOT NULL DEFAULT 0,
  qty                 INTEGER NOT NULL CHECK (qty > 0),
  in_stock_at_request INTEGER,            -- 1 / 0 / NULL unknown
  in_stock_now        INTEGER,
  price_now_cents     INTEGER,
  checked_at          INTEGER,
  notes               TEXT,
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'in_cart', 'ordered', 'received', 'denied', 'withdrawn', 'cancelled')),
  decided_by          TEXT,
  decided_at          INTEGER,
  decision_note       TEXT,
  order_id            TEXT REFERENCES purchase_orders (id),
  received_qty        INTEGER NOT NULL DEFAULT 0,
  received_by         TEXT,
  received_at         INTEGER,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX idx_purchase_items_request ON purchase_items (request_id);
CREATE INDEX idx_purchase_items_status ON purchase_items (status);
CREATE INDEX idx_purchase_items_order ON purchase_items (order_id);

CREATE TABLE purchase_shipments (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES purchase_orders (id) ON DELETE CASCADE,
  carrier       TEXT,                     -- 'ups', 'usps', 'fedex', 'dhl', 'other' or NULL (unknown)
  tracking_no   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (status IN ('unknown', 'info_received', 'in_transit', 'out_for_delivery', 'delivered', 'exception', 'expired')),
  status_source TEXT NOT NULL DEFAULT 'manual' CHECK (status_source IN ('manual', '17track')),
  last_event    TEXT,
  last_location TEXT,
  eta           TEXT,
  delivered_at  INTEGER,
  registered    INTEGER NOT NULL DEFAULT 0, -- registered with 17TRACK
  checked_at    INTEGER,
  created_at    INTEGER NOT NULL
);
CREATE INDEX idx_purchase_shipments_order ON purchase_shipments (order_id);

-- Money someone spent themselves, paid back by the team. No bank details are ever stored.
CREATE TABLE purchase_reimbursements (
  id             TEXT PRIMARY KEY,
  submitter_kind TEXT NOT NULL CHECK (submitter_kind IN ('slack', 'google')),
  submitter_id   TEXT NOT NULL,
  submitter_name TEXT,
  store          TEXT NOT NULL,
  purchased_on   TEXT NOT NULL,           -- YYYY-MM-DD
  amount_cents   INTEGER NOT NULL CHECK (amount_cents > 0),
  description    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'denied', 'paid')),
  decided_by     TEXT,
  decided_at     INTEGER,
  decision_note  TEXT,
  paid_on        TEXT,
  paid_ref       TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_purchase_reimb_submitter ON purchase_reimbursements (submitter_kind, submitter_id);

-- Receipts, invoices and packing slips in the Shared Drive.
CREATE TABLE purchase_files (
  id               TEXT PRIMARY KEY,
  order_id         TEXT REFERENCES purchase_orders (id) ON DELETE CASCADE,
  reimbursement_id TEXT REFERENCES purchase_reimbursements (id) ON DELETE CASCADE,
  drive_file_id    TEXT NOT NULL,
  name             TEXT NOT NULL,
  mime             TEXT,
  uploaded_by      TEXT,
  at               INTEGER NOT NULL
);

-- Tags people pick or type (config purchases.tags are seeded on first use).
CREATE TABLE purchase_tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL COLLATE NOCASE UNIQUE,
  color      TEXT,
  hidden     INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE purchase_request_tags (
  request_id TEXT NOT NULL REFERENCES purchase_requests (id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES purchase_tags (id) ON DELETE CASCADE,
  PRIMARY KEY (request_id, tag_id)
);
CREATE TABLE purchase_reimbursement_tags (
  reimbursement_id TEXT NOT NULL REFERENCES purchase_reimbursements (id) ON DELETE CASCADE,
  tag_id           INTEGER NOT NULL REFERENCES purchase_tags (id) ON DELETE CASCADE,
  PRIMARY KEY (reimbursement_id, tag_id)
);

-- Activity + audit trail for the app.
CREATE TABLE purchase_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  actor     TEXT,
  entity    TEXT NOT NULL,                -- 'request' | 'item' | 'order' | 'shipment' | 'reimbursement' | 'tag'
  entity_id TEXT NOT NULL,
  action    TEXT NOT NULL,
  detail    TEXT
);
CREATE INDEX idx_purchase_log_entity ON purchase_log (entity, entity_id);
CREATE INDEX idx_purchase_log_at ON purchase_log (at);

-- What we've seen at vendors (repeat lookups, stale fallback). item_key = SKU, else variant id.
CREATE TABLE purchase_catalog (
  vendor_key    TEXT NOT NULL,
  item_key      TEXT NOT NULL,
  handle        TEXT,
  variant_id    TEXT,
  sku           TEXT,
  name          TEXT NOT NULL,
  variant_label TEXT,
  price_cents   INTEGER,
  in_stock      INTEGER,
  image_url     TEXT,
  url           TEXT,
  fetched_at    INTEGER NOT NULL,
  PRIMARY KEY (vendor_key, item_key)
);
CREATE INDEX idx_purchase_catalog_handle ON purchase_catalog (vendor_key, handle);

-- Cached vendor responses (searches, product lookups, REV's feed), keyed by vendor + key.
CREATE TABLE purchase_vendor_cache (
  vendor_key TEXT NOT NULL,
  cache_key  TEXT NOT NULL,
  body       TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (vendor_key, cache_key)
);

-- Per-host token bucket, daily cap and circuit breaker for vendor sites.
CREATE TABLE purchase_fetch_guard (
  host          TEXT PRIMARY KEY,
  tokens        REAL NOT NULL,
  refilled_at   INTEGER NOT NULL,
  day           TEXT NOT NULL,
  day_count     INTEGER NOT NULL DEFAULT 0,
  breaker_until INTEGER NOT NULL DEFAULT 0,
  breaker_level INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  last_error_at INTEGER
);
