-- A NULL override follows the application default, including after upgrades.
CREATE TABLE configuration.storefront (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  page_size integer CHECK (page_size BETWEEN 1 AND 100),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid REFERENCES staff.users(id)
);
INSERT INTO configuration.storefront DEFAULT VALUES;

INSERT INTO staff.permissions(code,name,description) VALUES
  ('storefront.read','Перегляд налаштувань вітрини','Перегляд параметрів публічного каталогу.'),
  ('storefront.manage','Керування налаштуваннями вітрини','Перегляд і зміна параметрів публічного каталогу.');
INSERT INTO staff.group_permissions(group_id,permission_code)
  SELECT g.id,p.code FROM staff.groups g CROSS JOIN staff.permissions p
  WHERE g.code IN ('administrators','super_admin') AND p.code IN ('storefront.read','storefront.manage');
