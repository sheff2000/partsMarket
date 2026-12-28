-- New scope is stored as the original JSON claim guidance. Keep every
-- previously recorded condition, original observation and publication intact.
ALTER TABLE relations.actions DROP CONSTRAINT actions_method_check,
  ADD CHECK (method IN ('api','codex_mcp','batch','attach','rollback','review','reject'));

-- Old workers can still finish a job without identifying the assessment
-- rule. The new worker records the applied rule and can queue untouched
-- current observations once again. No confirmed claims are rewritten here.
ALTER TABLE relations.jobs ADD COLUMN evaluated_rule text;
CREATE INDEX relation_pending_run ON relations.claims(run_id) WHERE decision='pending' AND revision=1;
CREATE VIEW relations.latest_pending_runs AS
SELECT r.id AS run_id,r.part_id
FROM enrichment.runs r
WHERE r.block='relations' AND r.status='completed' AND r.origin IN ('api','codex_mcp')
  AND r.dismissed_at IS NULL AND r.seen_at IS NULL
  AND EXISTS(SELECT FROM relations.claims f WHERE f.run_id=r.id AND f.part_id=r.part_id
    AND f.decision='pending' AND f.revision=1 AND f.proposal_key IS NOT NULL)
  AND NOT EXISTS(SELECT FROM enrichment.runs newer WHERE newer.part_id=r.part_id AND newer.block='relations'
    AND (newer.started_at,newer.id)>(r.started_at,r.id));

CREATE FUNCTION relations.requeue_latest_pending() RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE affected integer;
BEGIN
  INSERT INTO relations.jobs(run_id)
  SELECT r.run_id FROM relations.latest_pending_runs r
  LEFT JOIN relations.jobs j ON j.run_id=r.run_id
  WHERE j.run_id IS NULL OR (j.finished_at IS NOT NULL AND j.evaluated_rule IS DISTINCT FROM 'relations-v2')
  ORDER BY r.run_id
  ON CONFLICT(run_id) DO UPDATE SET attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL
    WHERE relations.jobs.finished_at IS NOT NULL AND relations.jobs.evaluated_rule IS DISTINCT FROM 'relations-v2';
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END $$;

-- Schedule only untouched current observations; applying still requires
-- exact identity, sources, role, and an accepted public formulation.
SELECT relations.requeue_latest_pending();

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT ON relations.latest_pending_runs TO partsmarket_app;
  END IF;
END $$;
