-- A source without a model year can inform a later edit but cannot be linked.
-- Standalone uncertain AI results need no decision. Keep mixed evidence together
-- so an exclusion, an existing link or a manual review is never hidden.
CREATE VIEW fitment.review_claims AS
SELECT c.*,
  CASE
    WHEN decision='pending' AND model_year IS NULL THEN 'missing_year'
    WHEN decision='pending' AND NOT conflict AND bool_and(
      decision='rejected' OR (decision='pending' AND verdict='uncertain' AND run_id IS NOT NULL AND revision=1)
    ) OVER (PARTITION BY part_id,model_year,make_key,model_key) THEN 'unconfirmed'
  END AS reference_reason
FROM fitment.checked_claims c;

CREATE OR REPLACE VIEW enrichment.fitment_progress AS
SELECT r.part_id,
  CASE WHEN r.state IN ('running','failed','stale') THEN r.state
    WHEN f.stale THEN 'stale' WHEN f.review THEN 'review'
    WHEN r.state='empty' AND f.total>0 THEN 'done' ELSE r.state END AS state,
  r.has_draft OR f.pending AS has_draft,r.needs_review OR f.review AS needs_review,r.texts_ready,
  r.stale OR f.stale AS stale,r.ru_ready,r.uk_ready,r.run_count,greatest(r.last_at,f.last_at) AS last_at,
  r.source_count,r.text_states,r.spec_review,r.spec_count,r.spec_draft,r.spec_stale,
  r.media_count,r.media_review,r.media_stale,r.tax_review,
  f.total AS fitment_count,f.review AS fitment_review,f.stale AS fitment_stale
FROM enrichment.classification_progress r LEFT JOIN LATERAL (
  SELECT count(*)::int total,coalesce(bool_or(stale),false) stale,coalesce(bool_or(decision='pending'),false) pending,
    coalesce(bool_or(decision='pending' OR conflict),false) review,max(updated_at) last_at
  FROM fitment.review_claims WHERE part_id=r.part_id AND decision<>'rejected' AND reference_reason IS NULL
) f ON true;
