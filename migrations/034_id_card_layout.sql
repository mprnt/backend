-- 034: an ID card (front and back) can be printed as one page, front on the left and
-- back on the right. A file is marked 'front' or 'back'; a session whose files include
-- exactly one of each uses the ID card layout. The merged result is still an ordinary
-- documents row with one page, so pricing and printing do not change.

ALTER TABLE session_source_files
    ADD COLUMN IF NOT EXISTS id_card_side VARCHAR(8);

ALTER TABLE session_source_files
    DROP CONSTRAINT IF EXISTS session_source_files_id_card_side_check;
ALTER TABLE session_source_files
    ADD CONSTRAINT session_source_files_id_card_side_check
    CHECK (id_card_side IN ('front', 'back'));

-- At most one front and one back per session.
CREATE UNIQUE INDEX IF NOT EXISTS session_source_files_id_card_side_uniq
    ON session_source_files (session_id, id_card_side)
    WHERE id_card_side IS NOT NULL;

COMMENT ON COLUMN session_source_files.id_card_side IS
    'front or back when this file is one side of an ID card; NULL otherwise.';
