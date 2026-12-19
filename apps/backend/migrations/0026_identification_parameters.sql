-- These assertions use the same source and review workflow as technical values.
ALTER TABLE specs.parameters ADD COLUMN identification boolean NOT NULL DEFAULT false;
INSERT INTO specs.parameters(name,kind,options,identification) VALUES
  ('Производитель','text','{}',true),
  ('Заводское название','text','{}',true),
  ('Другие названия детали','text','{}',true),
  ('Происхождение детали','choice','{Оригинал,Аналог}',true),
  ('Тип установки','text','{}',true)
ON CONFLICT DO NOTHING;
