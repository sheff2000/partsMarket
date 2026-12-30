-- Reassess only current untouched proposals under the directional evidence
-- rule. Previously confirmed claims and their decision history stay intact.
CREATE OR REPLACE FUNCTION relations.requeue_latest_pending() RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE affected integer;
BEGIN
  INSERT INTO relations.jobs(run_id)
  SELECT r.run_id FROM relations.latest_pending_runs r
  LEFT JOIN relations.jobs j ON j.run_id=r.run_id
  WHERE j.run_id IS NULL OR (j.finished_at IS NOT NULL AND j.evaluated_rule IS DISTINCT FROM 'relations-v3')
  ORDER BY r.run_id
  ON CONFLICT(run_id) DO UPDATE SET attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL
    WHERE relations.jobs.finished_at IS NOT NULL AND relations.jobs.evaluated_rule IS DISTINCT FROM 'relations-v3';
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN affected;
END $$;

SELECT relations.requeue_latest_pending();
