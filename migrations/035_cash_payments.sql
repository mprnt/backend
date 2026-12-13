-- Cash payments at the counter. The customer pays the shop in cash; a staff login at the
-- shop approves it on the shop dashboard. The cash stays with the shop: MPRNT never holds it.

-- A shop turns cash on, and sets the most a single cash order may be for.
ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS cash_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cash_max_amount NUMERIC(10,2) NOT NULL DEFAULT 500
    CHECK (cash_max_amount > 0);

-- method: how the money is paid. order_code: the short code shown on the customer's screen
-- and on the shop's approval card, so staff can match the two. expires_at: when a waiting
-- cash order gives up. decided_by / decided_at / reject_reason: who approved or rejected it.
ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS method VARCHAR(16) NOT NULL DEFAULT 'online',
  ADD COLUMN IF NOT EXISTS order_code VARCHAR(16),
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS decided_by VARCHAR(64),
  ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reject_reason TEXT;

ALTER TABLE payment_orders DROP CONSTRAINT IF EXISTS payment_orders_method_check;
ALTER TABLE payment_orders
  ADD CONSTRAINT payment_orders_method_check CHECK (method IN ('online', 'cash'));

-- A code is unique within a shop, so staff only ever match codes from their own shop.
CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_shop_code_uniq
  ON payment_orders (organization_id, order_code)
  WHERE order_code IS NOT NULL;

-- Waiting cash orders are looked up by shop and by expiry time.
CREATE INDEX IF NOT EXISTS payment_orders_cash_waiting_idx
  ON payment_orders (organization_id, expires_at)
  WHERE method = 'cash' AND status = 'awaiting_approval';
