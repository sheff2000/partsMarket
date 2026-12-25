CREATE TABLE taxonomy.rubric_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text[] NOT NULL CHECK(cardinality(scope)<=12),
  context jsonb NOT NULL CHECK(jsonb_typeof(context)='object'),
  state text NOT NULL DEFAULT 'draft' CHECK(state IN ('draft','running','completed','failed')),
  method text CHECK(method IN ('api','mcp')),
  model text,
  note text,
  error text,
  changes jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(changes)='array'),
  accepted_ids integer[] NOT NULL DEFAULT '{}',
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  created_by uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  finished_at timestamptz,
  CHECK ((state='draft')=(method IS NULL)),
  CHECK ((method IS NULL)=(started_at IS NULL)),
  CHECK ((model IS NOT NULL)=(method IS NOT DISTINCT FROM 'api')),
  CHECK ((state IN ('completed','failed'))=(finished_at IS NOT NULL))
);
CREATE INDEX rubric_updates_history ON taxonomy.rubric_updates(created_at DESC,id);
CREATE INDEX rubric_updates_api_daily ON taxonomy.rubric_updates(started_at) WHERE method='api';

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT,UPDATE ON taxonomy.rubric_updates,taxonomy.rubric_draft_nodes TO partsmarket_app;
  END IF;
END $$;
