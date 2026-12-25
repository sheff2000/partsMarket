-- External navigation is maintained independently of the approved taxonomy.
CREATE TABLE taxonomy.snapshot_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
  url text NOT NULL UNIQUE CHECK(length(url) BETWEEN 1 AND 2048),
  enabled boolean NOT NULL DEFAULT true,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  created_by uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE taxonomy.snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES taxonomy.snapshot_sources,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  created_by uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  activated_at timestamptz,
  activated_by uuid REFERENCES staff.users,
  active boolean NOT NULL DEFAULT false,
  CHECK (NOT active OR activated_at IS NOT NULL),
  CHECK ((activated_at IS NULL)=(activated_by IS NULL))
);
CREATE UNIQUE INDEX one_active_snapshot ON taxonomy.snapshots(source_id) WHERE active;
CREATE INDEX snapshots_by_source ON taxonomy.snapshots(source_id,created_at DESC);
CREATE TABLE taxonomy.snapshot_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id uuid NOT NULL REFERENCES taxonomy.snapshots,
  scope text[] NOT NULL CHECK(cardinality(scope)<=12),
  method text NOT NULL CHECK(method IN ('mcp','api')),
  model text,
  state text NOT NULL CHECK(state IN ('running','completed','failed')),
  actor_id uuid NOT NULL REFERENCES staff.users,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  nodes jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(nodes)='array'),
  complete boolean,
  coverage text,
  error text,
  CHECK ((state='running')=(finished_at IS NULL)),
  CHECK ((state='completed')=(complete IS NOT NULL AND coverage IS NOT NULL)),
  CHECK ((method='api')=(model IS NOT NULL))
);
CREATE INDEX snapshot_sections_by_snapshot ON taxonomy.snapshot_sections(snapshot_id,started_at DESC,id);
CREATE UNIQUE INDEX snapshot_running_scope ON taxonomy.snapshot_sections(snapshot_id,scope) WHERE state='running';
CREATE INDEX snapshot_api_daily ON taxonomy.snapshot_sections(started_at) WHERE method='api';

-- Explicit type rules can assign all agreed categories together. Ordinary type
-- recommendations retain their existing alternative-path semantics.
CREATE TABLE taxonomy.type_category_rules (
  type_id uuid PRIMARY KEY REFERENCES taxonomy.part_types,
  updated_by uuid NOT NULL REFERENCES staff.users,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT,UPDATE ON taxonomy.snapshot_sources,taxonomy.snapshots,taxonomy.snapshot_sections TO partsmarket_app;
    GRANT SELECT,INSERT,DELETE ON taxonomy.type_category_rules TO partsmarket_app;
  END IF;
END $$;
