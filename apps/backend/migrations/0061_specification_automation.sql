-- The local specification worker consumes saved observations, including the
-- backlog and changes to the approved vocabulary. The queue holds a generation
-- so a newer request cannot be lost while an older request is being processed.
CREATE TABLE specs.jobs (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts(id),
  generation bigint NOT NULL DEFAULT 1 CHECK(generation>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  applied integer CHECK(applied>=0),
  last_run_id uuid REFERENCES enrichment.runs(id),
  needs_review boolean,
  CHECK ((last_run_id IS NULL) OR needs_review IS NOT NULL)
);
CREATE INDEX specifications_due ON specs.jobs(retry_at,created_at,part_id) WHERE finished_at IS NULL;

CREATE FUNCTION specs.queue_part(target uuid) RETURNS void LANGUAGE sql SET search_path=pg_catalog AS $$
  INSERT INTO specs.jobs(part_id)
    SELECT target WHERE EXISTS(SELECT FROM enrichment.runs r
      WHERE r.part_id=target AND r.block='specifications' AND r.status='completed')
  ON CONFLICT(part_id) DO UPDATE SET generation=specs.jobs.generation+1,
    attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL;
$$;
CREATE FUNCTION specs.queue_parameter_parts(target_type uuid DEFAULT NULL) RETURNS void LANGUAGE sql SET search_path=pg_catalog AS $$
  INSERT INTO specs.jobs(part_id)
    SELECT latest.part_id FROM (
      SELECT DISTINCT ON (r.part_id) r.part_id,r.status,r.dismissed_at,r.seen_at
      FROM enrichment.runs r WHERE r.block='specifications'
        AND (target_type IS NULL OR EXISTS(SELECT FROM taxonomy.part_type_assignments a
          WHERE a.part_id=r.part_id AND a.type_id=target_type))
      ORDER BY r.part_id,r.started_at DESC,r.id DESC
    ) latest WHERE latest.status='completed' AND latest.dismissed_at IS NULL AND latest.seen_at IS NULL
    ORDER BY latest.part_id
  ON CONFLICT(part_id) DO UPDATE SET generation=specs.jobs.generation+1,
    attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL;
$$;

CREATE FUNCTION specs.queue_run() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM specs.queue_part(NEW.part_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER specifications_completion AFTER INSERT OR UPDATE OF status ON enrichment.runs
  FOR EACH ROW WHEN (NEW.block='specifications' AND NEW.status='completed')
  EXECUTE FUNCTION specs.queue_run();

CREATE FUNCTION specs.queue_dictionary_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM specs.queue_parameter_parts();
  RETURN NULL;
END $$;
CREATE TRIGGER specifications_new_definition AFTER INSERT ON specs.parameters
  FOR EACH STATEMENT EXECUTE FUNCTION specs.queue_dictionary_change();
CREATE TRIGGER specifications_definition_change AFTER UPDATE ON specs.parameters
  FOR EACH ROW WHEN (
    OLD.name IS DISTINCT FROM NEW.name OR OLD.kind IS DISTINCT FROM NEW.kind OR
    OLD.unit IS DISTINCT FROM NEW.unit OR OLD.options IS DISTINCT FROM NEW.options OR
    OLD.merged_into IS DISTINCT FROM NEW.merged_into OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
  ) EXECUTE FUNCTION specs.queue_dictionary_change();
CREATE TRIGGER specifications_alias_change AFTER INSERT OR UPDATE OR DELETE ON specs.parameter_aliases
  FOR EACH STATEMENT EXECUTE FUNCTION specs.queue_dictionary_change();

CREATE FUNCTION specs.queue_type_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN PERFORM specs.queue_parameter_parts(OLD.type_id);
  ELSE PERFORM specs.queue_parameter_parts(NEW.type_id); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER specifications_type_terms AFTER INSERT ON specs.type_terms
  FOR EACH ROW EXECUTE FUNCTION specs.queue_type_change();
CREATE TRIGGER specifications_type_parameters AFTER INSERT OR DELETE ON specs.type_parameters
  FOR EACH ROW EXECUTE FUNCTION specs.queue_type_change();

CREATE FUNCTION specs.queue_assignment() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM specs.queue_part(NEW.part_id);
  RETURN NULL;
END $$;
CREATE TRIGGER specifications_new_assignment AFTER INSERT ON taxonomy.part_type_assignments
  FOR EACH ROW EXECUTE FUNCTION specs.queue_assignment();
CREATE TRIGGER specifications_assignment_change AFTER UPDATE OF type_id ON taxonomy.part_type_assignments
  FOR EACH ROW WHEN (OLD.type_id IS DISTINCT FROM NEW.type_id) EXECUTE FUNCTION specs.queue_assignment();

-- A manager's own review, rollback or edit must refresh the progress marker.
-- The worker updates its summary in the same transaction as its own changes.
CREATE FUNCTION specs.queue_value_change() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF current_setting('partsmarket.specification_worker',true) IS DISTINCT FROM 'on' THEN
    PERFORM specs.queue_part(NEW.part_id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER specifications_value_change AFTER INSERT OR UPDATE ON specs.part_values
  FOR EACH ROW EXECUTE FUNCTION specs.queue_value_change();
CREATE TRIGGER specifications_source_change AFTER UPDATE ON evidence.part_sources
  FOR EACH ROW WHEN (OLD.revision IS DISTINCT FROM NEW.revision OR OLD.decision IS DISTINCT FROM NEW.decision)
  EXECUTE FUNCTION specs.queue_value_change();
CREATE TRIGGER specifications_run_review AFTER UPDATE OF seen_at,dismissed_at ON enrichment.runs
  FOR EACH ROW WHEN (NEW.block='specifications' AND
    (OLD.seen_at IS DISTINCT FROM NEW.seen_at OR OLD.dismissed_at IS DISTINCT FROM NEW.dismissed_at))
  EXECUTE FUNCTION specs.queue_value_change();

-- Existing research is evaluated by the worker when the admin starts. Nothing
-- in this migration changes a value, confirms a claim or requests paid data.
SELECT specs.queue_parameter_parts();
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT,UPDATE ON specs.jobs TO partsmarket_app;
  END IF;
END $$;

-- Reports depend on the most recent observation and the checked local summary.
-- A missing, pending or failed assessment retains the previous review warning.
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
LEFT JOIN specs.jobs specification_job ON specification_job.part_id=p.id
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
      AND NOT specs.only_deleted_attributes(r.result,a.type_id)
      AND (specification_job.finished_at IS NULL OR specification_job.applied IS NULL
        OR specification_job.last_run_id IS DISTINCT FROM r.id OR coalesce(specification_job.needs_review,true))) AS spec_review,
    bool_or(status='completed' AND dismissed_at IS NULL AND seen_at IS NULL AND
      ((block='specifications' AND NOT specs.only_deleted_attributes(r.result,a.type_id)
      AND (specification_job.finished_at IS NULL OR specification_job.applied IS NULL
        OR specification_job.last_run_id IS DISTINCT FROM r.id OR coalesce(specification_job.needs_review,true))) OR (block='text' AND NOT EXISTS(SELECT FROM content.part_texts t WHERE t.part_id=p.id AND t.language=r.language
        AND t.updated_at>=r.finished_at) AND g.part_id IS NULL) OR
       (block='classification' AND NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id
        AND a.type_id IS NOT NULL AND a.updated_at>=r.finished_at)))) AS proposal
  FROM (SELECT DISTINCT ON (block) id,block,status,started_at,finished_at,dismissed_at,seen_at,dispatched_at,language,result,
    count(*) OVER(PARTITION BY block) quantity
    FROM enrichment.runs WHERE part_id=p.id AND brand_id=p.brand_id
    AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
    ORDER BY block,started_at DESC,id DESC) r
) jobs ON true;
