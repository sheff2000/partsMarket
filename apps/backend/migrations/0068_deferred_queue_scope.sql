-- Explicit research of a deferred card is bound to the manager's current
-- deferral revision. Ordinary and historical jobs stay pending until restored.
ALTER TABLE enrichment.runs ADD COLUMN deferred_revision bigint,
  ADD CHECK (deferred_revision IS NULL OR (part_id IS NOT NULL AND origin='api' AND deferred_revision>0));

-- A claimed call can remain live beyond the crash recovery deadline. Read
-- projections must not report a timeout while its session has the run lock.
CREATE FUNCTION enrichment.run_expired(target uuid,sent timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT CASE WHEN sent<=now()-interval '5 minutes' THEN NOT EXISTS (
    SELECT FROM pg_locks l CROSS JOIN (SELECT hashtextextended('research-run:'||target::text,742011) k) key
    WHERE l.locktype='advisory' AND l.objsubid=1 AND l.granted
      AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND l.classid::bigint=((key.k>>32)&4294967295)
      AND l.objid::bigint=(key.k&4294967295)) ELSE false END
$$;

-- Restoring an owner also resumes confirmed standalone references whose
-- exact catalogue target arrived while the owner was deferred.
CREATE FUNCTION relations.queue_restored_owner_matches() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO relations.match_jobs(part_id)
  SELECT DISTINCT n.part_id FROM relations.claims f
    JOIN catalog.brands b ON catalog.strict_key(b.name)=catalog.strict_key(f.brand)
    JOIN catalog.part_numbers n ON n.brand_id=b.id AND n.strict_key=catalog.strict_key(f.number)
  WHERE f.part_id=NEW.part_id AND f.decision='confirmed' AND f.target_id IS NULL AND n.part_id<>NEW.part_id
  ORDER BY n.part_id
  ON CONFLICT(part_id) DO UPDATE SET generation=relations.match_jobs.generation+1,
    attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER queue_restored_owner_matches AFTER UPDATE OF deferred_at ON catalog.part_deferrals
  FOR EACH ROW WHEN (OLD.deferred_at IS NOT NULL AND NEW.deferred_at IS NULL)
  EXECUTE FUNCTION relations.queue_restored_owner_matches();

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
    bool_or(status='running' AND NOT enrichment.run_expired(r.id,r.dispatched_at)) active,
    bool_or(status='failed' OR (status='running' AND enrichment.run_expired(r.id,r.dispatched_at))) failed,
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
