CREATE SCHEMA enrichment;
CREATE TABLE enrichment.settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  model text NOT NULL DEFAULT 'gpt-5.4-mini' CHECK (length(model) BETWEEN 1 AND 80),
  daily_limit integer NOT NULL DEFAULT 10 CHECK (daily_limit BETWEEN 1 AND 1000),
  revision bigint NOT NULL DEFAULT 1
);
INSERT INTO enrichment.settings DEFAULT VALUES;
CREATE TABLE enrichment.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  brand_id uuid NOT NULL REFERENCES catalog.brands(id),
  brand text NOT NULL,
  number text NOT NULL,
  block text NOT NULL CHECK (block IN ('classification','text')),
  language text NOT NULL CHECK (language IN ('ru','uk','en')),
  model text NOT NULL,
  prompt_version integer NOT NULL DEFAULT 1,
  started_by uuid NOT NULL REFERENCES staff.users(id),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','completed','failed')),
  result jsonb,
  usage jsonb,
  error text,
  dismissed_by uuid REFERENCES staff.users(id),
  dismissed_at timestamptz,
  CHECK ((status='running')=(finished_at IS NULL)),
  CHECK ((status='completed')=(result IS NOT NULL))
);
CREATE INDEX runs_started_idx ON enrichment.runs(started_at);
CREATE INDEX runs_part_idx ON enrichment.runs(part_id,started_at DESC);
CREATE UNIQUE INDEX runs_active ON enrichment.runs(part_id,block) WHERE status='running';
