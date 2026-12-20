-- Missing dimensions are absent keys. Containment requires every known
-- restriction to be present on the target, in the same model year.
CREATE FUNCTION fitment.dimensions(gen text,region text,body text,edition text,motor text)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object('generation',nullif(catalog.strict_key(gen),''),
    'market',nullif(vehicles.market_key(region),''),'body',nullif(catalog.strict_key(body),''),
    'trim',nullif(vehicles.trim_key(edition),''),'engine',nullif(catalog.strict_key(motor),'')))
$$;

-- A narrower exclusion can resolve a general, already reviewed link. An
-- exclusion against the very same configuration remains a real conflict.
CREATE OR REPLACE VIEW fitment.checked_claims AS
SELECT f.diagram_id,f.diagram_revision,f.id,f.part_id,f.source_id,f.source_revision,f.run_id,f.proposal_key,
  f.vehicle_id,f.make,f.model,f.generation,f.modification,f.year_from,f.year_to,f.market,f.details,
  f.verdict,f.decision,f.note,f.updated_by,f.updated_at,f.revision,f.url,f.source_name,f.current_revision,f.stale,
  f.decision<>'rejected' AND NOT f.stale AND (f.verdict<>'uncertain' OR f.certainty='check') AND EXISTS (
  SELECT FROM fitment.current_claims x
  CROSS JOIN LATERAL (SELECT
    fitment.dimensions(f.generation,f.market,f.details->>'body',f.details->>'trim',f.details->>'engine') AS fd,
    fitment.dimensions(x.generation,x.market,x.details->>'body',x.details->>'trim',x.details->>'engine') AS xd
  ) dims WHERE x.part_id=f.part_id AND x.decision<>'rejected' AND NOT x.stale
    AND (x.verdict<>'uncertain' OR x.certainty='check') AND (x.verdict='excluded')<>(f.verdict='excluded')
    AND catalog.strict_key(x.make)=catalog.strict_key(f.make) AND catalog.strict_key(x.model)=catalog.strict_key(f.model)
    AND (x.generation='' OR f.generation='' OR catalog.strict_key(x.generation)=catalog.strict_key(f.generation))
    AND (x.market='' OR f.market='' OR vehicles.market_key(x.market)=vehicles.market_key(f.market))
    AND (vehicles.trim_key(x.details->>'trim')='' OR vehicles.trim_key(f.details->>'trim')=''
      OR x.details->>'trim' ~ '[,;/]' OR f.details->>'trim' ~ '[,;/]'
      OR vehicles.trim_key(x.details->>'trim')=vehicles.trim_key(f.details->>'trim'))
    AND NOT (f.details->>'trim' !~ '[,;/]' AND x.details->>'trim' !~ '[,;/]'
      AND f.year_from IS NOT NULL AND x.year_from IS NOT NULL
      AND f.year_to IS NOT NULL AND x.year_to IS NOT NULL AND fd<>xd
      AND ((f.vehicle_id IS NOT NULL AND x.verdict='excluded' AND xd @> fd)
        OR (x.vehicle_id IS NOT NULL AND f.verdict='excluded' AND fd @> xd)))
    AND int4range(x.year_from,x.year_to,'[]') && int4range(f.year_from,f.year_to,'[]')
) AS conflict,f.certainty,f.source_year_from,f.source_year_to FROM fitment.current_claims f;

-- A projected match has no independent claim and cannot itself propagate.
-- Keep the source claim ID so the editor can show the original restrictions.
CREATE FUNCTION fitment.lookup(article uuid)
RETURNS TABLE(claim_id uuid,vehicle_id uuid,model_year integer,generation text,market text,
  body text,trim_name text,engine text,certainty text,derived boolean,broader boolean)
LANGUAGE sql STABLE AS $$
  WITH evidence AS MATERIALIZED (
    SELECT f.*,fitment.dimensions(f.generation,f.market,f.details->>'body',f.details->>'trim',f.details->>'engine') AS dims
    FROM fitment.checked_claims f WHERE f.part_id=article AND f.decision<>'rejected' AND NOT f.stale
  ), direct AS MATERIALIZED (
    SELECT f.*,l.model_id FROM evidence f JOIN fitment.part_links l ON l.claim_id=f.id
    WHERE f.decision='confirmed' AND NOT f.conflict
  ), targets AS (
    SELECT y.model_id,y.model_year,s.id AS vehicle_id,s.generation,s.market,s.body,s.trim_name,coalesce(e.engine,'') AS engine
    FROM vehicles.scope_years y JOIN vehicles.scopes s ON s.id=y.vehicle_id
    LEFT JOIN vehicles.year_engines e ON e.vehicle_id=y.vehicle_id AND e.model_year=y.model_year
    UNION ALL
    SELECT e.model_id,e.model_year,e.model_id,'','','','',e.engine
    FROM vehicles.year_engines e WHERE e.vehicle_id IS NULL
  ), narrower AS MATERIALIZED (
    SELECT d.id,t.*,k.dims FROM direct d JOIN targets t ON t.model_id=d.model_id AND t.model_year=d.year_from
    CROSS JOIN LATERAL (SELECT fitment.dimensions(t.generation,t.market,t.body,t.trim_name,t.engine) AS dims) k
    WHERE k.dims @> d.dims AND k.dims<>d.dims
  ), todo AS (
    SELECT n.* FROM narrower n
    WHERE NOT EXISTS (SELECT FROM direct d WHERE d.model_id=n.model_id AND d.year_from=n.model_year AND d.dims=n.dims)
      AND NOT EXISTS (SELECT FROM evidence x JOIN vehicles.models m ON m.id=n.model_id
        WHERE x.verdict='excluded' AND catalog.strict_key(x.make)=catalog.strict_key(m.make)
        AND catalog.strict_key(x.model)=catalog.strict_key(m.model)
        AND n.model_year <@ int4range(x.year_from,x.year_to,'[]') AND n.dims @> x.dims)
  )
  SELECT d.id,d.vehicle_id,d.year_from,d.generation,d.market,d.details->>'body',d.details->>'trim',d.details->>'engine',
    CASE WHEN b.has_children OR bool_or(d.certainty='check') OVER (PARTITION BY d.model_id,d.year_from,d.dims)
      THEN 'check' ELSE 'exact' END,false,b.has_children
  FROM direct d CROSS JOIN LATERAL (SELECT EXISTS(SELECT FROM narrower n WHERE n.id=d.id) AS has_children) b
  WHERE NOT EXISTS(SELECT FROM narrower n WHERE n.id=d.id AND n.vehicle_id=d.vehicle_id)
  UNION ALL
  SELECT t.id,t.vehicle_id,t.model_year,t.generation,t.market,t.body,t.trim_name,t.engine,'check',true,false FROM todo t
$$;
