ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check;
ALTER TABLE enrichment.runs ADD CHECK (block IN ('classification','text','translation','specifications','media'));
CREATE SCHEMA media;

-- Only an editor's confirmation can add shared nodes. An unreviewed suggestion stays local.
CREATE TABLE media.assembly_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 160),
  created_by uuid NOT NULL REFERENCES staff.users(id)
);
CREATE UNIQUE INDEX assembly_group_name ON media.assembly_groups ((catalog.strict_key(name) COLLATE "C"));
CREATE TABLE media.diagrams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES media.assembly_groups(id),
  origin text NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 240),
  code text NOT NULL CHECK (length(code)<=100),
  configuration text NOT NULL CHECK (length(configuration)<=300),
  created_by uuid NOT NULL REFERENCES staff.users(id)
);
-- Keep the lookup index bounded for long page URLs and multilingual captions.
CREATE UNIQUE INDEX diagram_identity ON media.diagrams(group_id,md5(origin),md5(title),md5(code),md5(configuration));
CREATE TABLE media.positions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  diagram_id uuid NOT NULL REFERENCES media.diagrams(id),
  callout text NOT NULL CHECK (length(btrim(callout)) BETWEEN 1 AND 60),
  created_by uuid NOT NULL REFERENCES staff.users(id),
  UNIQUE(diagram_id,callout)
);
CREATE TABLE media.items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  source_id uuid NOT NULL,
  FOREIGN KEY (part_id,source_id) REFERENCES evidence.part_sources(part_id,id),
  source_revision bigint NOT NULL CHECK (source_revision>0),
  run_id uuid REFERENCES enrichment.runs(id),
  proposal_key text,
  UNIQUE(part_id,source_id,proposal_key),
  kind text NOT NULL CHECK (kind IN ('photo','marking','installed','packaging','diagram','crop','location')),
  caption text NOT NULL CHECK (length(btrim(caption)) BETWEEN 1 AND 400),
  view text NOT NULL DEFAULT '' CHECK (length(view)<=100),
  image_url text NOT NULL DEFAULT '' CHECK (image_url='' OR (image_url ~ '^https?://' AND length(image_url)<=2048)),
  group_name text NOT NULL DEFAULT '' CHECK (length(group_name)<=160),
  title text NOT NULL DEFAULT '' CHECK (length(title)<=240),
  code text NOT NULL DEFAULT '' CHECK (length(code)<=100),
  configuration text NOT NULL DEFAULT '' CHECK (length(configuration)<=300),
  callout text NOT NULL DEFAULT '' CHECK (length(callout)<=60),
  position_id uuid REFERENCES media.positions(id),
  decision text NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','exact','reference','rejected')),
  CHECK ((position_id IS NOT NULL)=(kind IN ('diagram','crop') AND decision='exact')),
  rights text NOT NULL DEFAULT 'unknown' CHECK (rights IN ('unknown','allowed','denied')),
  rights_note text NOT NULL DEFAULT '' CHECK (length(rights_note)<=1000),
  CHECK (rights<>'allowed' OR (length(btrim(rights_note))>0 AND image_url<>'')),
  note text NOT NULL DEFAULT '' CHECK (length(note)<=1000),
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE INDEX media_position_items ON media.items(position_id) WHERE position_id IS NOT NULL;
CREATE INDEX media_review ON media.items(updated_by,updated_at DESC) WHERE decision='pending';
CREATE VIEW media.checked_items AS
SELECT i.*,s.url,s.source_name,s.findings,s.revision AS current_revision,
  (i.source_revision<>s.revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
    OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key) AS stale
FROM media.items i JOIN evidence.part_sources s ON s.id=i.source_id
JOIN catalog.parts p ON p.id=i.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

ALTER VIEW enrichment.progress RENAME TO specification_progress;
CREATE VIEW enrichment.progress AS
SELECT r.part_id,
  CASE WHEN r.state IN ('running','failed','stale') THEN r.state
    WHEN m.stale THEN 'stale' WHEN m.pending THEN 'review'
    WHEN r.state='empty' AND m.total>0 THEN 'done' ELSE r.state END AS state,
  r.has_draft OR m.pending AS has_draft,r.needs_review OR m.pending AS needs_review,
  r.texts_ready,r.stale OR m.stale AS stale,r.ru_ready,r.uk_ready,r.run_count,
  greatest(r.last_at,m.last_at) AS last_at,r.source_count,r.text_states,
  r.spec_review,r.spec_count,r.spec_draft,r.spec_stale,
  m.total AS media_count,m.pending AS media_review,m.stale AS media_stale
FROM enrichment.specification_progress r
LEFT JOIN LATERAL (
  SELECT count(*)::int total,coalesce(bool_or(i.stale),false) AS stale,
    coalesce(bool_or(i.decision='pending'),false) AS pending,max(i.updated_at) AS last_at
  FROM media.checked_items i WHERE i.part_id=r.part_id AND i.decision<>'rejected'
) m ON true;
