-- Run once against the existing Wishcraft D1 database:
-- npx wrangler d1 execute wishcraft --remote --file=./image-upload-limits.sql
CREATE TABLE IF NOT EXISTS campaign_image_uploads (
  campaign_id TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('scratch', 'opening', 'magic', 'final')),
  upload_count INTEGER NOT NULL DEFAULT 0 CHECK (upload_count >= 0 AND upload_count <= 3),
  PRIMARY KEY (campaign_id, slot),
  FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE
);