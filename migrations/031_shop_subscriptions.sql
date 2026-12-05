-- 031: monthly software subscription paid through Razorpay.
--
-- Price is by active printer count, capped at 4. A shop is billed on the day of
-- the month it joined. One payment row per shop per bill date; the amount is
-- fixed when that bill date is first reached.

CREATE TABLE IF NOT EXISTS subscription_prices (
    printer_count INTEGER PRIMARY KEY CHECK (printer_count BETWEEN 1 AND 4),
    monthly_price NUMERIC(10,2) NOT NULL CHECK (monthly_price > 0)
);

INSERT INTO subscription_prices (printer_count, monthly_price) VALUES
    (1, 499), (2, 599), (3, 699), (4, 799)
ON CONFLICT (printer_count) DO NOTHING;

CREATE TABLE IF NOT EXISTS subscription_payments (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    organization_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    bill_date           DATE NOT NULL,
    printer_count       INTEGER NOT NULL CHECK (printer_count >= 0),
    amount              NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    status              VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
    razorpay_order_id   VARCHAR(64) UNIQUE,
    razorpay_payment_id VARCHAR(64),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    paid_at             TIMESTAMPTZ,
    UNIQUE (organization_id, bill_date)
);

-- How many of the random reminder popups a shop has seen for one bill date.
-- The target (2 or 3) is picked once per bill date.
CREATE TABLE IF NOT EXISTS subscription_reminders (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    bill_date       DATE NOT NULL,
    popup_target    SMALLINT NOT NULL CHECK (popup_target IN (2, 3)),
    popups_shown    SMALLINT NOT NULL DEFAULT 0 CHECK (popups_shown >= 0),
    PRIMARY KEY (organization_id, bill_date)
);
