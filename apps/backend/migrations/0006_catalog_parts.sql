-- The standalone base catalog has no supplier references or content workflow.
CREATE SCHEMA catalog;

INSERT INTO staff.permissions(code,name,description) VALUES
  ('catalog.read','Перегляд каталогу запчастин','Бренди, деталі та варіанти номерів без зміни даних.'),
  ('catalog.manage','Керування каталогом запчастин','Створення та редагування базових записів каталогу.');
INSERT INTO staff.group_permissions(group_id,permission_code)
  SELECT g.id,p.code FROM staff.groups g CROSS JOIN staff.permissions p
  WHERE g.code='super_admin' AND p.code IN ('catalog.read','catalog.manage');

-- Only comparison trims outer ASCII whitespace and applies PostgreSQL lower()
-- in the database locale. Raw names and numbers are never rewritten.
CREATE FUNCTION catalog.strict_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path=pg_catalog
AS $$ SELECT lower(btrim(value,E' \t\n\r\f\013')) $$;

CREATE TABLE catalog.brands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(catalog.strict_key(name))>0 AND length(name)<=200),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0)
);
CREATE UNIQUE INDEX brands_name_unique ON catalog.brands ((catalog.strict_key(name) COLLATE "C"));

CREATE TABLE catalog.parts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id uuid NOT NULL REFERENCES catalog.brands(id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (length(catalog.strict_key(name))>0 AND length(name)<=500),
  primary_number_id uuid NOT NULL,
  created_by uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  CONSTRAINT parts_id_brand_unique UNIQUE (id,brand_id)
);
CREATE INDEX parts_brand_id_idx ON catalog.parts(brand_id);
CREATE INDEX parts_created_by_idx ON catalog.parts(created_by);

CREATE TABLE catalog.part_numbers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL,
  brand_id uuid NOT NULL,
  number text NOT NULL CHECK (length(catalog.strict_key(number))>0 AND length(number)<=200),
  strict_key text COLLATE "C" GENERATED ALWAYS AS (catalog.strict_key(number)) STORED NOT NULL,
  search_key text COLLATE "C" GENERATED ALWAYS AS
    (translate(catalog.strict_key(number),E'- \t\n\r\f\013','')) STORED NOT NULL,
  CONSTRAINT part_numbers_brand_strict_unique UNIQUE (strict_key,brand_id),
  CONSTRAINT part_numbers_part_id_unique UNIQUE (part_id,id),
  CONSTRAINT part_numbers_part_brand_fk FOREIGN KEY (part_id,brand_id)
    REFERENCES catalog.parts(id,brand_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX part_numbers_brand_search_idx ON catalog.part_numbers(search_key,brand_id);
ALTER TABLE catalog.parts ADD CONSTRAINT parts_primary_number_fk
  FOREIGN KEY (id,primary_number_id) REFERENCES catalog.part_numbers(part_id,id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION catalog.maintain_part() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.created_at:=clock_timestamp();
    NEW.updated_at:=NEW.created_at;
    NEW.revision:=1;
  ELSE
    IF ROW(NEW.id,NEW.created_by,NEW.created_at) IS DISTINCT FROM ROW(OLD.id,OLD.created_by,OLD.created_at) THEN
      RAISE EXCEPTION 'Part ID, creator and creation time cannot be changed' USING ERRCODE='55000';
    END IF;
    NEW.updated_at:=clock_timestamp();
    NEW.revision:=OLD.revision+1;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER parts_maintain BEFORE INSERT OR UPDATE ON catalog.parts
  FOR EACH ROW EXECUTE FUNCTION catalog.maintain_part();

CREATE FUNCTION catalog.protect_number_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF ROW(NEW.id,NEW.part_id) IS DISTINCT FROM ROW(OLD.id,OLD.part_id) THEN
    RAISE EXCEPTION 'Number ID and owning part cannot be changed' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER part_numbers_protect_identity BEFORE UPDATE ON catalog.part_numbers
  FOR EACH ROW EXECUTE FUNCTION catalog.protect_number_identity();

CREATE FUNCTION catalog.touch_part_from_number() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE catalog.parts SET updated_at=clock_timestamp() WHERE id=OLD.part_id;
  ELSE
    UPDATE catalog.parts SET updated_at=clock_timestamp() WHERE id=NEW.part_id;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER part_numbers_touch_parent AFTER INSERT OR UPDATE OR DELETE ON catalog.part_numbers
  FOR EACH ROW EXECUTE FUNCTION catalog.touch_part_from_number();

CREATE FUNCTION catalog.maintain_brand() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.revision:=1;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Brand ID cannot be changed' USING ERRCODE='55000';
    END IF;
    NEW.revision:=OLD.revision+1;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER brands_maintain BEFORE INSERT OR UPDATE ON catalog.brands
  FOR EACH ROW EXECUTE FUNCTION catalog.maintain_brand();
