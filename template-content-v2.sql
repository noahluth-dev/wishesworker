-- Run once against the existing Wishcraft D1 database:
-- npx wrangler d1 execute wishcraft --remote --file=./template-content-v2.sql
-- Separate template identity from the legacy occasion enum so future templates
-- can be added without rebuilding the campaigns table.
ALTER TABLE campaigns ADD COLUMN template_id TEXT NOT NULL DEFAULT 'christmas';
UPDATE campaigns SET template_id = COALESCE(NULLIF(occasion, ''), 'christmas') WHERE type = 'wish';
