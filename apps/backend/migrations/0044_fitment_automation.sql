-- Queue only new completed observations. An existing catalog requires a scoped batch.
CREATE TABLE fitment.jobs (
  run_id uuid PRIMARY KEY REFERENCES enrichment.runs,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  applied integer CHECK(applied>=0)
);
CREATE INDEX fitment_due ON fitment.jobs(retry_at,created_at) WHERE finished_at IS NULL;
CREATE FUNCTION fitment.queue_run() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO fitment.jobs(run_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fitment_completion AFTER INSERT OR UPDATE OF status ON enrichment.runs
  FOR EACH ROW WHEN (NEW.block='fitment' AND NEW.status='completed')
  EXECUTE FUNCTION fitment.queue_run();

CREATE TABLE fitment.actions (
  id uuid PRIMARY KEY,
  method text NOT NULL CHECK(method IN ('api','codex_mcp','batch','rollback')),
  actor_id uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  rule text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  rollback_of uuid REFERENCES fitment.actions,
  CHECK((method='rollback')=(rollback_of IS NOT NULL))
);
CREATE TABLE fitment.changes (
  action_id uuid NOT NULL REFERENCES fitment.actions,
  claim_id uuid NOT NULL REFERENCES fitment.claims,
  part_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES vehicles.cars,
  run_id uuid NOT NULL REFERENCES enrichment.runs,
  source_id uuid NOT NULL,
  source_revision bigint NOT NULL,
  revision_after bigint NOT NULL CHECK(revision_after>1),
  snapshot jsonb NOT NULL,
  public_text jsonb,
  PRIMARY KEY(action_id,claim_id),
  UNIQUE(claim_id,revision_after),
  FOREIGN KEY(part_id,source_id) REFERENCES evidence.part_sources(part_id,id)
);
CREATE INDEX fitment_part_actions ON fitment.changes(part_id,action_id);
CREATE INDEX fitment_run_actions ON fitment.changes(run_id,action_id);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT,UPDATE ON fitment.jobs TO partsmarket_app;
    GRANT SELECT,INSERT ON fitment.actions,fitment.changes TO partsmarket_app;
  END IF;
END $$;
