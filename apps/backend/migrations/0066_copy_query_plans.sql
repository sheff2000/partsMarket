-- Reuse prepared plans while checking many generated descriptions in one read.
-- SQL predicates and their snapshot semantics match migration 0065.
-- PL/pgSQL prepares the statements once per session and invalidates their plans
-- automatically when dependent schema objects change.

CREATE OR REPLACE FUNCTION content.template_generated_is_current(g content.generated_copies) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
  RETURN (
    SELECT EXISTS (SELECT FROM catalog.parts p
    JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    JOIN taxonomy.part_types t ON t.id=a.type_id
    JOIN content.type_templates h ON h.type_id=t.id AND h.approved_type_name=t.name
    JOIN content.type_template_versions v ON v.type_id=t.id AND v.revision=g.template_revision
    JOIN enrichment.runs r ON r.id=g.classification_run_id
    JOIN evidence.part_sources s ON s.id=g.source_id AND s.part_id=p.id
    LEFT JOIN content.part_texts ru ON ru.part_id=p.id AND ru.language='ru'
    LEFT JOIN content.part_texts uk ON uk.part_id=p.id AND uk.language='uk'
    WHERE p.id=g.part_id AND g.active AND g.part_revision=p.revision AND g.brand_id=b.id AND g.brand_revision=b.revision
      AND catalog.strict_key(g.brand)=catalog.strict_key(b.name) AND catalog.strict_key(g.number)=n.strict_key
      AND h.approved IS NOT NULL AND g.template_revision BETWEEN h.active_since_revision AND h.approved_revision
      AND v.method IN ('baseline','approve')
      AND g.assignment_revision=a.revision AND g.type_id=t.id AND g.type_name=t.name AND g.type_revision=t.revision
      AND r.part_id=p.id AND r.block='classification' AND r.status='completed' AND r.dismissed_at IS NULL
      AND r.brand_id=b.id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
      AND s.revision=g.source_revision AND s.decision<>'rejected' AND s.brand_id=b.id
      AND catalog.strict_key(s.brand_name)=catalog.strict_key(b.name) AND catalog.strict_key(s.number)=n.strict_key
      AND g.manual_ru_revision IS NOT DISTINCT FROM ru.revision
      AND g.manual_uk_revision IS NOT DISTINCT FROM uk.revision
      AND NOT EXISTS(SELECT FROM taxonomy.pending pending JOIN enrichment.runs proposed ON proposed.id=pending.run_id
        WHERE pending.part_id=g.part_id AND catalog.strict_key(coalesce(proposed.result->>'part_type',''))<>catalog.strict_key(t.name)
          AND NOT EXISTS(SELECT FROM taxonomy.type_aliases x WHERE x.type_id=t.id
            AND x.alias_key=catalog.strict_key(coalesce(proposed.result->>'part_type',''))))
      AND content.copy_safe(g.ru->>'name','{}',g.ru->>'short_description',g.ru->>'description')
      AND content.copy_safe(g.uk->>'name','{}',g.uk->>'short_description',g.uk->>'description'))
  );
END;
$$;

CREATE OR REPLACE FUNCTION content.research_fact_conflict(article uuid, copy text) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
  RETURN (
    WITH claims AS MATERIALIZED (
      SELECT catalog.strict_key(a->>'parameter') AS parameter,btrim(a->>'value') AS value,btrim(a->>'unit') AS unit
      FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id
      JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'attributes')='array'
        THEN r.result->'attributes' ELSE '[]' END) a
      WHERE p.id=article AND r.block='specifications' AND r.status='completed' AND r.dismissed_at IS NULL
        AND r.brand_id=b.id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
        AND NOT EXISTS(SELECT FROM enrichment.runs later WHERE later.part_id=p.id AND later.block=r.block
          AND later.status='completed' AND later.dismissed_at IS NULL AND later.brand_id=r.brand_id
          AND catalog.strict_key(later.brand)=catalog.strict_key(r.brand) AND catalog.strict_key(later.number)=catalog.strict_key(r.number)
          AND (later.started_at,later.id)>(r.started_at,r.id))
        AND length(btrim(a->>'value'))>0
    ), mentioned AS (
      SELECT * FROM claims a WHERE content.copy_mentions(copy,a.value||CASE WHEN a.unit<>'' THEN ' '||a.unit ELSE '' END)
        AND (a.unit<>'' OR length(a.value)>=3)
    )
    SELECT EXISTS(SELECT FROM mentioned a JOIN claims q USING(parameter)
      WHERE catalog.strict_key(a.value||' '||a.unit)<>catalog.strict_key(q.value||' '||q.unit))
    OR EXISTS(SELECT FROM mentioned a
      JOIN specs.active_parameters d ON catalog.strict_key(d.name)=a.parameter OR EXISTS(
        SELECT FROM unnest(d.global_aliases) alias WHERE catalog.strict_key(alias)=a.parameter)
      JOIN specs.checked_values v ON v.part_id=article AND v.parameter_id=d.id
      WHERE v.reviewed_at IS NOT NULL AND NOT v.stale AND
        (v.state='absent' OR (v.state='known' AND catalog.strict_key(v.value||' '||d.unit)<>catalog.strict_key(a.value||' '||a.unit))))
    OR EXISTS(SELECT FROM fitment.review_claims f WHERE f.part_id=article AND NOT f.stale AND f.decision<>'rejected'
      AND (f.conflict OR (f.verdict='excluded' AND f.details='{}' AND f.note=''))
      AND content.copy_mentions(copy,coalesce(f.make,f.display_make)||' '||coalesce(f.model,f.display_model)))
  );
END;
$$;

CREATE OR REPLACE FUNCTION content.research_generated_is_current(g content.generated_copies) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
  RETURN (
    SELECT EXISTS(SELECT FROM catalog.parts p
    JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    JOIN content.part_texts ru ON ru.part_id=p.id AND ru.language='ru'
    JOIN content.part_texts uk ON uk.part_id=p.id AND uk.language='uk'
    JOIN enrichment.runs rr ON rr.id=g.research_ru_run_id
    JOIN enrichment.runs ur ON ur.id=g.research_uk_run_id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
    WHERE p.id=g.part_id AND g.active AND g.part_revision=p.revision AND g.brand_id=b.id AND g.brand_revision=b.revision
      AND catalog.strict_key(g.brand)=catalog.strict_key(b.name) AND catalog.strict_key(g.number)=n.strict_key
      AND (g.type_id IS NULL OR g.type_id IS NOT DISTINCT FROM a.type_id)
      AND ru.revision=g.manual_ru_revision AND uk.revision=g.manual_uk_revision AND ru.revision=1 AND uk.revision=1
      AND uk.translated_from=ru.revision AND ru.reviewed_at IS NULL AND uk.reviewed_at IS NULL
      AND NOT EXISTS (SELECT FROM (VALUES(rr,ru),(ur,uk)) pair(run,draft)
        WHERE (pair.run).part_id<>p.id OR (pair.run).brand_id<>b.id
          OR catalog.strict_key((pair.run).brand)<>catalog.strict_key(b.name) OR catalog.strict_key((pair.run).number)<>n.strict_key
          OR (pair.run).status<>'completed' OR (pair.run).dismissed_at IS NOT NULL
          OR (pair.run).language<>(pair.draft).language OR (pair.run).block NOT IN ('text','translation')
          OR (pair.run).result->>'name' IS DISTINCT FROM (pair.draft).name
          OR (pair.run).result->'aliases' IS DISTINCT FROM to_jsonb((pair.draft).aliases)
          OR (pair.run).result->>'short_description' IS DISTINCT FROM (pair.draft).short_description
          OR (pair.run).result->>'description' IS DISTINCT FROM (pair.draft).description
          OR EXISTS (SELECT FROM enrichment.runs later WHERE later.part_id=p.id AND later.brand_id=b.id
            AND catalog.strict_key(later.brand)=catalog.strict_key(b.name) AND catalog.strict_key(later.number)=n.strict_key
            AND later.language=(pair.run).language AND later.block IN ('text','translation')
            AND (later.started_at,later.id)>((pair.run).started_at,(pair.run).id)
            AND (later.status<>'completed' OR later.dismissed_at IS NOT NULL OR later.result IS DISTINCT FROM (pair.run).result)))
      AND NOT EXISTS(SELECT FROM taxonomy.pending pending JOIN enrichment.runs proposed ON proposed.id=pending.run_id
        WHERE pending.part_id=p.id AND t.id IS NOT NULL
          AND catalog.strict_key(coalesce(proposed.result->>'part_type',''))<>catalog.strict_key(t.name)
          AND NOT EXISTS(SELECT FROM taxonomy.type_aliases x WHERE x.type_id=t.id
            AND x.alias_key=catalog.strict_key(coalesce(proposed.result->>'part_type',''))))
      AND NOT EXISTS(SELECT FROM jsonb_array_elements(g.source_refs) pin
        WHERE NOT EXISTS(SELECT FROM evidence.part_sources s WHERE s.part_id=p.id AND s.id::text=pin->>'id'
          AND s.revision::text=pin->>'revision' AND s.decision<>'rejected' AND s.brand_id=b.id
          AND catalog.strict_key(s.brand_name)=catalog.strict_key(b.name) AND catalog.strict_key(s.number)=n.strict_key))
      AND NOT EXISTS(SELECT FROM content.text_sources l WHERE l.part_id=p.id AND l.language IN ('ru','uk')
        AND NOT EXISTS(SELECT FROM jsonb_array_elements(g.source_refs) pin
          WHERE pin->>'id'=l.source_id::text AND pin->>'revision'=l.source_revision::text))
      AND EXISTS(SELECT FROM content.text_sources l WHERE l.part_id=p.id AND l.language='ru')
      AND EXISTS(SELECT FROM content.text_sources l WHERE l.part_id=p.id AND l.language='uk')
      AND NOT EXISTS(SELECT FROM jsonb_array_elements(g.fitment_refs) pin
        WHERE NOT EXISTS(SELECT FROM fitment.review_claims f JOIN enrichment.runs r ON r.id=f.run_id
          WHERE f.part_id=p.id AND f.id::text=pin->>'id' AND f.revision::text=pin->>'revision'
            AND f.source_id::text=pin->>'source_id' AND f.source_revision::text=pin->>'source_revision'
            AND r.id::text=pin->>'run_id' AND r.status='completed' AND r.dismissed_at IS NULL AND r.part_id=p.id
            AND r.brand_id=b.id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
            AND f.decision='pending' AND f.verdict IN ('fits','uncertain') AND f.model_year IS NULL AND NOT f.stale AND NOT f.conflict
            AND NOT EXISTS(SELECT FROM fitment.review_claims other WHERE other.part_id=p.id AND other.id<>f.id
              AND other.make_key=f.make_key AND other.model_key=f.model_key AND other.decision<>'rejected'
              AND (other.stale OR other.conflict OR other.verdict='excluded'))))
      AND NOT EXISTS(SELECT FROM jsonb_array_elements(g.specification_refs) pin
        WHERE NOT EXISTS(SELECT FROM specs.checked_values v JOIN specs.part_values raw USING(part_id,parameter_id)
          JOIN specs.active_parameters d ON d.id=v.parameter_id JOIN enrichment.runs r ON r.id=raw.run_id
          WHERE v.part_id=p.id AND v.parameter_id::text=pin->>'parameter_id' AND v.revision::text=pin->>'value_revision'
            AND d.revision::text=pin->>'parameter_revision' AND r.id::text=pin->>'run_id'
            AND v.reviewed_at IS NOT NULL AND v.state='known' AND NOT v.stale AND r.status='completed' AND r.dismissed_at IS NULL
            AND NOT EXISTS(SELECT FROM specs.value_sources l WHERE l.part_id=p.id AND l.parameter_id=v.parameter_id
              AND NOT EXISTS(SELECT FROM jsonb_array_elements(g.source_refs) ref
                WHERE l.source_id::text=ref->>'id' AND l.source_revision::text=ref->>'revision'))))
      AND NOT content.research_fact_conflict(p.id,concat_ws(E'\n',g.ru->>'name',g.ru->>'short_description',g.ru->>'description'))
      AND content.copy_safe(g.ru->>'name',ARRAY(SELECT jsonb_array_elements_text(coalesce(g.ru->'aliases','[]'))),g.ru->>'short_description',g.ru->>'description')
      AND content.copy_safe(g.uk->>'name',ARRAY(SELECT jsonb_array_elements_text(coalesce(g.uk->'aliases','[]'))),g.uk->>'short_description',g.uk->>'description'))
  );
END;
$$;

CREATE OR REPLACE FUNCTION content.generated_is_current(g content.generated_copies) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
BEGIN
  RETURN (
    SELECT CASE g.mode WHEN 'research' THEN content.research_generated_is_current(g)
      ELSE content.template_generated_is_current(g) END
  );
END;
$$;
