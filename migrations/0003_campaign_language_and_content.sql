-- Campaign-specific default language and experience translations.
ALTER TABLE campaigns ADD COLUMN default_language TEXT NOT NULL DEFAULT 'si'
  CHECK (default_language IN ('en', 'si', 'ta'));
ALTER TABLE campaigns ADD COLUMN experience_content_json TEXT;

-- Snapshot current shared template translations so existing campaigns stop
-- depending on the global starter template after this migration.
UPDATE campaigns
SET experience_content_json = (
  SELECT CASE
    WHEN json_valid(sc.content_json) AND json_type(sc.content_json, '$.templates') = 'object' THEN
      json_object('templates', json_object(
        COALESCE(campaigns.template_id, campaigns.occasion, 'christmas'),
        json_object(
          'en', COALESCE(json_extract(sc.content_json, '$.templates.' || COALESCE(campaigns.template_id, campaigns.occasion, 'christmas') || '.en'), json('{}')),
          'si', COALESCE(json_extract(sc.content_json, '$.templates.' || COALESCE(campaigns.template_id, campaigns.occasion, 'christmas') || '.si'), json('{}')),
          'ta', COALESCE(json_extract(sc.content_json, '$.templates.' || COALESCE(campaigns.template_id, campaigns.occasion, 'christmas') || '.ta'), json('{}'))
        )
      ))
    WHEN json_valid(sc.content_json) THEN
      json_object('templates', json_object(
        COALESCE(campaigns.template_id, campaigns.occasion, 'christmas'),
        json_object(
          'en', COALESCE(json_extract(sc.content_json, '$.en'), json('{}')),
          'si', COALESCE(json_extract(sc.content_json, '$.si'), json('{}')),
          'ta', json('{}')
        )
      ))
    ELSE NULL
  END
  FROM site_content sc WHERE sc.id = 1
)
WHERE experience_content_json IS NULL;
