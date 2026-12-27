-- A single active definition is used by all product types. Keep retired
-- definitions and original value histories addressable after a merge.
ALTER TABLE specs.parameters
  ADD COLUMN revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  ADD COLUMN sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order>=0),
  ADD COLUMN merged_into uuid REFERENCES specs.parameters(id),
  ADD CHECK (merged_into IS DISTINCT FROM id);
ALTER TABLE specs.type_parameters
  ADD COLUMN sort_order integer CHECK (sort_order>=0);
CREATE INDEX spec_values_by_parameter ON specs.part_values(parameter_id,part_id);
CREATE INDEX spec_types_by_parameter ON specs.type_parameters(parameter_id,type_id);

CREATE TABLE specs.parameter_aliases (
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 120),
  term_key text PRIMARY KEY CHECK (length(term_key)>0),
  parameter_id uuid NOT NULL REFERENCES specs.parameters(id)
);
CREATE INDEX parameter_aliases_target ON specs.parameter_aliases(parameter_id);

CREATE TABLE specs.parameter_merges (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL UNIQUE REFERENCES specs.parameters(id),
  target_id uuid NOT NULL REFERENCES specs.parameters(id),
  actor_id uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id,source_id,target_id),
  CHECK (source_id<>target_id)
);
CREATE TABLE specs.parameter_merge_items (
  merge_id uuid NOT NULL,
  part_id uuid NOT NULL,
  source_id uuid NOT NULL,
  source_revision bigint NOT NULL,
  target_id uuid NOT NULL,
  target_revision bigint NOT NULL,
  copied boolean NOT NULL,
  PRIMARY KEY(merge_id,part_id),
  FOREIGN KEY(merge_id,source_id,target_id) REFERENCES specs.parameter_merges(id,source_id,target_id),
  FOREIGN KEY(part_id,source_id,source_revision) REFERENCES specs.value_versions(part_id,parameter_id,revision),
  FOREIGN KEY(part_id,target_id,target_revision) REFERENCES specs.value_versions(part_id,parameter_id,revision)
);

CREATE FUNCTION specs.stamp_parameter() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.revision:=OLD.revision+1;
  NEW.id:=OLD.id;
  NEW.created_by:=OLD.created_by;
  NEW.created_at:=OLD.created_at;
  NEW.identification:=OLD.identification;
  RETURN NEW;
END $$;
CREATE TRIGGER stamp_parameter BEFORE UPDATE ON specs.parameters
  FOR EACH ROW EXECUTE FUNCTION specs.stamp_parameter();

-- A delayed writer must not create new data against a retired definition.
-- Take a conflicting row lock before validating, including when the target
-- still has no values and its format can be edited.
CREATE FUNCTION specs.guard_active_parameter() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  target specs.parameters%ROWTYPE;
BEGIN
  IF NEW.parameter_id IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='type_parameters' THEN
    SELECT * INTO target FROM specs.parameters WHERE id=NEW.parameter_id FOR UPDATE;
  ELSE
    SELECT * INTO target FROM specs.parameters WHERE id=NEW.parameter_id FOR SHARE;
  END IF;
  IF NOT FOUND OR target.merged_into IS NOT NULL THEN
    RAISE EXCEPTION 'Inactive specification parameter' USING ERRCODE='23503', CONSTRAINT='active_parameter';
  END IF;
  IF TG_TABLE_NAME='part_values' THEN
    IF NEW.kind<>target.kind OR (target.kind='choice' AND NEW.state='known' AND NOT NEW.value=ANY(target.options)) THEN
      RAISE EXCEPTION 'Specification parameter format has changed' USING ERRCODE='23514', CONSTRAINT='current_parameter_format';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_active_value BEFORE INSERT OR UPDATE ON specs.part_values
  FOR EACH ROW EXECUTE FUNCTION specs.guard_active_parameter();
CREATE TRIGGER guard_active_type_parameter BEFORE INSERT OR UPDATE ON specs.type_parameters
  FOR EACH ROW EXECUTE FUNCTION specs.guard_active_parameter();
CREATE TRIGGER guard_active_type_term BEFORE INSERT ON specs.type_terms
  FOR EACH ROW EXECUTE FUNCTION specs.guard_active_parameter();

-- Preserve stale editor detection when the older type editor changes one of
-- the links presented by the new directory.
CREATE FUNCTION specs.stamp_parameter_link() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
  UPDATE specs.parameters SET revision=revision+1
    WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.parameter_id ELSE NEW.parameter_id END;
  RETURN NULL;
END $$;
CREATE TRIGGER stamp_parameter_link AFTER INSERT OR UPDATE OR DELETE ON specs.type_parameters
  FOR EACH ROW EXECUTE FUNCTION specs.stamp_parameter_link();

CREATE VIEW specs.active_parameters AS
SELECT p.*,ARRAY(SELECT a.label FROM specs.parameter_aliases a WHERE a.parameter_id=p.id ORDER BY a.term_key) AS global_aliases
FROM specs.parameters p WHERE p.merged_into IS NULL;

-- Keep the historical column layout of checked_values (the run_id was added
-- after the original view was created). The directory can also inspect old
-- rows while normal card processing only sees active parameters.
CREATE VIEW specs.all_checked_values AS
SELECT v.part_id,v.parameter_id,v.kind,v.state,v.value,v.numeric_value,v.note,
  v.brand_id,v.brand_name,v.number,v.updated_by,v.updated_at,v.reviewed_by,v.reviewed_at,v.revision,
  v.state<>'unknown' AND (
    v.brand_id<>p.brand_id OR catalog.strict_key(v.brand_name)<>catalog.strict_key(b.name)
    OR catalog.strict_key(v.number)<>n.strict_key OR EXISTS (
      SELECT FROM specs.value_sources l JOIN evidence.part_sources s ON s.id=l.source_id
      WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id
        AND (l.source_revision<>s.revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
          OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key)
    )
  ) AS stale
FROM specs.part_values v JOIN catalog.parts p ON p.id=v.part_id
JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

CREATE OR REPLACE VIEW specs.checked_values AS
SELECT v.* FROM specs.all_checked_values v JOIN specs.parameters p ON p.id=v.parameter_id
WHERE p.merged_into IS NULL;

CREATE OR REPLACE VIEW specs.current_terms AS
SELECT latest.type_id,latest.term_key,latest.label,coalesce(p.merged_into,latest.parameter_id) AS parameter_id,latest.revision
FROM (
  SELECT DISTINCT ON (type_id,term_key) type_id,term_key,label,parameter_id,revision
  FROM specs.type_terms ORDER BY type_id,term_key,revision DESC
) latest LEFT JOIN specs.parameters p ON p.id=latest.parameter_id;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT UPDATE (name,kind,unit,options,common,sort_order,merged_into,revision) ON specs.parameters TO partsmarket_app;
    GRANT UPDATE (sort_order) ON specs.type_parameters TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE,DELETE ON specs.parameter_aliases TO partsmarket_app;
    GRANT SELECT,INSERT ON specs.parameter_merges,specs.parameter_merge_items TO partsmarket_app;
    GRANT SELECT ON specs.active_parameters,specs.all_checked_values TO partsmarket_app;
  END IF;
END $$;
