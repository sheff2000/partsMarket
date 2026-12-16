-- Integration belongs to supply; the catalog remains independent of prices.
CREATE TABLE supply.part_links (
  draft_row_id uuid PRIMARY KEY REFERENCES supply.draft_rows(id) ON DELETE CASCADE,
  part_id uuid NOT NULL REFERENCES catalog.parts(id) ON DELETE RESTRICT,
  method text NOT NULL CHECK (method IN ('manual','automatic','created')),
  created_by uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  basis jsonb NOT NULL CHECK (jsonb_typeof(basis)='object')
);
CREATE INDEX part_links_part_rows_idx ON supply.part_links(part_id,draft_row_id);
CREATE INDEX draft_source_rows_idx ON supply.draft_rows(source_id,id);

CREATE TABLE supply.catalog_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES supply.sources(id) ON DELETE CASCADE,
  created_by uuid NOT NULL REFERENCES staff.users(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','cancelled','failed')),
  mode text NOT NULL CHECK (mode IN ('link','create')),
  filters jsonb NOT NULL CHECK (jsonb_typeof(filters)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  error text
);
CREATE INDEX catalog_jobs_pending_idx ON supply.catalog_jobs(status,created_at,id);

CREATE TABLE supply.catalog_job_items (
  job_id uuid NOT NULL REFERENCES supply.catalog_jobs(id) ON DELETE CASCADE,
  -- A historical target may outlive its draft row; workers report it as changed.
  draft_row_id uuid NOT NULL,
  expected jsonb NOT NULL CHECK (jsonb_typeof(expected)='object'),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN
    ('pending','linked','created','already_linked','not_found','unknown_brand','conflict',
     'candidate','changed','unavailable','invalid','failed')),
  part_id uuid REFERENCES catalog.parts(id) ON DELETE RESTRICT,
  reason text,
  PRIMARY KEY(job_id,draft_row_id)
);
CREATE INDEX catalog_job_items_pending_idx ON supply.catalog_job_items(job_id,outcome,draft_row_id);

-- Audit is independent of a price or row's lifetime. Invoker rights deliberately
-- keep the runtime role's normal audit permissions and transaction rollback.
CREATE FUNCTION supply.audit_part_link_removal() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
  VALUES (NULL,'supply.part_link.removed','success','supply.draft_rows',OLD.draft_row_id::text,
    jsonb_build_object('part_id',OLD.part_id,'method',OLD.method,'basis',OLD.basis,
      'linked_by',OLD.created_by,'reason',COALESCE(NULLIF(current_setting('partsmarket.unlink_reason',true),''),'row_or_link_removed')));
  RETURN OLD;
END;
$$;
CREATE TRIGGER part_links_audit_delete AFTER DELETE ON supply.part_links
  FOR EACH ROW EXECUTE FUNCTION supply.audit_part_link_removal();

CREATE FUNCTION supply.unlink_changed_draft_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF ROW(catalog.strict_key(OLD.data->>'brand'),catalog.strict_key(OLD.data->>'article'),
         catalog.strict_key(OLD.data->>'article_with_separators')) IS DISTINCT FROM
     ROW(catalog.strict_key(NEW.data->>'brand'),catalog.strict_key(NEW.data->>'article'),
         catalog.strict_key(NEW.data->>'article_with_separators')) THEN
    PERFORM set_config('partsmarket.unlink_reason','source_identity_changed',true);
    DELETE FROM supply.part_links WHERE draft_row_id=OLD.id;
    PERFORM set_config('partsmarket.unlink_reason','',true);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER draft_rows_unlink_identity BEFORE UPDATE OF data ON supply.draft_rows
  FOR EACH ROW EXECUTE FUNCTION supply.unlink_changed_draft_identity();

CREATE FUNCTION supply.unlink_changed_catalog_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE primary_id uuid;
BEGIN
  IF TG_TABLE_NAME='parts' THEN
    IF NEW.brand_id IS DISTINCT FROM OLD.brand_id OR NEW.primary_number_id IS DISTINCT FROM OLD.primary_number_id THEN
      PERFORM set_config('partsmarket.unlink_reason','catalog_identity_changed',true);
      DELETE FROM supply.part_links WHERE part_id=OLD.id;
      PERFORM set_config('partsmarket.unlink_reason','',true);
    END IF;
  ELSE
    IF catalog.strict_key(NEW.number) IS DISTINCT FROM catalog.strict_key(OLD.number) THEN
      -- Serialize before deletion, not later in the number's AFTER touch trigger:
      -- otherwise a new binding could slip between deletion and parent locking.
      SELECT p.primary_number_id INTO primary_id FROM catalog.parts p WHERE p.id=OLD.part_id FOR UPDATE;
      IF primary_id=OLD.id THEN
        PERFORM set_config('partsmarket.unlink_reason','catalog_primary_number_changed',true);
        DELETE FROM supply.part_links WHERE part_id=OLD.part_id;
        PERFORM set_config('partsmarket.unlink_reason','',true);
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER catalog_parts_unlink_identity BEFORE UPDATE OF brand_id,primary_number_id ON catalog.parts
  FOR EACH ROW EXECUTE FUNCTION supply.unlink_changed_catalog_identity();
CREATE TRIGGER catalog_primary_number_unlink BEFORE UPDATE OF number ON catalog.part_numbers
  FOR EACH ROW EXECUTE FUNCTION supply.unlink_changed_catalog_identity();
