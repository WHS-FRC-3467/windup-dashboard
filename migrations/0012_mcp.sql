-- Claude connector (MCP server at /mcp, docs/MCP_PLAN.md).

-- Orders recorded through the connector (e.g. imported from email).
-- source_ref: where it came from (an email's Message-ID), so the same email can't make two orders.
-- needs_review: 1 until an admin confirms the import on the Orders page.
ALTER TABLE purchase_orders ADD COLUMN source_ref TEXT;
ALTER TABLE purchase_orders ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0;
-- Unique, so two imports of the same email at the same moment can't both be written.
CREATE UNIQUE INDEX idx_purchase_orders_source_ref ON purchase_orders (source_ref) WHERE source_ref IS NOT NULL;
CREATE INDEX idx_purchase_orders_vendor_order_no ON purchase_orders (vendor_key, vendor_order_no) WHERE vendor_order_no IS NOT NULL;

-- Per-person call counter for the connector's rate limit (one row per person per minute).
CREATE TABLE mcp_calls (
  email        TEXT NOT NULL,
  window_start INTEGER NOT NULL,          -- ms, start of the minute
  count        INTEGER NOT NULL,
  PRIMARY KEY (email, window_start)
);
