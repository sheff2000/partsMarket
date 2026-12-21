-- Only complete, explicit equipment clauses can separate two otherwise
-- overlapping statements. Unknown codes, free prose and mixed signals stay unknown.
CREATE FUNCTION fitment.fog_lamps(equipment text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN count(DISTINCT present)=1 THEN bool_or(present) END
  FROM (
    SELECT CASE
      WHEN catalog.strict_key(item) IN ('с птф','с противотуманными фарами') THEN true
      WHEN catalog.strict_key(item) IN ('без птф','без противотуманных фар') THEN false
    END AS present FROM unnest(string_to_array(equipment,';')) item
  ) flags
$$;

CREATE FUNCTION fitment.omits_trim(equipment text,edition text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT vehicles.trim_key(edition)<>'' AND edition !~ '[,;/]'
    AND coalesce(bool_or(catalog.strict_key(item)='без '||catalog.strict_key(edition))
      AND NOT bool_or(catalog.strict_key(item)='с '||catalog.strict_key(edition)),false)
  FROM unnest(string_to_array(equipment,';')) item
$$;

-- The editor and the validation gate use the very same opposing claim IDs.
CREATE OR REPLACE VIEW fitment.checked_claims AS
SELECT f.diagram_id,f.diagram_revision,f.id,f.part_id,f.source_id,f.source_revision,f.run_id,f.proposal_key,
  f.vehicle_id,f.make,f.model,f.generation,f.modification,f.year_from,f.year_to,f.market,f.details,
  f.verdict,f.decision,f.note,f.updated_by,f.updated_at,f.revision,f.url,f.source_name,f.current_revision,f.stale,
  cardinality(issues.ids)>0 AS conflict,f.certainty,f.source_year_from,f.source_year_to,
  issues.ids AS conflict_ids
FROM fitment.current_claims f
CROSS JOIN LATERAL (
  SELECT coalesce(array_agg(x.id ORDER BY x.id),'{}'::uuid[]) AS ids
  FROM fitment.current_claims x
  CROSS JOIN LATERAL (SELECT
    fitment.dimensions(f.generation,f.market,f.details->>'body',f.details->>'trim',f.details->>'engine') AS fd,
    fitment.dimensions(x.generation,x.market,x.details->>'body',x.details->>'trim',x.details->>'engine') AS xd
  ) dims WHERE f.decision<>'rejected' AND NOT f.stale AND (f.verdict<>'uncertain' OR f.certainty='check')
    AND x.part_id=f.part_id AND x.decision<>'rejected' AND NOT x.stale
    AND (x.verdict<>'uncertain' OR x.certainty='check') AND (x.verdict='excluded')<>(f.verdict='excluded')
    AND catalog.strict_key(x.make)=catalog.strict_key(f.make) AND catalog.strict_key(x.model)=catalog.strict_key(f.model)
    AND (x.generation='' OR f.generation='' OR catalog.strict_key(x.generation)=catalog.strict_key(f.generation))
    AND (x.market='' OR f.market='' OR vehicles.market_key(x.market)=vehicles.market_key(f.market))
    AND (vehicles.trim_key(x.details->>'trim')='' OR vehicles.trim_key(f.details->>'trim')=''
      OR x.details->>'trim' ~ '[,;/]' OR f.details->>'trim' ~ '[,;/]'
      OR vehicles.trim_key(x.details->>'trim')=vehicles.trim_key(f.details->>'trim'))
    AND NOT (f.details->>'trim'='' AND fitment.omits_trim(f.details->>'equipment',x.details->>'trim'))
    AND NOT (x.details->>'trim'='' AND fitment.omits_trim(x.details->>'equipment',f.details->>'trim'))
    AND (fitment.fog_lamps(f.details->>'equipment') <> fitment.fog_lamps(x.details->>'equipment')) IS NOT TRUE
    AND NOT (f.details->>'trim' !~ '[,;/]' AND x.details->>'trim' !~ '[,;/]'
      AND f.year_from IS NOT NULL AND x.year_from IS NOT NULL
      AND f.year_to IS NOT NULL AND x.year_to IS NOT NULL AND fd<>xd
      AND ((f.vehicle_id IS NOT NULL AND x.verdict='excluded' AND xd @> fd)
        OR (x.vehicle_id IS NOT NULL AND f.verdict='excluded' AND fd @> xd)))
    AND int4range(x.year_from,x.year_to,'[]') && int4range(f.year_from,f.year_to,'[]')
) issues;

-- A projected match has no independent claim and cannot itself propagate.
-- Keep the source claim ID so the editor can show the original restrictions.
CREATE OR REPLACE FUNCTION fitment.lookup(article uuid)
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
    SELECT d.id,t.*,k.dims,d.details->>'equipment' AS equipment FROM direct d JOIN targets t ON t.model_id=d.model_id AND t.model_year=d.year_from
    CROSS JOIN LATERAL (SELECT fitment.dimensions(t.generation,t.market,t.body,t.trim_name,t.engine) AS dims) k
    WHERE k.dims @> d.dims AND k.dims<>d.dims
      AND NOT (d.details->>'trim'='' AND fitment.omits_trim(d.details->>'equipment',t.trim_name))
  ), todo AS (
    SELECT n.* FROM narrower n
    WHERE NOT EXISTS (SELECT FROM direct d WHERE d.model_id=n.model_id AND d.year_from=n.model_year AND d.dims=n.dims)
      AND NOT EXISTS (SELECT FROM evidence x JOIN vehicles.models m ON m.id=n.model_id
        WHERE x.verdict='excluded' AND catalog.strict_key(x.make)=catalog.strict_key(m.make)
        AND catalog.strict_key(x.model)=catalog.strict_key(m.model)
        AND n.model_year <@ int4range(x.year_from,x.year_to,'[]') AND n.dims @> x.dims
        AND NOT (x.details->>'trim'='' AND fitment.omits_trim(x.details->>'equipment',n.trim_name))
        AND (fitment.fog_lamps(n.equipment) <> fitment.fog_lamps(x.details->>'equipment')) IS NOT TRUE)
  )
  SELECT d.id,d.vehicle_id,d.year_from,d.generation,d.market,d.details->>'body',d.details->>'trim',d.details->>'engine',
    CASE WHEN b.has_children OR bool_or(d.certainty='check') OVER (PARTITION BY d.model_id,d.year_from,d.dims)
      THEN 'check' ELSE 'exact' END,false,b.has_children
  FROM direct d CROSS JOIN LATERAL (SELECT EXISTS(SELECT FROM narrower n WHERE n.id=d.id) AS has_children) b
  WHERE NOT EXISTS(SELECT FROM narrower n WHERE n.id=d.id AND n.vehicle_id=d.vehicle_id)
  UNION ALL
  SELECT t.id,t.vehicle_id,t.model_year,t.generation,t.market,t.body,t.trim_name,t.engine,'check',true,false FROM todo t
$$;
