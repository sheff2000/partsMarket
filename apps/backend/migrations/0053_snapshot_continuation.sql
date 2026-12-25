-- Keep the previously published snapshot immutable while researching a new version.
ALTER TABLE taxonomy.snapshots ADD COLUMN continued_from uuid REFERENCES taxonomy.snapshots(id);
CREATE UNIQUE INDEX snapshot_open_continuation ON taxonomy.snapshots(continued_from)
  WHERE continued_from IS NOT NULL AND activated_at IS NULL;

-- Existing results keep the old replacement semantics. Newly saved partial
-- observations can extend the same scope without dropping earlier paths.
ALTER TABLE taxonomy.snapshot_sections ADD COLUMN extend_partial boolean NOT NULL DEFAULT false;
ALTER TABLE taxonomy.snapshot_sections ALTER COLUMN extend_partial SET DEFAULT true;

CREATE TABLE taxonomy.snapshot_inherited_sections (
  snapshot_id uuid NOT NULL REFERENCES taxonomy.snapshots,
  section_id uuid NOT NULL REFERENCES taxonomy.snapshot_sections,
  PRIMARY KEY(snapshot_id,section_id)
);

-- Every inherited observation retains its original section, date, method,
-- URL evidence and actor. It is never counted as another provider request.
CREATE VIEW taxonomy.snapshot_observations AS
  SELECT x.snapshot_id AS version_id,x.*,false AS inherited
  FROM taxonomy.snapshot_sections x
  UNION ALL
  SELECT i.snapshot_id AS version_id,x.*,true AS inherited
  FROM taxonomy.snapshot_inherited_sections i JOIN taxonomy.snapshot_sections x ON x.id=i.section_id;

-- Effective observations in each scope start with the last explicit complete
-- recheck (or a legacy replacement), then include subsequent partial results.
CREATE VIEW taxonomy.snapshot_effective_sections AS
WITH ranked AS (
  SELECT o.*,row_number() OVER (PARTITION BY version_id,scope
    ORDER BY inherited DESC,started_at,id) AS position
  FROM taxonomy.snapshot_observations o WHERE state='completed'
), resets AS (
  SELECT r.*,max(position) FILTER (WHERE complete OR NOT extend_partial)
    OVER (PARTITION BY version_id,scope) AS last_reset
  FROM ranked r
)
SELECT version_id,id,snapshot_id,scope,method,model,state,actor_id,started_at,finished_at,nodes,complete,coverage,error,extend_partial,inherited
FROM resets WHERE position>=coalesce(last_reset,1);

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT ON taxonomy.snapshot_inherited_sections TO partsmarket_app;
    GRANT SELECT ON taxonomy.snapshot_observations,taxonomy.snapshot_effective_sections TO partsmarket_app;
  END IF;
END $$;
