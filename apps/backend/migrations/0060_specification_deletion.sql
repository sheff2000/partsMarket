-- A deleted definition is retired from ordinary processing. Do not delete
-- its current rows physically: history and source pins reference those rows.
ALTER TABLE specs.parameters
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid REFERENCES staff.users(id),
  ADD CHECK ((deleted_at IS NULL)=(deleted_by IS NULL)),
  ADD CHECK (deleted_at IS NULL OR merged_into IS NULL);

-- Preserve the existing active view's column order, including global_aliases.
CREATE OR REPLACE VIEW specs.active_parameters AS
SELECT p.id,p.name,p.kind,p.unit,p.options,p.common,p.created_by,p.created_at,
  p.identification,p.revision,p.sort_order,p.merged_into,
  ARRAY(SELECT a.label FROM specs.parameter_aliases a WHERE a.parameter_id=p.id ORDER BY a.term_key) AS global_aliases
FROM specs.parameters p WHERE p.merged_into IS NULL AND p.deleted_at IS NULL;

CREATE OR REPLACE VIEW specs.checked_values AS
SELECT v.* FROM specs.all_checked_values v JOIN specs.parameters p ON p.id=v.parameter_id
WHERE p.merged_into IS NULL AND p.deleted_at IS NULL;

-- Keep name reservations for the retired definition, including names of
-- definitions previously merged into it. All evidence and aliases stay intact.
CREATE VIEW specs.deleted_parameter_names AS
WITH retired AS (
  SELECT p.id,p.name,coalesce(p.merged_into,p.id) AS parameter_id
  FROM specs.parameters p LEFT JOIN specs.parameters target ON target.id=p.merged_into
  WHERE p.deleted_at IS NOT NULL OR target.deleted_at IS NOT NULL
)
SELECT replace(lower(btrim(regexp_replace(r.name,'[[:space:]]+',' ','g'))),'ё','е') AS term_key,
  r.name AS label,r.parameter_id
FROM retired r
UNION
SELECT a.term_key,a.label,r.parameter_id FROM specs.parameter_aliases a
JOIN retired r ON r.id=a.parameter_id;

-- Type-specific spellings remain scoped to their original type even when
-- their resolved target has been deleted. They are not global reservations.
CREATE VIEW specs.deleted_type_terms AS
SELECT latest.type_id,latest.term_key,latest.label,target.id AS parameter_id,latest.revision
FROM (
  SELECT DISTINCT ON (type_id,term_key) type_id,term_key,label,parameter_id,revision
  FROM specs.type_terms ORDER BY type_id,term_key,revision DESC
) latest JOIN specs.parameters p ON p.id=latest.parameter_id
JOIN specs.parameters target ON target.id=coalesce(p.merged_into,p.id)
WHERE target.deleted_at IS NOT NULL;

CREATE OR REPLACE VIEW specs.current_terms AS
SELECT latest.type_id,latest.term_key,latest.label,
  CASE WHEN target.deleted_at IS NULL THEN coalesce(p.merged_into,latest.parameter_id) END AS parameter_id,latest.revision
FROM (
  SELECT DISTINCT ON (type_id,term_key) type_id,term_key,label,parameter_id,revision
  FROM specs.type_terms ORDER BY type_id,term_key,revision DESC
) latest LEFT JOIN specs.parameters p ON p.id=latest.parameter_id
LEFT JOIN specs.parameters target ON target.id=coalesce(p.merged_into,p.id);

CREATE OR REPLACE FUNCTION specs.guard_active_parameter() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  target specs.parameters%ROWTYPE;
BEGIN
  IF NEW.parameter_id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='type_parameters' THEN
    SELECT * INTO target FROM specs.parameters WHERE id=NEW.parameter_id FOR UPDATE;
  ELSE
    SELECT * INTO target FROM specs.parameters WHERE id=NEW.parameter_id FOR SHARE;
  END IF;
  IF NOT FOUND OR target.merged_into IS NOT NULL OR target.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Inactive specification parameter' USING ERRCODE='23503', CONSTRAINT='active_parameter';
  END IF;
  IF TG_TABLE_NAME='part_values' THEN
    IF NEW.kind<>target.kind OR (target.kind='choice' AND NEW.state='known' AND NOT NEW.value=ANY(target.options)) THEN
      RAISE EXCEPTION 'Specification parameter format has changed' USING ERRCODE='23514', CONSTRAINT='current_parameter_format';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT UPDATE (deleted_at,deleted_by) ON specs.parameters TO partsmarket_app;
    GRANT SELECT ON specs.deleted_parameter_names,specs.deleted_type_terms TO partsmarket_app;
  END IF;
END $$;

-- A completed search whose entire proposal was retired does not need review.
-- Keep the result itself unchanged, including its original labels and sources.
CREATE FUNCTION specs.only_deleted_attributes(payload jsonb, assigned_type uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(payload->'attributes')='array' THEN
    jsonb_array_length(payload->'attributes')>0 AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(payload->'attributes') item
      CROSS JOIN LATERAL (SELECT replace(lower(btrim(regexp_replace(
        item->>'parameter','[[:space:]]+',' ','g'))),'ё','е') AS key) field
      WHERE jsonb_typeof(item->'parameter') IS DISTINCT FROM 'string'
        OR NOT (
          EXISTS(SELECT FROM specs.deleted_parameter_names d WHERE d.term_key=field.key OR d.term_key IN (
            SELECT canonical FROM (VALUES
              ('сторона установки','сторона'),('цвет детали','цвет'),('материал детали','материал'),
              ('внешний диаметр','наружный диаметр'),('вес нетто','масса нетто'),
              ('oem название','заводское название'),('название по каталогу производителя','заводское название'),
              ('способ установки','тип установки')
            ) builtin(alias,canonical) WHERE builtin.alias=field.key))
          OR EXISTS(SELECT FROM specs.deleted_type_terms t WHERE t.type_id=assigned_type AND t.term_key=field.key)
        )
    )
    ELSE false END
$$;

CREATE OR REPLACE VIEW enrichment.research_progress AS
SELECT p.id AS part_id,
  CASE WHEN jobs.active THEN 'running'
    WHEN jobs.failed THEN 'failed'
    WHEN txt.stale THEN 'stale'
    WHEN jobs.proposal THEN 'review'
    WHEN txt.ready THEN 'ready'
    WHEN txt.drafts>0 THEN 'draft'
    WHEN txt.ru OR txt.uk OR jobs.total>0 OR a.part_id IS NOT NULL OR ev.total>0 THEN 'done'
    ELSE 'empty' END AS state,
  txt.drafts>0 AS has_draft, coalesce(jobs.proposal,false) AS needs_review,
  coalesce(txt.ready,false) AS texts_ready,coalesce(txt.stale,false) AS stale,
  coalesce(txt.ru,false) AS ru_ready, coalesce(txt.uk,false) AS uk_ready,
  coalesce(jobs.total,0) AS run_count,
  greatest(jobs.last_at,txt.last_at,ev.last_at,coalesce(a.updated_at,a.created_at)) AS last_at,ev.total AS source_count,
  coalesce(txt.states,'{}'::jsonb) AS text_states,
  coalesce(jobs.spec_review,false) AS spec_review
FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
LEFT JOIN LATERAL (SELECT part_id,updated_at FROM content.active_generated_copies WHERE part_id=p.id) g ON true
LEFT JOIN LATERAL (SELECT count(*)::int AS total,max(greatest(s.recorded_at,s.reviewed_at)) AS last_at
    FROM evidence.part_sources s WHERE s.part_id=p.id) ev ON true
LEFT JOIN LATERAL (
  SELECT max(greatest(d.updated_at,d.reviewed_at)) last_at,count(*) FILTER (WHERE reviewed_at IS NULL) AS drafts,
    bool_or(d.stale) stale,
    jsonb_object_agg(d.language,CASE WHEN d.stale THEN 'stale' WHEN reviewed_at IS NULL THEN 'draft' ELSE 'ready' END) AS states,
    count(*) FILTER(WHERE reviewed_at IS NOT NULL AND NOT d.stale)=2 AS ready,
    bool_or(language='ru' AND reviewed_at IS NOT NULL AND NOT d.stale) ru,
    bool_or(language='uk' AND reviewed_at IS NOT NULL AND NOT d.stale) uk
  FROM (SELECT t.language,t.updated_at,t.reviewed_at,(
    (t.language='uk' AND t.translated_from IS NOT NULL AND t.translated_from IS DISTINCT FROM
      (SELECT revision FROM content.part_texts WHERE part_id=t.part_id AND language='ru'))
    OR EXISTS(SELECT FROM content.text_sources l JOIN evidence.part_sources s ON s.id=l.source_id
      WHERE l.part_id=t.part_id AND l.language=t.language AND (s.revision<>l.source_revision OR
      s.decision='rejected' OR (t.reviewed_at IS NOT NULL AND s.decision<>'accepted') OR s.brand_id<>p.brand_id
      OR catalog.strict_key(s.number)<>n.strict_key OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name)))
    OR (t.reviewed_at IS NOT NULL AND NOT content.copy_safe(t.name,t.aliases,t.short_description,t.description))) AS stale
    FROM content.part_texts t WHERE t.part_id=p.id AND t.language IN ('ru','uk') AND g.part_id IS NULL
    UNION ALL SELECT l.language,g.updated_at,g.updated_at,false FROM (VALUES('ru'),('uk')) l(language)
    WHERE g.part_id IS NOT NULL) d
) txt ON true
LEFT JOIN LATERAL (
  SELECT sum(quantity)::int AS total,max(started_at) last_at,
    bool_or(status='running' AND (dispatched_at IS NULL OR dispatched_at>now()-interval '5 minutes')) active,
    bool_or(status='failed' OR (status='running' AND dispatched_at<=now()-interval '5 minutes')) failed,
    bool_or(block='specifications' AND status='completed' AND dismissed_at IS NULL AND seen_at IS NULL
      AND NOT specs.only_deleted_attributes(r.result,a.type_id)) AS spec_review,
    bool_or(status='completed' AND dismissed_at IS NULL AND seen_at IS NULL AND
      ((block='specifications' AND NOT specs.only_deleted_attributes(r.result,a.type_id)) OR (block='text' AND NOT EXISTS(SELECT FROM content.part_texts t WHERE t.part_id=p.id AND t.language=r.language
        AND t.updated_at>=r.finished_at) AND g.part_id IS NULL) OR
       (block='classification' AND NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id
        AND a.type_id IS NOT NULL AND a.updated_at>=r.finished_at)))) AS proposal
  FROM (SELECT DISTINCT ON (block) block,status,started_at,finished_at,dismissed_at,seen_at,dispatched_at,language,result,
    count(*) OVER(PARTITION BY block) quantity
    FROM enrichment.runs WHERE part_id=p.id AND brand_id=p.brand_id
    AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
    ORDER BY block,started_at DESC,id DESC) r
) jobs ON true;
