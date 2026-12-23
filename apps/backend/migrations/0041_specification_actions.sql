-- A staged decision references an immutable draft. Only a separate manager
-- command may materialize a reviewed revision for the existing storefront.
CREATE TABLE specs.actions (
  id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('stage','publish','revoke','restore','rollback')),
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  rule text NOT NULL,
  UNIQUE (id,kind)
);
CREATE TABLE specs.action_items (
  action_id uuid NOT NULL,
  kind text NOT NULL,
  part_id uuid NOT NULL,
  parameter_id uuid NOT NULL,
  revision_before bigint NOT NULL,
  revision_after bigint NOT NULL,
  evidence_level text CHECK (evidence_level IN ('exact','legacy')),
  run_id uuid REFERENCES enrichment.runs(id),
  PRIMARY KEY (action_id,part_id,parameter_id),
  FOREIGN KEY (action_id,kind) REFERENCES specs.actions(id,kind),
  FOREIGN KEY (part_id,parameter_id,revision_before) REFERENCES specs.value_versions(part_id,parameter_id,revision),
  FOREIGN KEY (part_id,parameter_id,revision_after) REFERENCES specs.value_versions(part_id,parameter_id,revision),
  CHECK (revision_after=revision_before+CASE WHEN kind='stage' THEN 0 ELSE 1 END),
  CHECK (kind NOT IN ('stage','publish') OR (evidence_level IS NOT NULL AND run_id IS NOT NULL))
);
CREATE UNIQUE INDEX single_stage_per_revision ON specs.action_items(part_id,parameter_id,revision_after)
  WHERE kind='stage';
CREATE UNIQUE INDEX single_action_per_revision ON specs.action_items(part_id,parameter_id,revision_after)
  WHERE kind<>'stage';
