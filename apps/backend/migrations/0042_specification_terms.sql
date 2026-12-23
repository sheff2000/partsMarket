-- One append-only decision stream per confirmed type and normalized label.
-- A null target withdraws the mapping without rewriting any research.
CREATE TABLE specs.type_terms (
  command_id uuid PRIMARY KEY,
  type_id uuid NOT NULL REFERENCES taxonomy.part_types(id),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  term_key text NOT NULL CHECK (length(term_key)>0),
  parameter_id uuid REFERENCES specs.parameters(id),
  revision bigint NOT NULL CHECK (revision>0),
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  UNIQUE (type_id,term_key,revision)
);
CREATE VIEW specs.current_terms AS
  SELECT DISTINCT ON (type_id,term_key) type_id,term_key,label,parameter_id,revision
  FROM specs.type_terms ORDER BY type_id,term_key,revision DESC;
