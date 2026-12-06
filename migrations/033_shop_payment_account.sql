-- Migration 033: who takes the money for a partner's sales.
--
--   platform — MPrnt's Razorpay account (env keys). MPrnt refunds from the super admin.
--   shop     — the shop's own Razorpay account (its API key id and secret). The shop
--              refunds from its own admin dashboard; the super admin sees status only.
--
-- payment_mode_until is a note for the team. Nothing switches the mode automatically.

ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS payment_mode VARCHAR(16) NOT NULL DEFAULT 'platform',
    ADD COLUMN IF NOT EXISTS payment_mode_until DATE,
    ADD COLUMN IF NOT EXISTS razorpay_key_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS razorpay_key_secret_enc TEXT,
    ADD COLUMN IF NOT EXISTS razorpay_connected_at TIMESTAMPTZ;

ALTER TABLE organizations
    DROP CONSTRAINT IF EXISTS organizations_payment_mode_check;
ALTER TABLE organizations
    ADD CONSTRAINT organizations_payment_mode_check
    CHECK (payment_mode IN ('platform', 'shop'));

COMMENT ON COLUMN organizations.payment_mode IS
    'Whose Razorpay account takes this partner''s payments: platform (MPrnt) or shop (its own).';
COMMENT ON COLUMN organizations.payment_mode_until IS
    'Note only: until when the shop has MPrnt''s account. Nothing acts on it automatically.';
COMMENT ON COLUMN organizations.razorpay_key_secret_enc IS
    'Shop Razorpay key secret, encrypted with PAYOUT_ENCRYPTION_KEY. Never returned by the API.';

-- Each order records the account it was taken on, so verify and refund use that same account
-- even if the shop later changes its mode or keys.
ALTER TABLE payment_orders
    ADD COLUMN IF NOT EXISTS collected_by VARCHAR(16) NOT NULL DEFAULT 'platform',
    ADD COLUMN IF NOT EXISTS organization_id UUID REFERENCES organizations(id);

ALTER TABLE payment_orders
    DROP CONSTRAINT IF EXISTS payment_orders_collected_by_check;
ALTER TABLE payment_orders
    ADD CONSTRAINT payment_orders_collected_by_check
    CHECK (collected_by IN ('platform', 'shop'));

COMMENT ON COLUMN payment_orders.collected_by IS
    'Which Razorpay account took this order: platform or shop. Fixed when the order is created.';
