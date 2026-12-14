-- Supplier staging is deliberately separate from the future store catalog.
CREATE SCHEMA supply;
INSERT INTO staff.permissions(code,name,description) VALUES
 ('suppliers.read','Перегляд постачальників і прайсів','Чернетки, джерела, файли та історія імпорту.'),
 ('suppliers.manage','Керування постачальниками','Постачальники, склади та налаштування джерел; без секретів.'),
 ('suppliers.import','Імпорт прайсів','Завантаження, перевірка та публікація чернеток.');
INSERT INTO staff.group_permissions(group_id,permission_code)
 SELECT id,p.code FROM staff.groups CROSS JOIN staff.permissions p
 WHERE staff.groups.code='super_admin' AND p.code LIKE 'suppliers.%';
CREATE TABLE supply.suppliers (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
 contacts text NOT NULL DEFAULT '', website text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
 integration jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE supply.warehouses (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), supplier_id uuid NOT NULL REFERENCES supply.suppliers,
 name text NOT NULL, code text NOT NULL, location text NOT NULL DEFAULT '',
 delivery_days_min integer CHECK(delivery_days_min>=0), delivery_days_max integer CHECK(delivery_days_max>=delivery_days_min),
 delivery_cost numeric(20,6) CHECK(delivery_cost>=0), delivery_currency text CHECK(delivery_currency ~ '^[A-Z]{3}$'),
 delivery_notes text NOT NULL DEFAULT '', CHECK(delivery_cost IS NULL OR delivery_currency IS NOT NULL),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(supplier_id,code), UNIQUE(id,supplier_id)
);
CREATE TABLE supply.sources (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), supplier_id uuid NOT NULL REFERENCES supply.suppliers,
 name text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
 warehouse_id uuid, FOREIGN KEY(warehouse_id,supplier_id) REFERENCES supply.warehouses(id,supplier_id),
 archived_at timestamptz, stock_semantics text NOT NULL DEFAULT 'reported' CHECK(stock_semantics IN ('reported','upper_bound')),
 stock_note text NOT NULL DEFAULT '',
 identity_mode text NOT NULL CHECK(identity_mode IN ('supplier_id','composite')),
 update_mode text NOT NULL DEFAULT 'merge' CHECK(update_mode IN ('merge','snapshot')),
 revision integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_attempt_at timestamptz, last_success_at timestamptz, last_import_id uuid, supplier_data_at timestamptz,
 UNIQUE(supplier_id,name)
);
CREATE TABLE supply.profiles (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_id uuid NOT NULL REFERENCES supply.sources,
 name text NOT NULL, config jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(source_id,name)
);
-- Bounded original files in PostgreSQL: included in backups, inaccessible via static hosting.
CREATE TABLE supply.files (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 20971520),
 sha256 text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE supply.imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_id uuid NOT NULL REFERENCES supply.sources,
 file_id uuid NOT NULL REFERENCES supply.files, filename text NOT NULL,
 status text NOT NULL DEFAULT 'uploaded' CHECK(status IN ('uploaded','invalid','ready','published','superseded')),
 created_by uuid NOT NULL REFERENCES staff.users, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 published_at timestamptz, validated_at timestamptz, supplier_data_at timestamptz,
 sheets jsonb NOT NULL DEFAULT '[]', config jsonb, source_revision integer NOT NULL,
 update_mode text NOT NULL CHECK(update_mode IN ('merge','snapshot')),
 total_rows integer NOT NULL DEFAULT 0, new_rows integer NOT NULL DEFAULT 0,
 updated_rows integer NOT NULL DEFAULT 0, rejected_rows integer NOT NULL DEFAULT 0,
 error text, UNIQUE(id,source_id)
);
ALTER TABLE supply.sources ADD FOREIGN KEY(last_import_id,id) REFERENCES supply.imports(id,source_id);
CREATE INDEX imports_source_history ON supply.imports(source_id,created_at DESC,id);
CREATE TABLE supply.import_rows (
 run_id uuid NOT NULL REFERENCES supply.imports, row_number integer NOT NULL,
 raw_fields jsonb NOT NULL, identity text, data jsonb NOT NULL, error text,
 PRIMARY KEY(run_id,row_number)
);
CREATE INDEX import_rows_keys ON supply.import_rows(run_id,identity) WHERE error IS NULL;
CREATE TABLE supply.draft_rows (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source_id uuid NOT NULL REFERENCES supply.sources,
 identity text NOT NULL, raw_fields jsonb NOT NULL, data jsonb NOT NULL,
 brand text, category text, article_search text,
 purchase_price numeric(20,6), rrp numeric(20,6), stock numeric(20,6), currency text,
 active boolean NOT NULL DEFAULT true, first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(), last_import_id uuid NOT NULL,
 FOREIGN KEY(last_import_id,source_id) REFERENCES supply.imports(id,source_id), UNIQUE(source_id,identity),
 CHECK(purchase_price>=0), CHECK(rrp>=0), CHECK(stock>=0), CHECK(currency IS NULL OR currency ~ '^[A-Z]{3}$')
);
CREATE INDEX draft_brand ON supply.draft_rows(source_id,brand,id);
CREATE INDEX draft_category ON supply.draft_rows(source_id,category,id);
CREATE INDEX draft_article ON supply.draft_rows(source_id,article_search text_pattern_ops,id);
CREATE INDEX draft_active ON supply.draft_rows(source_id,active,id);
