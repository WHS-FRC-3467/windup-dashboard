-- Windup Purchases, Treasurer tab (docs/PURCHASES_PLAN.md §12): budget categories for the monthly
-- financial report, Booster spending approvals, and WHS purchase order requests.
-- Money is integer cents; times are ms since epoch (UTC); dates are YYYY-MM-DD.

-- The report's budget category (one of purchases.budget_categories) a tag's spending goes under.
-- NULL = the built-in default for that tag name, if any (src/apps/purchases/treasurer.ts).
ALTER TABLE purchase_tags ADD COLUMN budget_category TEXT;
-- A category set on one order or reimbursement wins over its tags. NULL = from its tags.
ALTER TABLE purchase_orders ADD COLUMN budget_category TEXT;
ALTER TABLE purchase_reimbursements ADD COLUMN budget_category TEXT;

-- A written request to spend Windham Windup Boosters money. The bylaws need the President and the
-- Treasurer to approve it, and a Board majority vote when it is outside the budget.
CREATE TABLE purchase_booster_requests (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  description      TEXT,
  amount_cents     INTEGER NOT NULL CHECK (amount_cents > 0),
  budget_category  TEXT,
  outside_budget   INTEGER NOT NULL DEFAULT 0,
  -- Who signed for each office: display name (_by) and sign-in identity (_id, never shown).
  president_by     TEXT,
  president_id     TEXT,
  president_at     INTEGER,
  treasurer_by     TEXT,
  treasurer_id     TEXT,
  treasurer_at     INTEGER,
  -- NULL = no vote recorded yet.
  board_vote       TEXT CHECK (board_vote IN ('approved', 'denied')),
  board_vote_on    TEXT,
  board_note       TEXT,
  denied_by        TEXT,
  denied_at        INTEGER,
  denied_note      TEXT,
  -- The order or paid reimbursement this request covers (at most one each way).
  order_id         TEXT REFERENCES purchase_orders (id) ON DELETE SET NULL,
  reimbursement_id TEXT REFERENCES purchase_reimbursements (id) ON DELETE SET NULL,
  created_by       TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_booster_requests_order ON purchase_booster_requests (order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX idx_booster_requests_reimb ON purchase_booster_requests (reimbursement_id) WHERE reimbursement_id IS NOT NULL;
CREATE INDEX idx_booster_requests_created ON purchase_booster_requests (created_at);

-- A purchase order requested through Windham High School (school budget, DOE grant).
CREATE TABLE purchase_school_pos (
  id              TEXT PRIMARY KEY,
  po_number       TEXT,
  vendor          TEXT NOT NULL,
  description     TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL CHECK (amount_cents >= 0),
  account         TEXT,
  budget_category TEXT,
  status          TEXT NOT NULL DEFAULT 'requested'
                    CHECK (status IN ('requested', 'approved', 'ordered', 'received', 'paid', 'denied', 'cancelled')),
  requested_on    TEXT NOT NULL,
  status_on       TEXT,
  order_id        TEXT REFERENCES purchase_orders (id) ON DELETE SET NULL,
  notes           TEXT,
  created_by      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_school_pos_requested ON purchase_school_pos (requested_on);
CREATE INDEX idx_school_pos_status ON purchase_school_pos (status);
