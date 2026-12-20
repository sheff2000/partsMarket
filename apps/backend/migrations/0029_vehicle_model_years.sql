-- A model can have a known year before any trim, market or body is known.
CREATE TABLE vehicles.annual (
  model_id uuid NOT NULL REFERENCES vehicles.models(id),
  model_year integer NOT NULL REFERENCES vehicles.years(model_year),
  PRIMARY KEY(model_id,model_year)
);
INSERT INTO vehicles.annual SELECT * FROM vehicles.model_years;
DROP VIEW vehicles.model_years;
ALTER TABLE vehicles.annual RENAME TO model_years;

-- Scopes record combinations actually observed. A scope without a trim is
-- evidence about a market/body/generation, never an extra named trim.
ALTER TABLE vehicles.versions RENAME TO scopes;
ALTER TABLE vehicles.version_years RENAME TO scope_years;
ALTER TABLE vehicles.scopes ADD UNIQUE(id,model_id);
ALTER TABLE vehicles.scope_years ADD COLUMN model_id uuid;
UPDATE vehicles.scope_years y SET model_id=s.model_id FROM vehicles.scopes s WHERE s.id=y.vehicle_id;
ALTER TABLE vehicles.scope_years ALTER COLUMN model_id SET NOT NULL,
  ADD FOREIGN KEY(vehicle_id,model_id) REFERENCES vehicles.scopes(id,model_id),
  ADD FOREIGN KEY(model_id,model_year) REFERENCES vehicles.model_years;
CREATE INDEX scope_years_by_model ON vehicles.scope_years(model_id,model_year);

ALTER TABLE fitment.part_links ADD COLUMN model_id uuid;
UPDATE fitment.part_links l SET model_id=s.model_id FROM vehicles.scopes s WHERE s.id=l.vehicle_id;
ALTER TABLE fitment.part_links ALTER COLUMN model_id SET NOT NULL, ALTER COLUMN vehicle_id DROP NOT NULL,
  ADD FOREIGN KEY(model_id,model_year) REFERENCES vehicles.model_years,
  ADD FOREIGN KEY(vehicle_id,model_id) REFERENCES vehicles.scopes(id,model_id);
CREATE INDEX fitment_model_lookup ON fitment.part_links(model_id,model_year,part_id);

-- A bare model-year link is distinct from every scoped link. Keep the same
-- lookup key throughout search, preview and conflict checking.
CREATE OR REPLACE VIEW fitment.current_claims AS
SELECT f.diagram_id,f.diagram_revision,f.id,f.part_id,f.source_id,f.source_revision,f.run_id,f.proposal_key,
  coalesce(l.vehicle_id,l.model_id) AS vehicle_id,f.make,f.model,f.generation,f.modification,f.year_from,f.year_to,f.market,f.details,
  f.verdict,f.decision,f.note,f.updated_by,f.updated_at,f.revision,s.url,s.source_name,s.revision AS current_revision,
  ((f.diagram_id IS NOT NULL AND NOT EXISTS (SELECT FROM media.checked_items i WHERE i.id=f.diagram_id
      AND i.revision=f.diagram_revision AND i.position_id IS NOT NULL AND NOT i.stale)) OR s.revision<>f.source_revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
   OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key) AS stale,
  l.certainty,f.source_year_from,f.source_year_to
FROM fitment.claims f LEFT JOIN fitment.part_links l ON l.claim_id=f.id JOIN evidence.part_sources s ON s.id=f.source_id
JOIN catalog.parts p ON p.id=f.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

UPDATE fitment.part_links l SET vehicle_id=NULL FROM vehicles.scopes s
  WHERE l.vehicle_id=s.id AND (s.generation,s.market,s.body,s.trim_name)=('','','','');
DELETE FROM vehicles.scope_years y USING vehicles.scopes s
  WHERE y.vehicle_id=s.id AND (s.generation,s.market,s.body,s.trim_name)=('','','','');
DELETE FROM vehicles.scopes WHERE (generation,market,body,trim_name)=('','','','');
ALTER TABLE vehicles.scopes ADD CHECK ((generation,market,body,trim_name)<>('','','',''));

CREATE VIEW vehicles.year_trims AS
  SELECT y.model_id,y.model_year,vehicles.trim_key(s.trim_name) AS trim_key,min(s.trim_name) AS trim_name
  FROM vehicles.scope_years y JOIN vehicles.scopes s ON s.id=y.vehicle_id
  WHERE s.trim_name<>'' GROUP BY y.model_id,y.model_year,vehicles.trim_key(s.trim_name);

-- Preserve raw engine descriptions and their scope. Equal displacement or
-- cylinder count does not prove that two engine codes are interchangeable.
CREATE TABLE vehicles.year_engines (
  model_id uuid NOT NULL, model_year integer NOT NULL, vehicle_id uuid,
  engine text NOT NULL CHECK(length(btrim(engine)) BETWEEN 1 AND 160),
  created_by uuid NOT NULL REFERENCES staff.users(id),
  FOREIGN KEY(model_id,model_year) REFERENCES vehicles.model_years,
  FOREIGN KEY(vehicle_id,model_year) REFERENCES vehicles.scope_years,
  FOREIGN KEY(vehicle_id,model_id) REFERENCES vehicles.scopes(id,model_id)
);
CREATE UNIQUE INDEX engine_spelling ON vehicles.year_engines
  (model_id,model_year,vehicle_id,catalog.strict_key(engine)) NULLS NOT DISTINCT;
INSERT INTO vehicles.year_engines
  SELECT l.model_id,l.model_year,l.vehicle_id,f.details->>'engine',f.updated_by
  FROM fitment.part_links l JOIN fitment.checked_claims f ON f.id=l.claim_id
  WHERE NOT f.stale AND NOT f.conflict AND f.details->>'engine'<>''
  ON CONFLICT DO NOTHING;

DROP FUNCTION vehicles.register_version(text,text,text,text,text,text,integer,uuid);
CREATE FUNCTION vehicles.register_version(brand text,car text,gen text,region text,shape text,edition text,
  yr integer,actor uuid,motor text DEFAULT '')
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE mid uuid; vid uuid;
BEGIN
  INSERT INTO vehicles.models(make,model) VALUES(brand,car) ON CONFLICT DO NOTHING;
  SELECT id INTO STRICT mid FROM vehicles.models WHERE catalog.strict_key(make)=catalog.strict_key(brand)
    AND catalog.strict_key(model)=catalog.strict_key(car);
  INSERT INTO vehicles.years VALUES(yr) ON CONFLICT DO NOTHING;
  INSERT INTO vehicles.model_years VALUES(mid,yr) ON CONFLICT DO NOTHING;
  IF (gen,region,shape,edition)<>('','','','') THEN
    INSERT INTO vehicles.scopes(model_id,generation,market,body,trim_name,created_by)
      VALUES(mid,gen,region,shape,edition,actor) ON CONFLICT DO NOTHING;
    SELECT id INTO STRICT vid FROM vehicles.scopes WHERE model_id=mid AND catalog.strict_key(generation)=catalog.strict_key(gen)
      AND vehicles.market_key(market)=vehicles.market_key(region) AND catalog.strict_key(body)=catalog.strict_key(shape)
      AND vehicles.trim_key(trim_name)=vehicles.trim_key(edition);
    INSERT INTO vehicles.scope_years(vehicle_id,model_year,model_id) VALUES(vid,yr,mid) ON CONFLICT DO NOTHING;
  END IF;
  IF motor<>'' THEN
    INSERT INTO vehicles.year_engines VALUES(mid,yr,vid,motor,actor) ON CONFLICT DO NOTHING;
  END IF;
  RETURN coalesce(vid,mid);
END;
$$;
