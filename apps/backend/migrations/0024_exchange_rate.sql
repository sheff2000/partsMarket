CREATE SCHEMA configuration;

CREATE TABLE configuration.exchange_rates (
  currency text PRIMARY KEY CHECK (currency='USD'),
  uah_per_unit numeric(10,6) NOT NULL CHECK (uah_per_unit>0 AND uah_per_unit<10000),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid REFERENCES staff.users(id)
);
INSERT INTO configuration.exchange_rates(currency,uah_per_unit) VALUES('USD',48.21);

INSERT INTO staff.permissions(code,name,description) VALUES
  ('configuration.manage','Керування конфігурацією','Перегляд і зміна курсу для цін у гривнях.');
INSERT INTO staff.group_permissions(group_id,permission_code)
  SELECT id,'configuration.manage' FROM staff.groups WHERE code IN ('administrators','super_admin');
UPDATE staff.groups SET description='Доступ до адмінпанелі та конфігурації. Інші дозволи призначає власник.'
  WHERE code='administrators' AND description='Початково лише доступ до адмінпанелі; інші дозволи призначає власник.';
