CREATE TABLE supply.supplier_integrations (
  supplier_id uuid PRIMARY KEY REFERENCES supply.suppliers ON DELETE CASCADE,
  api_url text NOT NULL CHECK (length(btrim(api_url)) BETWEEN 1 AND 2000),
  documentation_url text NOT NULL DEFAULT '',
  auth_method text NOT NULL DEFAULT 'unknown'
    CHECK (auth_method IN ('unknown','none','api_key','basic','oauth2','other')),
  capabilities jsonb NOT NULL DEFAULT '{}',
  notes text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO supply.supplier_integrations (supplier_id,api_url,documentation_url,auth_method,capabilities)
SELECT id,integration->>'api_url',coalesce(integration->>'documentation_url',''),
       coalesce(integration->>'auth_method','unknown'),coalesce(integration->'capabilities','{}'::jsonb)
FROM supply.suppliers
WHERE length(btrim(integration->>'api_url')) BETWEEN 1 AND 2000;
ALTER TABLE supply.suppliers DROP COLUMN integration;

CREATE SEQUENCE supply.warehouse_code_seq;
ALTER TABLE supply.warehouses ADD COLUMN external_code text;
UPDATE supply.warehouses SET external_code = nullif(code,''), code = 'legacy-migration-' || id;
UPDATE supply.warehouses SET code = 'W' || nextval('supply.warehouse_code_seq');
ALTER TABLE supply.warehouses ALTER COLUMN code SET DEFAULT ('W' || nextval('supply.warehouse_code_seq'));
ALTER TABLE supply.warehouses ADD CHECK (code ~ '^W[1-9][0-9]*$');

-- Supplier sources own their rows and their import history.
ALTER TABLE supply.profiles
  DROP CONSTRAINT profiles_source_id_fkey,
  ADD FOREIGN KEY (source_id) REFERENCES supply.sources ON DELETE CASCADE;
ALTER TABLE supply.imports
  DROP CONSTRAINT imports_source_id_fkey,
  ADD FOREIGN KEY (source_id) REFERENCES supply.sources ON DELETE CASCADE;
ALTER TABLE supply.import_rows
  DROP CONSTRAINT import_rows_run_id_fkey,
  ADD FOREIGN KEY (run_id) REFERENCES supply.imports ON DELETE CASCADE;
ALTER TABLE supply.draft_rows
  DROP CONSTRAINT draft_rows_source_id_fkey,
  ADD FOREIGN KEY (source_id) REFERENCES supply.sources ON DELETE CASCADE;

ALTER TABLE supply.sources DROP CONSTRAINT sources_supplier_id_name_key;
CREATE UNIQUE INDEX source_unique_name_per_warehouse ON supply.sources(supplier_id,warehouse_id,name) NULLS NOT DISTINCT;

CREATE INDEX imports_file_id ON supply.imports(file_id);

-- Future processing reads the eligible view; operational history stays readable.
CREATE VIEW supply.source_state AS
SELECT s.id, p.id AS supplier_id, w.id AS warehouse_id, w.code AS warehouse_code, w.name AS warehouse_name,
  CASE WHEN p.status = 'disabled' THEN 'supplier'
       WHEN w.status = 'disabled' THEN 'warehouse'
       WHEN s.status = 'disabled' OR s.archived_at IS NOT NULL THEN 'source' END AS blocked_by
FROM supply.sources s
JOIN supply.suppliers p ON p.id = s.supplier_id
LEFT JOIN supply.warehouses w ON (w.id,w.supplier_id) = (s.warehouse_id,s.supplier_id);

CREATE VIEW supply.eligible_draft_rows AS
SELECT d.*, state.supplier_id,state.warehouse_id,state.warehouse_code
FROM supply.draft_rows d
JOIN supply.source_state state ON state.id = d.source_id
WHERE d.active AND state.blocked_by IS NULL;

UPDATE staff.permissions SET description='Завантаження, перевірка та збереження позицій прайсів.'
WHERE code='suppliers.import';
