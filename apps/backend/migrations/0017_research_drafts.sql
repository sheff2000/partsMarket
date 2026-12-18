DROP INDEX enrichment.research_queue;
CREATE INDEX research_queue ON enrichment.runs(started_at,id)
  WHERE status='running' AND dispatched_at IS NULL AND prompt_version IN (2,3,4);
ALTER TABLE specs.part_values ADD COLUMN run_id uuid REFERENCES enrichment.runs(id);

-- A classification draft never participates in category filters before review.
CREATE VIEW taxonomy.pending AS
SELECT p.id AS part_id,r.id AS run_id,r.started_by AS updated_by,r.finished_at AS updated_at
FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
JOIN LATERAL (
  SELECT id,started_by,finished_at,dismissed_at FROM enrichment.runs
  WHERE part_id=p.id AND block='classification' AND status='completed'
    AND brand_id=b.id AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
  ORDER BY started_at DESC,id DESC LIMIT 1
) r ON true
WHERE r.dismissed_at IS NULL AND (a.updated_at IS NULL OR a.updated_at<r.finished_at);

ALTER VIEW enrichment.progress RENAME TO media_progress;
CREATE VIEW enrichment.progress AS
SELECT r.part_id,
  CASE WHEN t.run_id IS NOT NULL AND r.state NOT IN ('running','failed','stale') THEN 'review' ELSE r.state END AS state,
  r.has_draft OR t.run_id IS NOT NULL AS has_draft, r.needs_review OR t.run_id IS NOT NULL AS needs_review,
  r.texts_ready,r.stale,r.ru_ready,r.uk_ready,r.run_count,r.last_at,r.source_count,r.text_states,
  r.spec_review,r.spec_count,r.spec_draft,r.spec_stale,r.media_count,r.media_review,r.media_stale,
  t.run_id IS NOT NULL AS tax_review
FROM enrichment.media_progress r LEFT JOIN taxonomy.pending t ON t.part_id=r.part_id;
