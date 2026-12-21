-- The item category API and validators already accept a parent category, but no
-- earlier migration created the column, so every create/update failed.
ALTER TABLE item_categories
  ADD COLUMN IF NOT EXISTS parent_id UUID NULL REFERENCES item_categories(id) ON DELETE SET NULL;
ALTER TABLE item_categories DROP CONSTRAINT IF EXISTS item_categories_parent_not_self_chk;
ALTER TABLE item_categories ADD CONSTRAINT item_categories_parent_not_self_chk CHECK (parent_id IS NULL OR parent_id <> id);
CREATE INDEX IF NOT EXISTS idx_item_categories_parent ON item_categories(organization_id, parent_id);
