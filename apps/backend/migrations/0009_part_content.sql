CREATE SCHEMA evidence;
CREATE SCHEMA content;

-- A finding describes one source as seen for a specific part.
CREATE TABLE evidence.part_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  brand_id uuid NOT NULL REFERENCES catalog.brands(id),
  brand_name text NOT NULL,
  number text NOT NULL,
  url text NOT NULL CHECK (url ~ '^https?://' AND length(url)<=2048),
  source_name text NOT NULL CHECK (length(btrim(source_name)) BETWEEN 1 AND 200),
  original_name text NOT NULL DEFAULT '' CHECK (length(original_name)<=500),
  findings text NOT NULL DEFAULT '' CHECK (length(findings)<=4000),
  CHECK (length(btrim(original_name || findings))>0),
  recorded_by uuid NOT NULL REFERENCES staff.users(id),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decision text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','accepted','rejected')),
  review_note text NOT NULL DEFAULT '' CHECK (length(review_note)<=1000),
  reviewed_by uuid REFERENCES staff.users(id),
  reviewed_at timestamptz,
  CHECK ((decision='pending' AND reviewed_by IS NULL AND reviewed_at IS NULL)
      OR (decision<>'pending' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK (decision<>'rejected' OR length(btrim(review_note))>0),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  UNIQUE (part_id,id),
  UNIQUE (part_id,url)
);

CREATE TABLE content.part_texts (
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  language text NOT NULL CHECK (language IN ('uk','ru','en')),
  name text NOT NULL DEFAULT '' CHECK (length(name)<=500),
  aliases text[] NOT NULL DEFAULT '{}' CHECK (cardinality(aliases)<=50),
  short_description text NOT NULL DEFAULT '' CHECK (length(short_description)<=1000),
  description text NOT NULL DEFAULT '' CHECK (length(description)<=6000),
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewed_by uuid REFERENCES staff.users(id),
  reviewed_at timestamptz,
  CHECK ((reviewed_by IS NULL)=(reviewed_at IS NULL)),
  CHECK (reviewed_by IS NULL OR (length(btrim(name))>0 AND length(btrim(short_description))>0)),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  PRIMARY KEY (part_id,language)
);

-- A change to an underlying observation invalidates the earlier review.
CREATE TABLE content.text_sources (
  part_id uuid NOT NULL,
  language text NOT NULL,
  source_id uuid NOT NULL,
  source_revision bigint NOT NULL CHECK (source_revision>0),
  PRIMARY KEY (part_id,language,source_id),
  FOREIGN KEY (part_id,language) REFERENCES content.part_texts(part_id,language),
  FOREIGN KEY (part_id,source_id) REFERENCES evidence.part_sources(part_id,id)
);
CREATE INDEX text_sources_source_idx ON content.text_sources(source_id);
