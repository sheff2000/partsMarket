-- Capture the existing state once. A source may already have changed since
-- a value was saved. A missing old revision must stay missing on upgrade.
LOCK TABLE evidence.part_sources, specs.part_values, specs.value_sources IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE evidence.source_versions (
  part_id uuid NOT NULL,
  source_id uuid NOT NULL,
  revision bigint NOT NULL,
  method text NOT NULL CHECK (method IN ('baseline','manual','research','review')),
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  changed_at timestamptz NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (part_id,source_id,revision),
  FOREIGN KEY (part_id,source_id) REFERENCES evidence.part_sources(part_id,id)
);

CREATE TABLE specs.value_versions (
  part_id uuid NOT NULL,
  parameter_id uuid NOT NULL,
  revision bigint NOT NULL,
  method text NOT NULL CHECK (method IN ('baseline','manual','api','codex_mcp')),
  action text NOT NULL CHECK (action IN ('baseline','draft','approve','clear','revoke')),
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  changed_at timestamptz NOT NULL,
  run_id uuid REFERENCES enrichment.runs(id),
  batch_id uuid,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (part_id,parameter_id,revision),
  FOREIGN KEY (part_id,parameter_id) REFERENCES specs.part_values(part_id,parameter_id)
);
CREATE INDEX value_version_run ON specs.value_versions(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX value_version_batch ON specs.value_versions(batch_id) WHERE batch_id IS NOT NULL;

CREATE TABLE specs.version_sources (
  part_id uuid NOT NULL,
  parameter_id uuid NOT NULL,
  value_revision bigint NOT NULL,
  source_id uuid NOT NULL,
  source_revision bigint NOT NULL,
  PRIMARY KEY (part_id,parameter_id,value_revision,source_id),
  FOREIGN KEY (part_id,parameter_id,value_revision) REFERENCES specs.value_versions(part_id,parameter_id,revision),
  FOREIGN KEY (part_id,source_id) REFERENCES evidence.part_sources(part_id,id)
);

INSERT INTO evidence.source_versions
SELECT s.part_id,s.id,s.revision,'baseline',coalesce(s.reviewed_by,s.recorded_by),
  coalesce(s.reviewed_at,s.recorded_at),to_jsonb(s) FROM evidence.part_sources s;

-- A manual update in MVP can retain run_id. Keep that clue in the snapshot
-- but attribute only untouched first revisions to a specific run/batch.
INSERT INTO specs.value_versions
SELECT v.part_id,v.parameter_id,v.revision,'baseline','baseline',v.updated_by,v.updated_at,
  r.id,r.batch_id,to_jsonb(v)
FROM specs.part_values v LEFT JOIN enrichment.runs r
  ON v.revision=1 AND r.id=v.run_id AND r.part_id=v.part_id AND r.block='specifications';

INSERT INTO specs.version_sources
SELECT l.part_id,l.parameter_id,v.revision,l.source_id,l.source_revision
FROM specs.value_sources l JOIN specs.part_values v USING(part_id,parameter_id);

-- Runtime users may read history, never write history directly.
CREATE FUNCTION evidence.record_source_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO evidence.source_versions VALUES (
    NEW.part_id,NEW.id,NEW.revision,
    CASE WHEN NEW.reviewed_at IS NOT NULL THEN 'review'
         WHEN TG_OP='INSERT' AND NEW.run_id IS NOT NULL THEN 'research' ELSE 'manual' END,
    coalesce(NEW.reviewed_by,NEW.recorded_by),coalesce(NEW.reviewed_at,NEW.recorded_at),to_jsonb(NEW));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION evidence.record_source_version() FROM PUBLIC;
CREATE TRIGGER source_version AFTER INSERT OR UPDATE ON evidence.part_sources
  FOR EACH ROW EXECUTE FUNCTION evidence.record_source_version();

CREATE FUNCTION specs.record_value_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  origin_method text := 'manual';
  research_run uuid;
  research_batch uuid;
BEGIN
  IF TG_OP='INSERT' AND NEW.run_id IS NOT NULL THEN
    SELECT r.origin,r.id,r.batch_id INTO STRICT origin_method,research_run,research_batch
    FROM enrichment.runs r WHERE r.id=NEW.run_id AND r.part_id=NEW.part_id AND r.block='specifications';
  END IF;
  INSERT INTO specs.value_versions VALUES (
    NEW.part_id,NEW.parameter_id,NEW.revision,origin_method,
    CASE WHEN NEW.state='unknown' THEN 'clear'
         WHEN NEW.reviewed_at IS NOT NULL THEN 'approve'
         WHEN TG_OP='UPDATE' AND OLD.reviewed_at IS NOT NULL THEN 'revoke'
         ELSE 'draft' END,
    NEW.updated_by,NEW.updated_at,research_run,research_batch,to_jsonb(NEW));
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION specs.record_value_version() FROM PUBLIC;
CREATE TRIGGER value_version AFTER INSERT OR UPDATE ON specs.part_values
  FOR EACH ROW EXECUTE FUNCTION specs.record_value_version();

-- Both manual and research writers insert the full set of references after
-- saving the value in the same transaction. A clear inserts no references.
CREATE FUNCTION specs.record_version_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO specs.version_sources
  SELECT NEW.part_id,NEW.parameter_id,v.revision,NEW.source_id,NEW.source_revision
  FROM specs.part_values v WHERE v.part_id=NEW.part_id AND v.parameter_id=NEW.parameter_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION specs.record_version_source() FROM PUBLIC;
CREATE TRIGGER version_source AFTER INSERT ON specs.value_sources
  FOR EACH ROW EXECUTE FUNCTION specs.record_version_source();
