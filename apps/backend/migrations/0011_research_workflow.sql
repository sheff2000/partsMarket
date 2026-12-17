ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check;
ALTER TABLE enrichment.runs ADD CHECK (block IN ('classification','text','translation'));
ALTER TABLE enrichment.runs ADD COLUMN dispatched_at timestamptz,
  ADD COLUMN input_revision bigint, ADD COLUMN target_revision bigint,
  ADD COLUMN batch_id uuid;
-- Only new reservations (v2) are eligible for dispatch. Never replay old requests.
CREATE INDEX research_queue ON enrichment.runs(started_at,id)
  WHERE status='running' AND dispatched_at IS NULL AND prompt_version=2;
ALTER TABLE evidence.part_sources ADD COLUMN run_id uuid REFERENCES enrichment.runs(id);
ALTER TABLE content.part_texts ADD COLUMN translated_from bigint;
CREATE INDEX evidence_run_idx ON evidence.part_sources(run_id) WHERE run_id IS NOT NULL;

ALTER TABLE taxonomy.part_type_assignments ADD COLUMN updated_at timestamptz;

CREATE VIEW enrichment.progress AS
SELECT p.id AS part_id,
  CASE WHEN jobs.active THEN 'running'
    WHEN jobs.failed THEN 'failed'
    WHEN txt.stale THEN 'stale'
    WHEN jobs.proposal THEN 'review'
    WHEN txt.ready THEN 'ready'
    WHEN txt.drafts>0 THEN 'draft'
    WHEN jobs.total>0 OR a.part_id IS NOT NULL OR ev.total>0 THEN 'done'
    ELSE 'empty' END AS state,
  txt.drafts>0 AND NOT txt.ready AS has_draft, coalesce(jobs.proposal,false) AS needs_review,
  coalesce(txt.ready,false) AS texts_ready,coalesce(txt.stale,false) AS stale,
  coalesce(txt.ru,false) AS ru_ready, coalesce(txt.uk,false) AS uk_ready,
  coalesce(jobs.total,0) AS run_count,
  greatest(jobs.last_at,txt.last_at,ev.last_at,coalesce(a.updated_at,a.created_at)) AS last_at,ev.total AS source_count
FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
LEFT JOIN LATERAL (SELECT count(*)::int AS total,max(greatest(s.recorded_at,s.reviewed_at)) AS last_at
    FROM evidence.part_sources s WHERE s.part_id=p.id) ev ON true
LEFT JOIN LATERAL (
  SELECT max(greatest(d.updated_at,d.reviewed_at)) last_at,count(*)::int drafts, bool_or(d.stale) stale,
    count(*) FILTER(WHERE reviewed_at IS NOT NULL AND NOT d.stale)=2 AS ready,
    bool_or(language='ru' AND reviewed_at IS NOT NULL AND NOT d.stale) ru,
    bool_or(language='uk' AND reviewed_at IS NOT NULL AND NOT d.stale) uk
  FROM (SELECT t.language,t.updated_at,t.reviewed_at,(
    (t.language='uk' AND t.translated_from IS NOT NULL AND t.translated_from IS DISTINCT FROM
      (SELECT revision FROM content.part_texts WHERE part_id=t.part_id AND language='ru'))
    OR EXISTS(SELECT FROM content.text_sources l JOIN evidence.part_sources s ON s.id=l.source_id
      WHERE l.part_id=t.part_id AND l.language=t.language AND (s.revision<>l.source_revision OR
      s.decision='rejected' OR s.brand_id<>p.brand_id OR catalog.strict_key(s.number)<>n.strict_key
      OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name)))) stale
    FROM content.part_texts t WHERE t.part_id=p.id AND t.language IN ('ru','uk')) d
) txt ON true
LEFT JOIN LATERAL (
  SELECT sum(quantity)::int AS total,max(started_at) last_at,
    bool_or(status='running' AND (dispatched_at IS NULL OR dispatched_at>now()-interval '5 minutes')) active,
    bool_or(status='failed' OR (status='running' AND dispatched_at<=now()-interval '5 minutes')) failed,
    bool_or(status='completed' AND dismissed_at IS NULL AND
      ((block='text' AND NOT EXISTS(SELECT FROM content.part_texts t WHERE t.part_id=p.id AND t.language=r.language
        AND t.updated_at>=r.finished_at)) OR
       (block='classification' AND NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id
        AND a.type_id IS NOT NULL AND a.updated_at>=r.finished_at)))) AS proposal
  FROM (SELECT DISTINCT ON (block) block,status,started_at,finished_at,dismissed_at,dispatched_at,language,
    count(*) OVER(PARTITION BY block) quantity
    FROM enrichment.runs WHERE part_id=p.id AND brand_id=p.brand_id
    AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
    ORDER BY block,started_at DESC,id DESC) r
) jobs ON true;
