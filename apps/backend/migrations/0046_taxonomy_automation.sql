-- Process only future completed classification observations. Older proposals
-- remain available for explicit preview and batch application.
CREATE TABLE taxonomy.jobs (
  run_id uuid PRIMARY KEY REFERENCES enrichment.runs,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  applied integer CHECK (applied BETWEEN 0 AND 1)
);
CREATE INDEX taxonomy_due ON taxonomy.jobs(retry_at,created_at) WHERE finished_at IS NULL;

CREATE FUNCTION taxonomy.queue_run() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO taxonomy.jobs(run_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER taxonomy_completion AFTER INSERT OR UPDATE OF status ON enrichment.runs
  FOR EACH ROW WHEN (NEW.block='classification' AND NEW.status='completed' AND NEW.origin IN ('api','codex_mcp'))
  EXECUTE FUNCTION taxonomy.queue_run();

CREATE TABLE taxonomy.actions (
  id uuid PRIMARY KEY,
  method text NOT NULL CHECK (method IN ('api','codex_mcp','batch','rollback')),
  actor_id uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  rule text NOT NULL,
  request jsonb NOT NULL CHECK (jsonb_typeof(request)='object'),
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  rollback_of uuid REFERENCES taxonomy.actions,
  CHECK ((method='rollback')=(rollback_of IS NOT NULL))
);

CREATE TABLE taxonomy.changes (
  action_id uuid NOT NULL REFERENCES taxonomy.actions,
  part_id uuid NOT NULL REFERENCES catalog.parts,
  run_id uuid NOT NULL REFERENCES enrichment.runs,
  revision_after bigint NOT NULL CHECK (revision_after>0),
  before_state jsonb NOT NULL CHECK (jsonb_typeof(before_state)='object'),
  after_state jsonb NOT NULL CHECK (jsonb_typeof(after_state)='object'),
  assessment jsonb NOT NULL CHECK (jsonb_typeof(assessment)='object'),
  PRIMARY KEY(action_id,part_id),
  UNIQUE(part_id,revision_after)
);
CREATE INDEX taxonomy_part_actions ON taxonomy.changes(part_id,action_id);
CREATE INDEX taxonomy_run_actions ON taxonomy.changes(run_id,action_id);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT,UPDATE ON taxonomy.jobs TO partsmarket_app;
    GRANT SELECT,INSERT ON taxonomy.actions,taxonomy.changes TO partsmarket_app;
  END IF;
END $$;

-- Explicitly accepted spellings keep separate proposed names from creating
-- another type. Each article still needs evidence for the canonical type.
CREATE TABLE taxonomy.type_aliases (
  name text NOT NULL CHECK(length(catalog.strict_key(name))>0 AND length(name)<=200),
  alias_key text GENERATED ALWAYS AS (catalog.strict_key(name)) STORED PRIMARY KEY,
  type_id uuid NOT NULL REFERENCES taxonomy.part_types,
  created_by uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT ON taxonomy.type_aliases TO partsmarket_app;
  END IF;
END $$;
