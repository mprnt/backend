-- 028: paper type catalogue and a paper_type_code on each print job.
--
-- A paper type is one size plus one finish, e.g. A4_GLOSSY. The catalogue is
-- the single list of what the platform can sell; shops choose from it per
-- printer (loadouts) and per price (shop_price_rules, a later migration).
--
-- Letter is kept in the catalogue as inactive so existing letter jobs still
-- resolve to a real row, but it is not offered for new orders.
--
-- The paper_type_code column is nullable so writers that have not yet been
-- updated (seed scripts, older tests) keep working. Every row that exists now
-- is backfilled from paper_size. New jobs are written with the code by the
-- service.

CREATE TABLE IF NOT EXISTS paper_types (
    code        VARCHAR(40) PRIMARY KEY,
    paper_size  VARCHAR(10) NOT NULL,
    finish      VARCHAR(20) NOT NULL,
    label       VARCHAR(100) NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    active      BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT chk_paper_types_size CHECK (paper_size IN ('a4', 'a3', 'letter')),
    CONSTRAINT chk_paper_types_finish CHECK (finish IN ('plain', 'glossy', 'matte'))
);

COMMENT ON TABLE paper_types IS
    'Platform catalogue of paper size and finish combinations. Inactive rows stay for history and are not offered.';
COMMENT ON COLUMN paper_types.active IS
    'When false the type is not offered for new orders. Existing jobs keep their reference.';

INSERT INTO paper_types (code, paper_size, finish, label, sort_order, active) VALUES
    ('A4_PLAIN',  'a4',     'plain',  'A4 plain',  10, true),
    ('A4_GLOSSY', 'a4',     'glossy', 'A4 glossy', 11, true),
    ('A4_MATTE',  'a4',     'matte',  'A4 matte',  12, true),
    ('A3_PLAIN',  'a3',     'plain',  'A3 plain',  20, true),
    ('A3_GLOSSY', 'a3',     'glossy', 'A3 glossy', 21, true),
    ('A3_MATTE',  'a3',     'matte',  'A3 matte',  22, true),
    ('LETTER_PLAIN', 'letter', 'plain', 'Letter plain (retired)', 90, false)
ON CONFLICT (code) DO NOTHING;

ALTER TABLE print_jobs
    ADD COLUMN IF NOT EXISTS paper_type_code VARCHAR(40) REFERENCES paper_types(code);

-- Backfill from the existing paper_size column. Only a4 and letter are possible
-- on existing rows (the validator never allowed anything else).
UPDATE print_jobs
   SET paper_type_code = CASE WHEN paper_size = 'letter' THEN 'LETTER_PLAIN' ELSE 'A4_PLAIN' END
 WHERE paper_type_code IS NULL;

CREATE INDEX IF NOT EXISTS idx_print_jobs_paper_type_code
    ON print_jobs (paper_type_code);
