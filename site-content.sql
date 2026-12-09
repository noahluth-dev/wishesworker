-- Run once: npx wrangler d1 execute wishcraft --remote --file=./site-content.sql
CREATE TABLE IF NOT EXISTS site_content (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  content_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
