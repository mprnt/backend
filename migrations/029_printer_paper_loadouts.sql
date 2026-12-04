-- 029: printer loadouts. The paper types a shop says each printer has loaded.
--
-- Shops declare loadouts; the printer does not report them (a Raspberry Pi
-- cannot tell which paper is in the tray). Routing matches a job's paper type
-- against enabled loadouts. Re-registration by a printer never touches this
-- table, so a shop's declaration is not undone when the Pi restarts.
--
-- printers.supported_paper_sizes is no longer used for routing. It is kept as
-- the printer's own report for information only.

CREATE TABLE IF NOT EXISTS printer_paper_loadouts (
    printer_id      UUID NOT NULL REFERENCES printers(id) ON DELETE CASCADE,
    paper_type_code VARCHAR(40) NOT NULL REFERENCES paper_types(code),
    enabled         BOOLEAN NOT NULL DEFAULT true,
    updated_by      UUID REFERENCES admin_users(id),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (printer_id, paper_type_code)
);

COMMENT ON TABLE printer_paper_loadouts IS
    'Paper types a shop has declared loaded in a printer. Shop-maintained; the printer never writes here.';

CREATE INDEX IF NOT EXISTS idx_printer_loadouts_enabled
    ON printer_paper_loadouts (printer_id, paper_type_code) WHERE enabled;

-- Backfill: every printer keeps the plain type of each size it reported, so
-- existing printers keep routing exactly as before. Letter is retired and is
-- not backfilled because it has no active plain type.
INSERT INTO printer_paper_loadouts (printer_id, paper_type_code, enabled)
SELECT p.id, pt.code, true
  FROM printers p
  CROSS JOIN LATERAL unnest(COALESCE(p.supported_paper_sizes, ARRAY['a4'])) AS reported(size)
  JOIN paper_types pt
    ON pt.paper_size = reported.size
   AND pt.finish = 'plain'
   AND pt.active
ON CONFLICT (printer_id, paper_type_code) DO NOTHING;
