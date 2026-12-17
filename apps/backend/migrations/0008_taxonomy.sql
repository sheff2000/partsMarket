CREATE SCHEMA taxonomy;

CREATE TABLE taxonomy.part_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(catalog.strict_key(name))>0 AND length(name)<=200),
  description text NOT NULL DEFAULT '' CHECK (length(description)<=2000),
  created_by uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE UNIQUE INDEX part_types_name_unique ON taxonomy.part_types ((catalog.strict_key(name) COLLATE "C"));

CREATE TABLE taxonomy.categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid REFERENCES taxonomy.categories(id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (length(catalog.strict_key(name))>0 AND length(name)<=200),
  description text NOT NULL DEFAULT '' CHECK (length(description)<=2000),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order>=0),
  created_by uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE UNIQUE INDEX categories_sibling_name_unique ON taxonomy.categories
  (parent_id,(catalog.strict_key(name) COLLATE "C")) NULLS NOT DISTINCT;

-- Validate the final state of a whole statement, including multi-row changes.
-- Serialize parent changes before walking the chain at READ COMMITTED.
CREATE FUNCTION taxonomy.guard_tree() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(742001, 8);
  IF EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      SELECT NEW.parent_id
      UNION
      SELECT c.parent_id FROM taxonomy.categories c JOIN ancestors a ON a.id=c.id
      WHERE c.parent_id IS NOT NULL
    ) SELECT FROM ancestors WHERE id=NEW.id
  ) THEN
    RAISE EXCEPTION 'Category cycle' USING ERRCODE='23514', CONSTRAINT='categories_acyclic';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER categories_guard AFTER INSERT OR UPDATE OF parent_id ON taxonomy.categories
  FOR EACH ROW EXECUTE FUNCTION taxonomy.guard_tree();

CREATE FUNCTION taxonomy.stamp_entry() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.id:=OLD.id;
  NEW.created_at:=OLD.created_at;
  NEW.created_by:=OLD.created_by;
  NEW.updated_at:=clock_timestamp();
  NEW.revision:=OLD.revision+1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER categories_stamp BEFORE UPDATE ON taxonomy.categories
  FOR EACH ROW EXECUTE FUNCTION taxonomy.stamp_entry();
CREATE TRIGGER part_types_stamp BEFORE UPDATE ON taxonomy.part_types
  FOR EACH ROW EXECUTE FUNCTION taxonomy.stamp_entry();

-- A row anchors the revision of the entire classification, even after clearing it.
CREATE TABLE taxonomy.part_type_assignments (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts(id) ON DELETE RESTRICT,
  type_id uuid REFERENCES taxonomy.part_types(id) ON DELETE RESTRICT,
  created_by uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE INDEX part_type_assignments_type_idx ON taxonomy.part_type_assignments(type_id,part_id);
CREATE TABLE taxonomy.part_categories (
  part_id uuid NOT NULL REFERENCES catalog.parts(id) ON DELETE RESTRICT,
  category_id uuid NOT NULL REFERENCES taxonomy.categories(id) ON DELETE RESTRICT,
  is_primary boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (part_id,category_id)
);
CREATE UNIQUE INDEX part_one_primary_category ON taxonomy.part_categories(part_id) WHERE is_primary;
CREATE INDEX part_categories_category_idx ON taxonomy.part_categories(category_id,part_id);
CREATE TABLE taxonomy.type_categories (
  type_id uuid NOT NULL REFERENCES taxonomy.part_types(id) ON DELETE RESTRICT,
  category_id uuid NOT NULL REFERENCES taxonomy.categories(id) ON DELETE RESTRICT,
  PRIMARY KEY (type_id,category_id)
);
CREATE INDEX type_categories_category_idx ON taxonomy.type_categories(category_id,type_id);
