-- Add occasion and audience metadata for wish templates.
-- Existing campaigns remain on the Christmas template and personal mode.
ALTER TABLE campaigns ADD COLUMN occasion TEXT NOT NULL DEFAULT 'christmas'
  CHECK (occasion IN ('christmas', 'new_year'));
ALTER TABLE campaigns ADD COLUMN audience TEXT NOT NULL DEFAULT 'personal'
  CHECK (audience IN ('personal', 'business'));
