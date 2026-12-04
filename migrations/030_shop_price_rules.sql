-- 030: per paper type and colour prices, by scope.
--
-- Each row is one price for one paper type and colour, at one scope: a kiosk,
-- an organisation (shop), or the platform (both NULL). Rows are append-only, as
-- price_lists is: a change inserts a row, so a quote already shown cannot move.
--
-- Resolution for a job: the most specific scope that has a row for its paper
-- type and colour wins (kiosk, then organisation, then platform). If no scope
-- has one, the combination is not offered. There is no fallback price.
--
-- Existing prices are carried over as A4 plain (the only type the flat
-- price_lists rates ever applied to). A trigger keeps the legacy write path in
-- step until the dashboard writes rules directly. min_charge stays in price_lists.

CREATE TABLE IF NOT EXISTS shop_price_rules (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
    kiosk_id        UUID REFERENCES kiosks(id) ON DELETE CASCADE,
    paper_type_code VARCHAR(40) NOT NULL REFERENCES paper_types(code),
    color_mode      VARCHAR(10) NOT NULL,
    price_per_page  NUMERIC(10,2) NOT NULL,
    effective_from  TIMESTAMP NOT NULL DEFAULT NOW(),
    created_by      UUID REFERENCES admin_users(id),
    created_at      TIMESTAMP NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_spr_color CHECK (color_mode IN ('bw', 'color')),
    CONSTRAINT chk_spr_price CHECK (price_per_page >= 0),
    -- A kiosk-scoped row must name its organisation, as price_lists does.
    CONSTRAINT chk_spr_scope CHECK (kiosk_id IS NULL OR organization_id IS NOT NULL)
);

COMMENT ON TABLE shop_price_rules IS
    'Append-only per paper type and colour prices. Scope: kiosk, organisation, or platform (both NULL).';

CREATE INDEX IF NOT EXISTS idx_shop_price_rules_resolution
    ON shop_price_rules (paper_type_code, color_mode, organization_id, kiosk_id, effective_from DESC);

-- Carry existing A4 plain prices over, one row per colour, same scope and date.
INSERT INTO shop_price_rules
    (organization_id, kiosk_id, paper_type_code, color_mode, price_per_page, effective_from, created_by, created_at)
SELECT pl.organization_id, pl.kiosk_id, 'A4_PLAIN', 'bw', pl.bw_per_page, pl.effective_from, pl.created_by, pl.created_at
  FROM price_lists pl
UNION ALL
SELECT pl.organization_id, pl.kiosk_id, 'A4_PLAIN', 'color', pl.color_per_page, pl.effective_from, pl.created_by, pl.created_at
  FROM price_lists pl;

-- Keep the legacy write path in step: every new price_lists row also writes
-- A4 plain rules at the same scope and date.
CREATE OR REPLACE FUNCTION sync_a4_plain_rules_from_price_list() RETURNS trigger AS $$
BEGIN
    INSERT INTO shop_price_rules
        (organization_id, kiosk_id, paper_type_code, color_mode, price_per_page, effective_from, created_by, created_at)
    VALUES
        (NEW.organization_id, NEW.kiosk_id, 'A4_PLAIN', 'bw',    NEW.bw_per_page,    NEW.effective_from, NEW.created_by, NEW.created_at),
        (NEW.organization_id, NEW.kiosk_id, 'A4_PLAIN', 'color', NEW.color_per_page, NEW.effective_from, NEW.created_by, NEW.created_at);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_price_lists_sync_a4_rules ON price_lists;
CREATE TRIGGER trg_price_lists_sync_a4_rules
    AFTER INSERT ON price_lists
    FOR EACH ROW EXECUTE FUNCTION sync_a4_plain_rules_from_price_list();
