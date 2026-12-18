ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check;
ALTER TABLE enrichment.runs ADD CHECK(block IN ('classification','text','translation','specifications','media','fitment'));
CREATE SCHEMA fitment;

-- A scope can stop at model or generation. Missing detail never means all configurations.
CREATE TABLE fitment.vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  make text NOT NULL CHECK(length(btrim(make)) BETWEEN 1 AND 100),
  model text NOT NULL CHECK(length(btrim(model)) BETWEEN 1 AND 100),
  generation text NOT NULL CHECK(length(generation)<=100),
  modification text NOT NULL CHECK(length(modification)<=160),
  created_by uuid NOT NULL REFERENCES staff.users(id)
);
CREATE UNIQUE INDEX vehicle_names ON fitment.vehicles
  (catalog.strict_key(make),catalog.strict_key(model),catalog.strict_key(generation),catalog.strict_key(modification));

ALTER TABLE media.items ADD UNIQUE(part_id,id);
CREATE TABLE fitment.claims (
  diagram_id uuid,diagram_revision bigint,
  FOREIGN KEY(part_id,diagram_id) REFERENCES media.items(part_id,id),
  CHECK ((diagram_id IS NULL)=(diagram_revision IS NULL)),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  source_id uuid NOT NULL,
  FOREIGN KEY(part_id,source_id) REFERENCES evidence.part_sources(part_id,id),
  source_revision bigint NOT NULL CHECK(source_revision>0),
  run_id uuid REFERENCES enrichment.runs(id),
  proposal_key text,
  UNIQUE(part_id,source_id,proposal_key),
  vehicle_id uuid REFERENCES fitment.vehicles(id),
  make text NOT NULL CHECK(length(btrim(make)) BETWEEN 1 AND 100),
  model text NOT NULL CHECK(length(btrim(model)) BETWEEN 1 AND 100),
  generation text NOT NULL CHECK(length(generation)<=100),
  modification text NOT NULL CHECK(length(modification)<=160),
  year_from int CHECK(year_from BETWEEN 1886 AND 2200),
  year_to int CHECK(year_to BETWEEN 1886 AND 2200),
  CHECK(year_from<=year_to),
  market text NOT NULL CHECK(length(market)<=100),
  details jsonb NOT NULL CHECK(jsonb_typeof(details)='object'),
  verdict text NOT NULL CHECK(verdict IN ('fits','excluded','uncertain')),
  decision text NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','confirmed','rejected')),
  CHECK((decision='confirmed')=(vehicle_id IS NOT NULL)),
  CHECK(decision<>'confirmed' OR verdict<>'uncertain'),
  note text NOT NULL CHECK(length(note)<=1200),
  CHECK(decision<>'rejected' OR length(btrim(note))>0),
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE INDEX fitment_vehicles ON fitment.claims(vehicle_id,part_id) WHERE decision='confirmed';
CREATE INDEX fitment_drafts ON fitment.claims(updated_by,updated_at DESC) WHERE decision='pending';
CREATE VIEW fitment.current_claims AS
SELECT f.*,s.url,s.source_name,s.revision AS current_revision,
  ((f.diagram_id IS NOT NULL AND NOT EXISTS (SELECT FROM media.checked_items i WHERE i.id=f.diagram_id
      AND i.revision=f.diagram_revision AND i.position_id IS NOT NULL AND NOT i.stale)) OR s.revision<>f.source_revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
   OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key) AS stale
FROM fitment.claims f JOIN evidence.part_sources s ON s.id=f.source_id
JOIN catalog.parts p ON p.id=f.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

-- A potential overlap is a reason to check, never a reason to choose one source silently.
CREATE VIEW fitment.checked_claims AS
SELECT f.*, f.decision<>'rejected' AND NOT f.stale AND f.verdict<>'uncertain' AND EXISTS (
  SELECT FROM fitment.current_claims x WHERE x.part_id=f.part_id AND x.decision<>'rejected' AND NOT x.stale
    AND x.verdict<>'uncertain' AND x.verdict<>f.verdict
    AND catalog.strict_key(x.make)=catalog.strict_key(f.make) AND catalog.strict_key(x.model)=catalog.strict_key(f.model)
    AND (x.generation='' OR f.generation='' OR catalog.strict_key(x.generation)=catalog.strict_key(f.generation))
    AND (x.modification='' OR f.modification='' OR catalog.strict_key(x.modification)=catalog.strict_key(f.modification))
    AND (x.market='' OR f.market='' OR catalog.strict_key(x.market)=catalog.strict_key(f.market))
    AND int4range(x.year_from,x.year_to,'[]') && int4range(f.year_from,f.year_to,'[]')
) AS conflict FROM fitment.current_claims f;

ALTER VIEW enrichment.progress RENAME TO classification_progress;
CREATE VIEW enrichment.progress AS
SELECT r.part_id,
  CASE WHEN r.state IN ('running','failed','stale') THEN r.state
    WHEN f.stale THEN 'stale' WHEN f.review THEN 'review'
    WHEN r.state='empty' AND f.total>0 THEN 'done' ELSE r.state END AS state,
  r.has_draft OR f.pending AS has_draft,r.needs_review OR f.review AS needs_review,r.texts_ready,
  r.stale OR f.stale AS stale,r.ru_ready,r.uk_ready,r.run_count,greatest(r.last_at,f.last_at) AS last_at,
  r.source_count,r.text_states,r.spec_review,r.spec_count,r.spec_draft,r.spec_stale,
  r.media_count,r.media_review,r.media_stale,r.tax_review,
  f.total AS fitment_count,f.review AS fitment_review,f.stale AS fitment_stale
FROM enrichment.classification_progress r LEFT JOIN LATERAL (
  SELECT count(*)::int total,coalesce(bool_or(stale),false) stale,coalesce(bool_or(decision='pending'),false) pending,
    coalesce(bool_or(decision='pending' OR conflict),false) review,max(updated_at) last_at
  FROM fitment.checked_claims WHERE part_id=r.part_id AND decision<>'rejected'
) f ON true;
