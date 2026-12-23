-- A checked reference to an article can exist before that article is offered
-- as a catalog part. Existing linked and manually edited claims keep their IDs.
ALTER TABLE relations.claims DROP CONSTRAINT claims_check;
ALTER TABLE relations.claims ADD CONSTRAINT relation_target_shape CHECK (
  (target_id IS NULL OR decision='confirmed')
  AND (target_id IS NULL)=(target_brand_id IS NULL)
  AND (target_id IS NULL)=(target_primary IS NULL)
  AND target_id<>part_id
);
ALTER TABLE relations.claims ADD COLUMN guidance jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(guidance)='object');

-- Resolve only a unique existing brand and strict number, including a
-- registered variant. Unbound references keep their own source wording.
CREATE VIEW relations.resolved_claims AS
WITH matched AS (
  SELECT r.*, a.part_id AS matched_id,b.id AS matched_brand_id,n.number AS matched_primary,
    'id:'||r.part_id::text AS owner_key,
    coalesce('id:'||coalesce(r.target_id,a.part_id)::text,
      'number:'||jsonb_build_array(catalog.strict_key(r.brand),catalog.strict_key(r.number))::text) AS other_key
  FROM relations.checked_claims r
  LEFT JOIN catalog.brands b ON catalog.strict_key(b.name)=catalog.strict_key(r.brand)
  LEFT JOIN catalog.part_numbers a ON a.brand_id=b.id AND a.strict_key=catalog.strict_key(r.number)
  LEFT JOIN catalog.parts p ON p.id=a.part_id
  LEFT JOIN catalog.part_numbers n ON n.id=p.primary_number_id
), edges AS (
  SELECT m.*,
    CASE WHEN kind IN ('replaces','replaced_by') THEN 'replacement' WHEN kind='original' THEN 'original' END AS directed_kind,
    CASE WHEN kind='replaces' THEN other_key ELSE owner_key END AS edge_from,
    CASE WHEN kind='replaces' THEN owner_key ELSE other_key END AS edge_to
  FROM matched m
)
SELECT e.*, EXISTS(
  SELECT FROM edges x WHERE x.id<>e.id AND x.directed_kind=e.directed_kind
    AND x.edge_from=e.edge_to AND x.edge_to=e.edge_from AND NOT x.stale AND x.decision<>'rejected'
) AS opposed
FROM edges e;

CREATE VIEW relations.active_claims AS
SELECT * FROM relations.resolved_claims
WHERE decision='confirmed' AND NOT stale AND NOT opposed AND owner_key<>other_key;

CREATE OR REPLACE VIEW relations.replacements AS
SELECT id,part_id,conditions,url,source_name,
  CASE kind WHEN 'replaces' THEN target_id ELSE part_id END AS older,
  CASE kind WHEN 'replaces' THEN part_id ELSE target_id END AS newer
FROM relations.active_claims WHERE target_id IS NOT NULL AND kind IN ('replaced_by','replaces');

CREATE TABLE relations.jobs (
  run_id uuid PRIMARY KEY REFERENCES enrichment.runs,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  applied integer CHECK(applied>=0)
);
CREATE INDEX relations_due ON relations.jobs(retry_at,created_at) WHERE finished_at IS NULL;
CREATE FUNCTION relations.queue_run() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO relations.jobs(run_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER relations_completion AFTER INSERT OR UPDATE OF status ON enrichment.runs
  FOR EACH ROW WHEN (NEW.block='relations' AND NEW.status='completed' AND NEW.origin IN ('api','codex_mcp'))
  EXECUTE FUNCTION relations.queue_run();

CREATE TABLE relations.match_jobs (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts,
  generation bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  applied integer CHECK(applied>=0)
);
CREATE INDEX relation_matches_due ON relations.match_jobs(retry_at,created_at) WHERE finished_at IS NULL;
CREATE INDEX relation_references ON relations.claims ((catalog.strict_key(brand)),(catalog.strict_key(number)))
  WHERE decision='confirmed' AND target_id IS NULL;
CREATE FUNCTION relations.queue_match() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  -- Enqueue after a number write even if a concurrent transaction is
  -- about to confirm the first reference to it. The worker takes the
  -- relation graph lock and checks both committed endpoints.
  INSERT INTO relations.match_jobs(part_id) VALUES(NEW.part_id)
  ON CONFLICT(part_id) DO UPDATE SET generation=relations.match_jobs.generation+1,
    attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER relations_new_number AFTER INSERT OR UPDATE OF number,brand_id ON catalog.part_numbers
  FOR EACH ROW EXECUTE FUNCTION relations.queue_match();

CREATE FUNCTION relations.queue_brand_matches() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF catalog.strict_key(OLD.name) IS DISTINCT FROM catalog.strict_key(NEW.name) THEN
    INSERT INTO relations.match_jobs(part_id)
    SELECT DISTINCT a.part_id FROM catalog.part_numbers a WHERE a.brand_id=NEW.id
    ON CONFLICT(part_id) DO UPDATE SET generation=relations.match_jobs.generation+1,
      attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER relations_brand_name AFTER UPDATE OF name ON catalog.brands
  FOR EACH ROW EXECUTE FUNCTION relations.queue_brand_matches();

CREATE TABLE relations.actions (
  id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES staff.users,
  method text NOT NULL CHECK(method IN ('api','codex_mcp','batch','attach','rollback')),
  rule text NOT NULL,
  request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'),
  result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),
  rollback_of uuid REFERENCES relations.actions,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK((method='rollback')=(rollback_of IS NOT NULL))
);
CREATE TABLE relations.changes (
  action_id uuid NOT NULL REFERENCES relations.actions,
  claim_id uuid NOT NULL REFERENCES relations.claims,
  part_id uuid NOT NULL REFERENCES catalog.parts,
  run_id uuid REFERENCES enrichment.runs,
  revision_after bigint NOT NULL CHECK(revision_after>1),
  snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object'),
  public_text jsonb,
  PRIMARY KEY(action_id,claim_id),
  UNIQUE(claim_id,revision_after)
);
CREATE INDEX relation_part_actions ON relations.changes(part_id,action_id);
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT ON relations.resolved_claims,relations.active_claims TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE ON relations.jobs,relations.match_jobs TO partsmarket_app;
    GRANT SELECT,INSERT ON relations.actions,relations.changes TO partsmarket_app;
  END IF;
END $$;
