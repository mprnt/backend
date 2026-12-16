-- 036: double-sided prices, per paper type and colour.
--
-- A rule's price was per printed page. A double-sided sheet carries two pages, so a
-- shop may want it priced as a sheet of its own (for example 8 for one double-sided
-- A4 sheet, where two single-sided pages cost 10). print_sides says which price a row
-- is: 'single' (per page, one side) or 'double' (per physical sheet, both sides).
--
-- Existing rows are all single-sided, so nothing already priced changes. A double-sided
-- sheet with no double-sided rule at any scope is charged the single-sided rate, which
-- is what it cost before this column existed.

ALTER TABLE shop_price_rules
  ADD COLUMN IF NOT EXISTS print_sides VARCHAR(10) NOT NULL DEFAULT 'single';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_spr_sides'
  ) THEN
    ALTER TABLE shop_price_rules
      ADD CONSTRAINT chk_spr_sides CHECK (print_sides IN ('single', 'double'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_shop_price_rules_resolution_sides
    ON shop_price_rules (paper_type_code, color_mode, print_sides, organization_id, kiosk_id, effective_from DESC);

COMMENT ON COLUMN shop_price_rules.print_sides IS
    'single: price per page, one side. double: price per physical sheet, both sides.';
