-- Add separate English and Sinhala message fields to campaigns.
-- Preserve existing messages by copying the current message into both languages.
ALTER TABLE campaigns ADD COLUMN reveal_message_en TEXT;
ALTER TABLE campaigns ADD COLUMN reveal_message_si TEXT;

UPDATE campaigns
SET reveal_message_en = reveal_message,
    reveal_message_si = reveal_message
WHERE reveal_message_en IS NULL OR reveal_message_si IS NULL;
