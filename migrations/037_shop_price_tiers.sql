-- 037: price bands (tiers). A shop's price for a paper type, colour and side set can now
-- have several bands: "from N units, each unit costs P". A unit is a printed page for
-- single-sided work and a physical sheet for double-sided work, counted across every copy.
--
-- Pricing is cliff: once a job reaches a band, every unit in that job is charged at that
-- band's price (for example 5 pages at 2 each = 10, but 10 pages at 1 each = 10).
--
-- A band set is saved as a whole: every band of one group shares one effective_from, so the
-- set in force is the latest effective_from of its group. Rows stay append-only, so earlier
-- sets are kept for the audit trail. Existing rows become one-band sets (min_units = 1).

ALTER TABLE shop_price_rules
  ADD COLUMN IF NOT EXISTS min_units INTEGER NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_spr_min_units'
  ) THEN
    ALTER TABLE shop_price_rules
      ADD CONSTRAINT chk_spr_min_units CHECK (min_units >= 1);
  END IF;
END $$;

COMMENT ON COLUMN shop_price_rules.min_units IS
    'The band this row starts at: from this many units (pages, or sheets for double-sided, across copies) the price_per_page applies to every unit of the job.';
