-- Generated metadata is derived on read. Keep only editorial overrides, also after reset for optimistic locking.
CREATE TABLE content.part_seo (
  part_id uuid NOT NULL,
  language text NOT NULL CHECK(language IN ('ru','uk')),
  FOREIGN KEY(part_id,language) REFERENCES content.part_texts(part_id,language),
  PRIMARY KEY(part_id,language),
  title text NOT NULL CHECK(length(title)<=200),
  description text NOT NULL CHECK(length(description)<=500),
  text_revision bigint NOT NULL CHECK(text_revision>0),
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0)
);
