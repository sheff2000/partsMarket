-- The vehicle selector is shared across articles. Equipment, engine codes and
-- production dates belong to an individual fitment assertion, not its key.
CREATE SCHEMA vehicles;
CREATE FUNCTION vehicles.market_key(s text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE catalog.strict_key(s)
    WHEN 'сша' THEN 'us' WHEN 'usa' THEN 'us' WHEN 'united states' THEN 'us'
    WHEN 'канада' THEN 'ca' WHEN 'canada' THEN 'ca'
    WHEN 'европа' THEN 'europe' WHEN 'ес' THEN 'eu'
    WHEN 'япония' THEN 'jp' WHEN 'japan' THEN 'jp'
    WHEN 'австралия' THEN 'au' WHEN 'australia' THEN 'au'
    ELSE catalog.strict_key(s) END
$$;
CREATE FUNCTION vehicles.trim_key(s text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN catalog.strict_key(s) IN ('ex-l','ex l','exl') THEN 'ex-l'
    ELSE catalog.strict_key(coalesce(s,'')) END
$$;
CREATE TABLE vehicles.models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  make text NOT NULL CHECK(length(make) BETWEEN 1 AND 100),
  model text NOT NULL CHECK(length(model) BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX fitment_model_name ON vehicles.models(catalog.strict_key(make),catalog.strict_key(model));
CREATE TABLE vehicles.years (model_year integer PRIMARY KEY CHECK(model_year BETWEEN 1886 AND 2200));
ALTER TABLE fitment.claims DROP CONSTRAINT claims_check2, DROP CONSTRAINT claims_check3, DROP CONSTRAINT claims_vehicle_id_fkey,
  ADD COLUMN source_year_from integer, ADD COLUMN source_year_to integer;
DROP TABLE fitment.vehicles;
CREATE TABLE vehicles.versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id uuid NOT NULL REFERENCES vehicles.models(id),
  generation text NOT NULL CHECK(length(generation)<=100),
  market text NOT NULL CHECK(length(market)<=100),
  body text NOT NULL CHECK(length(body)<=120),
  trim_name text NOT NULL CHECK(length(trim_name)<=160),
  created_by uuid NOT NULL REFERENCES staff.users(id)
);
CREATE UNIQUE INDEX vehicle_version ON vehicles.versions(model_id,catalog.strict_key(generation),
  vehicles.market_key(market),catalog.strict_key(body),vehicles.trim_key(trim_name));
CREATE TABLE vehicles.version_years (
  vehicle_id uuid NOT NULL REFERENCES vehicles.versions(id),
  model_year integer NOT NULL REFERENCES vehicles.years(model_year),
  PRIMARY KEY(vehicle_id,model_year)
);
CREATE VIEW vehicles.model_years AS
  SELECT DISTINCT v.model_id,y.model_year FROM vehicles.versions v JOIN vehicles.version_years y ON y.vehicle_id=v.id;

CREATE FUNCTION vehicles.register_version(brand text,car text,gen text,region text,shape text,edition text,yr integer,actor uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE mid uuid; vid uuid;
BEGIN
  INSERT INTO vehicles.models(make,model) VALUES(brand,car) ON CONFLICT DO NOTHING;
  SELECT id INTO STRICT mid FROM vehicles.models WHERE catalog.strict_key(make)=catalog.strict_key(brand)
    AND catalog.strict_key(model)=catalog.strict_key(car);
  INSERT INTO vehicles.versions(model_id,generation,market,body,trim_name,created_by)
    VALUES(mid,gen,region,shape,edition,actor) ON CONFLICT DO NOTHING;
  SELECT id INTO STRICT vid FROM vehicles.versions WHERE model_id=mid AND catalog.strict_key(generation)=catalog.strict_key(gen)
    AND vehicles.market_key(market)=vehicles.market_key(region) AND catalog.strict_key(body)=catalog.strict_key(shape)
    AND vehicles.trim_key(trim_name)=vehicles.trim_key(edition);
  INSERT INTO vehicles.years VALUES(yr) ON CONFLICT DO NOTHING;
  INSERT INTO vehicles.version_years VALUES(vid,yr) ON CONFLICT DO NOTHING;
  RETURN vid;
END;
$$;

-- Preserve the original source interval, including for existing research.
UPDATE fitment.claims SET source_year_from=year_from,source_year_to=year_to WHERE year_from<year_to;
INSERT INTO fitment.claims(part_id,source_id,source_revision,run_id,proposal_key,make,model,generation,modification,
  year_from,year_to,market,details,verdict,decision,note,updated_by,updated_at,diagram_id,diagram_revision,source_year_from,source_year_to)
SELECT part_id,source_id,source_revision,run_id,proposal_key||':'||yr,make,model,generation,modification,
  yr,yr,market,details,verdict,decision,note,updated_by,updated_at,diagram_id,diagram_revision,year_from,year_to
FROM fitment.claims CROSS JOIN LATERAL generate_series(year_from+1,year_to) yr;
UPDATE fitment.claims SET year_to=year_from,proposal_key=proposal_key||':'||year_from WHERE year_from<year_to;
UPDATE fitment.claims SET decision='pending' WHERE decision='confirmed' AND verdict='fits'
  AND (year_from IS NULL OR year_to IS NULL OR details->>'trim' ~ '[,;/]');
ALTER TABLE fitment.claims ADD CHECK(year_from=year_to), ADD UNIQUE(id,part_id,year_from);
-- One independently reviewable link per piece of evidence. The directory has
-- no dependency on claims, their sources, specific parts or the review process.
CREATE TABLE fitment.part_links (
  claim_id uuid PRIMARY KEY,
  part_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  model_year integer NOT NULL,
  certainty text NOT NULL CHECK(certainty IN ('exact','check')),
  FOREIGN KEY(claim_id,part_id,model_year) REFERENCES fitment.claims(id,part_id,year_from),
  FOREIGN KEY(vehicle_id,model_year) REFERENCES vehicles.version_years(vehicle_id,model_year)
);
CREATE INDEX fitment_link_lookup ON fitment.part_links(vehicle_id,model_year,part_id);
INSERT INTO fitment.part_links(claim_id,part_id,vehicle_id,model_year,certainty)
SELECT id,part_id,vehicles.register_version(make,model,generation,market,coalesce(details->>'body',''),
  coalesce(details->>'trim',''),year_from,updated_by),year_from,
  CASE WHEN source_year_from IS NOT NULL OR market='' OR coalesce(details->>'trim','')='' THEN 'check' ELSE 'exact' END
FROM fitment.claims WHERE decision='confirmed' AND verdict='fits';

CREATE OR REPLACE VIEW fitment.current_claims AS
SELECT f.diagram_id,f.diagram_revision,f.id,f.part_id,f.source_id,f.source_revision,f.run_id,f.proposal_key,
  l.vehicle_id,f.make,f.model,f.generation,f.modification,f.year_from,f.year_to,f.market,f.details,
  f.verdict,f.decision,f.note,f.updated_by,f.updated_at,f.revision,s.url,s.source_name,s.revision AS current_revision,
  ((f.diagram_id IS NOT NULL AND NOT EXISTS (SELECT FROM media.checked_items i WHERE i.id=f.diagram_id
      AND i.revision=f.diagram_revision AND i.position_id IS NOT NULL AND NOT i.stale)) OR s.revision<>f.source_revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
   OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key) AS stale,
  l.certainty,f.source_year_from,f.source_year_to
FROM fitment.claims f LEFT JOIN fitment.part_links l ON l.claim_id=f.id JOIN evidence.part_sources s ON s.id=f.source_id
JOIN catalog.parts p ON p.id=f.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

ALTER TABLE fitment.claims DROP COLUMN vehicle_id;

-- A specific exclusion affects only the overlapping year and trim. Unspecified
-- or compound trims still require review when opposed by another source.
CREATE OR REPLACE VIEW fitment.checked_claims AS
SELECT f.diagram_id,f.diagram_revision,f.id,f.part_id,f.source_id,f.source_revision,f.run_id,f.proposal_key,
  f.vehicle_id,f.make,f.model,f.generation,f.modification,f.year_from,f.year_to,f.market,f.details,
  f.verdict,f.decision,f.note,f.updated_by,f.updated_at,f.revision,f.url,f.source_name,f.current_revision,f.stale,
  f.decision<>'rejected' AND NOT f.stale AND (f.verdict<>'uncertain' OR f.certainty='check') AND EXISTS (
  SELECT FROM fitment.current_claims x WHERE x.part_id=f.part_id AND x.decision<>'rejected' AND NOT x.stale
    AND (x.verdict<>'uncertain' OR x.certainty='check') AND (x.verdict='excluded')<>(f.verdict='excluded')
    AND catalog.strict_key(x.make)=catalog.strict_key(f.make) AND catalog.strict_key(x.model)=catalog.strict_key(f.model)
    AND (x.generation='' OR f.generation='' OR catalog.strict_key(x.generation)=catalog.strict_key(f.generation))
    AND (x.market='' OR f.market='' OR vehicles.market_key(x.market)=vehicles.market_key(f.market))
    AND (vehicles.trim_key(x.details->>'trim')='' OR vehicles.trim_key(f.details->>'trim')=''
      OR x.details->>'trim' ~ '[,;/]' OR f.details->>'trim' ~ '[,;/]'
      OR vehicles.trim_key(x.details->>'trim')=vehicles.trim_key(f.details->>'trim'))
    AND int4range(x.year_from,x.year_to,'[]') && int4range(f.year_from,f.year_to,'[]')
) AS conflict,f.certainty,f.source_year_from,f.source_year_to FROM fitment.current_claims f;

-- One result per article/version/year. A warning survives additional sources.
CREATE VIEW fitment.active_links AS
SELECT part_id,vehicle_id,year_from AS model_year,
  CASE WHEN bool_or(certainty='check') THEN 'check' ELSE 'exact' END AS certainty
FROM fitment.checked_claims WHERE vehicle_id IS NOT NULL AND decision='confirmed' AND NOT stale AND NOT conflict
GROUP BY part_id,vehicle_id,year_from;
