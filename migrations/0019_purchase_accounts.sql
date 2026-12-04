-- Windup Purchases: which financial account paid for an order or reimbursement.
-- The value is one of purchases.accounts (config) at the time it was picked; NULL = not set
-- (orders placed before this migration, or recorded through the Claude connector without one).
-- Accounts are not tags: one per order, and they have their own "By account" spending table.
ALTER TABLE purchase_orders ADD COLUMN account TEXT;
ALTER TABLE purchase_reimbursements ADD COLUMN account TEXT;
