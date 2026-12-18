-- Only research proposals. Confirmed catalog values have a separate lifecycle.
ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check;
ALTER TABLE enrichment.runs ADD CHECK (block IN ('classification','text','translation','specifications'));
ALTER TABLE enrichment.runs ADD COLUMN seen_by uuid REFERENCES staff.users(id), ADD COLUMN seen_at timestamptz,
  ADD CHECK ((seen_by IS NULL)=(seen_at IS NULL) AND
    (seen_at IS NULL OR (block='specifications' AND status='completed' AND dismissed_at IS NULL)));
DROP INDEX enrichment.research_queue;
CREATE INDEX research_queue ON enrichment.runs(started_at,id)
  WHERE status='running' AND dispatched_at IS NULL AND prompt_version IN (2,3);

CREATE OR REPLACE VIEW enrichment.progress AS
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
      s.decision='rejected' OR (t.reviewed_at IS NOT NULL AND s.decision<>'accepted') OR s.brand_id<>p.brand_id OR catalog.strict_key(s.number)<>n.strict_key
      OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name)))) stale
    FROM content.part_texts t WHERE t.part_id=p.id AND t.language IN ('ru','uk')) d
) txt ON true
LEFT JOIN LATERAL (
  SELECT sum(quantity)::int AS total,max(started_at) last_at,
    bool_or(status='running' AND (dispatched_at IS NULL OR dispatched_at>now()-interval '5 minutes')) active,
    bool_or(status='failed' OR (status='running' AND dispatched_at<=now()-interval '5 minutes')) failed,
    bool_or(block='specifications' AND status='completed' AND dismissed_at IS NULL AND seen_at IS NULL) AS spec_review,
    bool_or(status='completed' AND dismissed_at IS NULL AND seen_at IS NULL AND
      (block='specifications' OR (block='text' AND NOT EXISTS(SELECT FROM content.part_texts t WHERE t.part_id=p.id AND t.language=r.language
        AND t.updated_at>=r.finished_at)) OR
       (block='classification' AND NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id
        AND a.type_id IS NOT NULL AND a.updated_at>=r.finished_at)))) AS proposal
  FROM (SELECT DISTINCT ON (block) block,status,started_at,finished_at,dismissed_at,seen_at,dispatched_at,language,
    count(*) OVER(PARTITION BY block) quantity
    FROM enrichment.runs WHERE part_id=p.id AND brand_id=p.brand_id
    AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
    ORDER BY block,started_at DESC,id DESC) r
) jobs ON true;
