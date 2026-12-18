-- Run once against the existing Wishcraft D1 database:
-- npx wrangler d1 execute wishcraft --remote --file=./migrations/0002_campaign_presentation_mode.sql
ALTER TABLE campaigns ADD COLUMN presentation_mode TEXT NOT NULL DEFAULT 'full' CHECK (presentation_mode IN ('full', 'minimal'));
