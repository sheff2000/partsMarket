-- A manager may dismiss one recurring proposal without changing the research.
-- An unknown label is scoped to its type and unit. A known format exception
-- is scoped to its active parameter and exact value, never the whole field.
CREATE TABLE specs.proposal_ignores (
  id uuid PRIMARY KEY,
  type_id uuid REFERENCES taxonomy.part_types(id),
  parameter_id uuid REFERENCES specs.parameters(id),
  label text NOT NULL CHECK(length(btrim(label)) BETWEEN 1 AND 120),
  term_key text NOT NULL CHECK(length(term_key)>0),
  unit text NOT NULL CHECK(length(unit)<=24),
  value text CHECK(length(value) BETWEEN 1 AND 500),
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES staff.users(id),
  CHECK ((parameter_id IS NULL)=(value IS NULL)),
  CHECK ((revoked_at IS NULL)=(revoked_by IS NULL))
);
CREATE INDEX proposal_ignores_by_type ON specs.proposal_ignores(type_id);
CREATE UNIQUE INDEX proposal_ignores_active ON specs.proposal_ignores(type_id,parameter_id,term_key,unit,value)
  NULLS NOT DISTINCT WHERE revoked_at IS NULL;

-- Move only the explicitly observed source value to another characteristic.
-- No other option or claim of the source field inherits this interpretation.
CREATE TABLE specs.proposal_value_mappings (
  id uuid PRIMARY KEY,
  type_id uuid REFERENCES taxonomy.part_types(id),
  source_parameter_id uuid NOT NULL REFERENCES specs.parameters(id),
  source_unit text NOT NULL CHECK(length(source_unit)<=24),
  source_value text NOT NULL CHECK(length(source_value) BETWEEN 1 AND 500),
  target_parameter_id uuid NOT NULL REFERENCES specs.parameters(id),
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES staff.users(id),
  CHECK(source_parameter_id<>target_parameter_id),
  CHECK ((revoked_at IS NULL)=(revoked_by IS NULL))
);
CREATE INDEX proposal_value_mappings_by_type ON specs.proposal_value_mappings(type_id);
CREATE UNIQUE INDEX proposal_value_mappings_active ON specs.proposal_value_mappings(type_id,source_parameter_id,source_unit,source_value)
  NULLS NOT DISTINCT WHERE revoked_at IS NULL;

CREATE FUNCTION specs.queue_proposal_rule() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  PERFORM specs.queue_parameter_parts(NEW.type_id);
  RETURN NEW;
END $$;
CREATE TRIGGER queue_proposal_ignore AFTER INSERT OR UPDATE OF revoked_at ON specs.proposal_ignores
  FOR EACH ROW EXECUTE FUNCTION specs.queue_proposal_rule();
CREATE TRIGGER queue_proposal_value_mapping AFTER INSERT OR UPDATE OF revoked_at ON specs.proposal_value_mappings
  FOR EACH ROW EXECUTE FUNCTION specs.queue_proposal_rule();

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT ON specs.proposal_ignores,specs.proposal_value_mappings TO partsmarket_app;
    GRANT UPDATE(revoked_at,revoked_by) ON specs.proposal_ignores,specs.proposal_value_mappings TO partsmarket_app;
  END IF;
END $$;
