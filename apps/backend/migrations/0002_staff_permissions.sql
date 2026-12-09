-- Keep this registry deliberately small. Add permissions with real features.
INSERT INTO staff.permissions (code, name, description) VALUES
  ('admin.access', 'Доступ до адмінпанелі', 'Вхід до адміністративного інтерфейсу.'),
  ('staff.users.manage', 'Керування співробітниками', 'Облікові записи, профілі, блокування та паролі; без призначення груп.'),
  ('staff.groups.manage', 'Керування групами та доступом', 'Групи, їхній склад і призначення дозволів.'),
  ('staff.sessions.manage', 'Керування сесіями та посиланнями', 'Перегляд і відкликання сесій, видача та відкликання посилань входу.'),
  ('staff.audit.read', 'Перегляд журналу дій', 'Читання журналу без права змінювати записи.');

INSERT INTO staff.groups (code, name, description, is_system) VALUES
  ('super_admin', 'Суперадміністратори', 'Власники системи. Захищена системна група.', true),
  ('administrators', 'Адміністратори', 'Початково лише доступ до адмінпанелі; інші дозволи призначає власник.', false);

INSERT INTO staff.group_permissions (group_id, permission_code)
  SELECT groups.id, permissions.code FROM staff.groups AS groups
  CROSS JOIN staff.permissions AS permissions WHERE groups.code = 'super_admin';

INSERT INTO staff.group_permissions (group_id, permission_code)
  SELECT id, 'admin.access' FROM staff.groups WHERE code = 'administrators';
