ALTER TABLE taxonomy.categories ADD COLUMN unpublished boolean NOT NULL DEFAULT false;
ALTER TABLE taxonomy.categories ADD COLUMN classification_revision bigint;

-- Keep already captured path anchors valid without stamping existing rows in
-- the migration. Publication changes still advance the admin edit revision.
DROP TRIGGER categories_stamp ON taxonomy.categories;
UPDATE taxonomy.categories SET classification_revision=revision;
ALTER TABLE taxonomy.categories
  ALTER COLUMN classification_revision SET DEFAULT 1,
  ALTER COLUMN classification_revision SET NOT NULL,
  ADD CONSTRAINT categories_classification_revision CHECK (classification_revision>0 AND classification_revision<=revision);

CREATE FUNCTION taxonomy.stamp_category() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.unpublished IS DISTINCT FROM OLD.unpublished AND NEW.revision=OLD.revision
    AND ROW(NEW.name,NEW.parent_id,NEW.description,NEW.sort_order) IS NOT DISTINCT FROM
        ROW(OLD.name,OLD.parent_id,OLD.description,OLD.sort_order) THEN
    NEW.classification_revision:=OLD.classification_revision;
  ELSE
    NEW.classification_revision:=OLD.revision+1;
  END IF;
  NEW.id:=OLD.id;
  NEW.created_at:=OLD.created_at;
  NEW.created_by:=OLD.created_by;
  NEW.updated_at:=clock_timestamp();
  NEW.revision:=OLD.revision+1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER categories_stamp BEFORE UPDATE ON taxonomy.categories
  FOR EACH ROW EXECUTE FUNCTION taxonomy.stamp_category();

-- Publication is inherited from every ancestor; retain each category's own
-- preference so restoring a parent never restores explicitly hidden children.
CREATE VIEW taxonomy.published_categories AS
  WITH RECURSIVE published AS (
    SELECT id,parent_id,name FROM taxonomy.categories WHERE parent_id IS NULL AND NOT unpublished
    UNION ALL
    SELECT c.id,c.parent_id,c.name FROM taxonomy.categories c JOIN published p ON p.id=c.parent_id
    WHERE NOT c.unpublished
  ) SELECT * FROM published;

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT ON taxonomy.published_categories TO partsmarket_app;
  END IF;
END $$;
