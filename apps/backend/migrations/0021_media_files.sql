-- Decoded, orientation-corrected images only. Keep the bytes out of ordinary catalog queries.
CREATE TABLE media.files (
  digest text PRIMARY KEY CHECK(digest ~ '^[0-9a-f]{64}$'),
  image bytea NOT NULL CHECK(octet_length(image) BETWEEN 1 AND 12582912),
  thumbnail bytea NOT NULL CHECK(octet_length(thumbnail) BETWEEN 1 AND 1048576),
  width int NOT NULL CHECK(width BETWEEN 1 AND 4096),
  height int NOT NULL CHECK(height BETWEEN 1 AND 4096)
);
ALTER TABLE media.items
  ALTER COLUMN source_id DROP NOT NULL,
  ALTER COLUMN source_revision DROP NOT NULL,
  DROP CONSTRAINT items_kind_check,
  DROP CONSTRAINT items_check1,
  ADD COLUMN file_digest text REFERENCES media.files(digest),
  ADD COLUMN local_brand text, ADD COLUMN local_number text,
  ADD COLUMN derived_from uuid,
  ADD COLUMN region jsonb,
  ADD FOREIGN KEY(part_id,derived_from) REFERENCES media.items(part_id,id),
  ADD CHECK((derived_from IS NULL)=(region IS NULL) AND derived_from<>id),
  ADD CHECK((source_id IS NOT NULL AND source_revision IS NOT NULL AND local_brand IS NULL AND local_number IS NULL)
    OR (source_id IS NULL AND source_revision IS NULL AND file_digest IS NOT NULL
      AND local_brand IS NOT NULL AND local_number IS NOT NULL AND image_url='')),
  ADD CHECK(kind IN ('photo','marking','installed','packaging','diagram','crop','location','outline')),
  ADD CHECK(rights<>'allowed' OR (length(btrim(rights_note))>0 AND (image_url<>'' OR file_digest IS NOT NULL)));
CREATE INDEX media_item_files ON media.items(part_id,file_digest) WHERE file_digest IS NOT NULL;

-- Preserve the existing column order for progress and fitment views.
CREATE OR REPLACE VIEW media.checked_items AS
SELECT i.id,i.part_id,i.source_id,i.source_revision,i.run_id,i.proposal_key,i.kind,i.caption,i.view,
  i.image_url,i.group_name,i.title,i.code,i.configuration,i.callout,i.position_id,i.decision,i.rights,
  i.rights_note,i.note,i.updated_by,i.updated_at,i.revision,
  s.url,s.source_name,s.findings,s.revision AS current_revision,
  CASE WHEN i.source_id IS NULL THEN catalog.strict_key(i.local_brand)<>catalog.strict_key(b.name)
    OR catalog.strict_key(i.local_number)<>n.strict_key
    ELSE i.source_revision<>s.revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
      OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key END AS stale,
  i.file_digest,i.derived_from,i.region
FROM media.items i LEFT JOIN evidence.part_sources s ON s.id=i.source_id
JOIN catalog.parts p ON p.id=i.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id;
