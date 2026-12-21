-- Retire the test directory in one migration. Keep all unrelated evidence and workflows.
ALTER SCHEMA fitment RENAME TO retired_fitment;
ALTER SCHEMA vehicles RENAME TO retired_vehicles;
CREATE SCHEMA vehicles;
CREATE SCHEMA fitment;

CREATE FUNCTION vehicles.name_key(s text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog AS $$
  SELECT regexp_replace(lower(normalize(s,NFKC)), '[[:space:]‐‑–—-]+','','g')
$$;

CREATE TABLE vehicles.makes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND vehicles.name_key(name)<>'')
);
CREATE TABLE vehicles.models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  make_id uuid NOT NULL REFERENCES vehicles.makes,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100 AND vehicles.name_key(name)<>''),
  UNIQUE(make_id,id)
);
-- Each canonical name shares a namespace with its approved aliases.
CREATE TABLE vehicles.make_names (
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  key text GENERATED ALWAYS AS (vehicles.name_key(name)) STORED PRIMARY KEY CHECK (key<>''),
  make_id uuid NOT NULL REFERENCES vehicles.makes
);
CREATE TABLE vehicles.model_names (
  make_id uuid NOT NULL,
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  key text GENERATED ALWAYS AS (vehicles.name_key(name)) STORED CHECK (key<>''),
  model_id uuid NOT NULL,
  PRIMARY KEY(make_id,key),
  FOREIGN KEY(make_id,model_id) REFERENCES vehicles.models(make_id,id)
);
CREATE FUNCTION vehicles.canonical_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='makes' THEN
    INSERT INTO vehicles.make_names(name,make_id) VALUES(NEW.name,NEW.id);
  ELSE
    INSERT INTO vehicles.model_names(make_id,name,model_id) VALUES(NEW.make_id,NEW.name,NEW.id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER make_name AFTER INSERT ON vehicles.makes FOR EACH ROW EXECUTE FUNCTION vehicles.canonical_name();
CREATE TRIGGER model_name AFTER INSERT ON vehicles.models FOR EACH ROW EXECUTE FUNCTION vehicles.canonical_name();

CREATE TABLE vehicles.cars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id uuid NOT NULL REFERENCES vehicles.models,
  model_year int NOT NULL CHECK(model_year BETWEEN 1886 AND 2200),
  created_by uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(model_id,model_year),
  UNIQUE(id,model_year)
);
CREATE INDEX cars_year ON vehicles.cars(model_year);
CREATE VIEW vehicles.directory AS
  SELECT c.id,c.model_year,m.id AS model_id,m.name AS model,b.id AS make_id,b.name AS make
  FROM vehicles.cars c JOIN vehicles.models m ON m.id=c.model_id JOIN vehicles.makes b ON b.id=m.make_id;

CREATE FUNCTION vehicles.register(brand text,car text,yr int,actor uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE b uuid; m uuid; v uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(742001,34);
  SELECT make_id INTO b FROM vehicles.make_names WHERE key=vehicles.name_key(brand);
  IF b IS NULL THEN INSERT INTO vehicles.makes(name) VALUES(brand) RETURNING id INTO b; END IF;
  SELECT model_id INTO m FROM vehicles.model_names WHERE make_id=b AND key=vehicles.name_key(car);
  IF m IS NULL THEN INSERT INTO vehicles.models(make_id,name) VALUES(b,car) RETURNING id INTO m; END IF;
  INSERT INTO vehicles.cars(model_id,model_year,created_by) VALUES(m,yr,actor)
    ON CONFLICT DO NOTHING RETURNING id INTO v;
  IF v IS NULL THEN SELECT id INTO STRICT v FROM vehicles.cars WHERE model_id=m AND model_year=yr; END IF;
  RETURN v;
END $$;

-- One link per part and model year. Conditions and individual sources live on evidence.
CREATE TABLE fitment.part_links (
  part_id uuid NOT NULL REFERENCES catalog.parts,
  vehicle_id uuid NOT NULL REFERENCES vehicles.cars,
  PRIMARY KEY(part_id,vehicle_id)
);
CREATE INDEX vehicle_parts ON fitment.part_links(vehicle_id,part_id);
CREATE TABLE fitment.claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL REFERENCES catalog.parts,
  vehicle_id uuid,
  make text NOT NULL CHECK(length(make) BETWEEN 1 AND 100 AND vehicles.name_key(make)<>''),
  model text NOT NULL CHECK(length(model) BETWEEN 1 AND 100 AND vehicles.name_key(model)<>''),
  raw_make_key text GENERATED ALWAYS AS (vehicles.name_key(make)) STORED,
  raw_model_key text GENERATED ALWAYS AS (vehicles.name_key(model)) STORED,
  model_year int CHECK(model_year BETWEEN 1886 AND 2200),
  source_year_from int,source_year_to int,
  source_id uuid NOT NULL,source_revision bigint NOT NULL,
  diagram_id uuid,diagram_revision bigint,
  run_id uuid REFERENCES enrichment.runs,
  proposal_key text,
  details jsonb NOT NULL CHECK(jsonb_typeof(details)='object'),
  note text NOT NULL DEFAULT '' CHECK(length(note)<=1200),
  verdict text NOT NULL CHECK(verdict IN ('fits','uncertain','excluded')),
  decision text NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','confirmed','rejected')),
  whole_year boolean NOT NULL DEFAULT false,
  updated_by uuid NOT NULL REFERENCES staff.users,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  FOREIGN KEY(part_id,source_id) REFERENCES evidence.part_sources(part_id,id),
  FOREIGN KEY(part_id,diagram_id) REFERENCES media.items(part_id,id),
  FOREIGN KEY(vehicle_id,model_year) REFERENCES vehicles.cars(id,model_year),
  FOREIGN KEY(part_id,vehicle_id) REFERENCES fitment.part_links,
  UNIQUE(part_id,source_id,proposal_key),
  CHECK(decision<>'confirmed' OR model_year IS NOT NULL),
  CHECK((vehicle_id IS NOT NULL)=(decision='confirmed' AND verdict<>'excluded')),
  CHECK(NOT whole_year OR (verdict='fits' AND details='{}' AND note=''))
);
CREATE INDEX claim_source ON fitment.claims(source_id);
CREATE INDEX claim_annual ON fitment.claims(part_id,model_year);
CREATE VIEW fitment.current_claims AS
SELECT f.*,s.url,s.source_name,s.revision AS current_revision,
  coalesce(b.name,f.make) AS display_make,coalesce(m.name,f.model) AS display_model,
  coalesce('id:'||b.id::text,'name:'||f.raw_make_key) AS make_key,coalesce('id:'||m.id::text,'name:'||f.raw_model_key) AS model_key,
  b.id AS matched_make,m.id AS matched_model,v.id AS matched_vehicle,
  status.stale
FROM fitment.claims f JOIN evidence.part_sources s ON s.id=f.source_id
JOIN catalog.parts p ON p.id=f.part_id JOIN catalog.brands pb ON pb.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN vehicles.make_names bn ON bn.key=f.raw_make_key
LEFT JOIN vehicles.makes b ON b.id=bn.make_id
LEFT JOIN vehicles.model_names mn ON mn.make_id=b.id AND mn.key=f.raw_model_key
LEFT JOIN vehicles.models m ON m.id=mn.model_id
LEFT JOIN vehicles.cars v ON v.model_id=m.id AND v.model_year=f.model_year
LEFT JOIN media.checked_items i ON i.id=f.diagram_id AND i.revision=f.diagram_revision AND i.position_id IS NOT NULL AND NOT i.stale
-- Evaluate the revision check once per claim, before the two conflict windows.
CROSS JOIN LATERAL (
  SELECT (s.revision<>f.source_revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
    OR catalog.strict_key(s.brand_name)<>catalog.strict_key(pb.name) OR catalog.strict_key(s.number)<>n.strict_key
    OR (f.diagram_id IS NOT NULL AND i.id IS NULL)) AS stale OFFSET 0
) status;

-- Opposite decisions for the same conditions or a blanket exclusion block the pair.
-- Limited exclusions never create a positive link and prevent an unconditional match.
CREATE VIEW fitment.checked_claims AS
SELECT f.*,coalesce(f.model_year IS NOT NULL AND NOT f.stale AND f.decision<>'rejected' AND
  CASE WHEN f.verdict='excluded' THEN
    bool_or(positive) OVER same_conditions OR bool_or(positive AND whole_year) OVER same_car
    OR (details='{}' AND note='' AND bool_or(positive) OVER same_car)
  ELSE
    bool_or(negative) OVER same_conditions OR bool_or(negative AND details='{}' AND note='') OVER same_car
    OR (whole_year AND bool_or(negative) OVER same_car)
  END,false) AS conflict
FROM (
  SELECT c.*,NOT stale AND decision<>'rejected' AND verdict<>'excluded' AS positive,
    NOT stale AND decision<>'rejected' AND verdict='excluded' AS negative
  FROM fitment.current_claims c
) f
WINDOW same_car AS (PARTITION BY part_id,model_year,make_key,model_key),
  same_conditions AS (PARTITION BY part_id,model_year,make_key,model_key,details,note);

-- Non-null claim.vehicle_id is constrained to an existing part_links pair.
CREATE VIEW fitment.active_links AS
SELECT part_id,matched_vehicle AS vehicle_id,model_year,
  CASE WHEN bool_and(whole_year) FILTER(WHERE NOT stale AND decision<>'rejected')
    THEN 'exact' ELSE 'check' END AS certainty
FROM fitment.checked_claims
GROUP BY part_id,matched_vehicle,model_year
HAVING bool_or(vehicle_id=matched_vehicle AND NOT stale)
  AND NOT bool_or(conflict OR (stale AND decision='confirmed'));

CREATE TABLE vehicles.pages (
  vehicle_id uuid PRIMARY KEY REFERENCES vehicles.cars,
  ru jsonb NOT NULL,uk jsonb NOT NULL,sources jsonb NOT NULL,
  reviewed boolean NOT NULL DEFAULT false, revision bigint NOT NULL DEFAULT 1,
  updated_by uuid NOT NULL REFERENCES staff.users,updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check,
  ALTER COLUMN part_id DROP NOT NULL, ALTER COLUMN brand_id DROP NOT NULL,
  ADD COLUMN car_id uuid REFERENCES vehicles.cars,
  ADD CHECK(block IN ('classification','text','translation','specifications','media','fitment','relations','locate','localization','vehicle_copy')),
  ADD CHECK((block='vehicle_copy' AND car_id IS NOT NULL AND part_id IS NULL AND brand_id IS NULL)
    OR (block<>'vehicle_copy' AND car_id IS NULL AND part_id IS NOT NULL AND brand_id IS NOT NULL));
CREATE UNIQUE INDEX car_research_active ON enrichment.runs(car_id) WHERE status='running' AND block='vehicle_copy';
CREATE INDEX car_history ON enrichment.runs(car_id,started_at DESC) WHERE car_id IS NOT NULL;

CREATE OR REPLACE VIEW enrichment.fitment_progress AS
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

DROP SCHEMA retired_fitment CASCADE;
DROP SCHEMA retired_vehicles CASCADE;
-- Preserve shared source pages, including pages also used by texts and images.
UPDATE evidence.part_sources s SET run_id=NULL FROM enrichment.runs r WHERE r.block='fitment' AND s.run_id=r.id;
DELETE FROM enrichment.runs WHERE block='fitment';
