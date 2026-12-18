-- Run once: npx wrangler d1 execute wishcraft --remote --file=./migrations/0004_background_videos.sql
ALTER TABLE campaigns ADD COLUMN opening_video_key TEXT;
ALTER TABLE campaigns ADD COLUMN magic_video_key TEXT;
ALTER TABLE campaigns ADD COLUMN final_video_key TEXT;
