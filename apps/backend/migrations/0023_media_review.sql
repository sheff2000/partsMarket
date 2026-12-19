-- Identifying a picture does not confirm a position in a vehicle assembly.
ALTER TABLE media.items DROP CONSTRAINT items_check,
  ADD CHECK (position_id IS NULL OR (kind IN ('diagram','crop') AND decision='exact'));

-- Dismissing a page from photo search leaves evidence and saved files intact.
CREATE TABLE media.source_visibility (
  part_id uuid NOT NULL,
  source_id uuid NOT NULL,
  FOREIGN KEY(part_id,source_id) REFERENCES evidence.part_sources(part_id,id),
  PRIMARY KEY(part_id,source_id),
  hidden boolean NOT NULL,
  dismissed_ids uuid[] NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0)
);
