-- The six previously accepted wordings are transferred to the type dictionary.
-- A new type starts without an approved template.
CREATE TABLE content.type_templates (
  type_id uuid PRIMARY KEY REFERENCES taxonomy.part_types,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  draft jsonb NOT NULL CHECK(jsonb_typeof(draft)='object'),
  draft_type_name text NOT NULL,
  approved jsonb CHECK(jsonb_typeof(approved)='object'),
  approved_revision bigint CHECK(approved_revision>0 AND approved_revision<=revision),
  approved_type_name text,
  active_since_revision bigint CHECK(active_since_revision>0 AND active_since_revision<=approved_revision),
  updated_by uuid NOT NULL REFERENCES staff.users,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  approved_by uuid REFERENCES staff.users,
  approved_at timestamptz,
  CHECK((approved IS NULL)=(approved_revision IS NULL)
    AND (approved IS NULL)=(approved_type_name IS NULL)
    AND (approved IS NULL)=(active_since_revision IS NULL)
    AND (approved IS NULL)=(approved_by IS NULL)
    AND (approved IS NULL)=(approved_at IS NULL))
);

CREATE TABLE content.type_template_versions (
  type_id uuid NOT NULL REFERENCES taxonomy.part_types,
  revision bigint NOT NULL CHECK(revision>0),
  method text NOT NULL CHECK(method IN ('baseline','draft','codex_mcp','approve','withdraw')),
  snapshot jsonb NOT NULL CHECK(jsonb_typeof(snapshot)='object'),
  actor_id uuid NOT NULL REFERENCES staff.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(type_id,revision)
);

WITH baseline(name,payload) AS (VALUES
  ('Радиатор охлаждения двигателя',$json${"ru":{"name":"Радиатор охлаждения двигателя","short_description":"Радиатор для контура охлаждения двигателя.","purpose":"Отводит тепло из системы охлаждения двигателя.","checks":"Сверьте размеры, расположение патрубков и креплений.","features":""},"uk":{"name":"Радіатор охолодження двигуна","short_description":"Радіатор для контуру охолодження двигуна.","purpose":"Відводить тепло із системи охолодження двигуна.","checks":"Звірте розміри, розташування патрубків і кріплень.","features":""}}$json$::jsonb),
  ('Радиатор охлаждения инвертора',$json${"ru":{"name":"Радиатор охлаждения инвертора","short_description":"Радиатор для контура охлаждения инвертора.","purpose":"Отводит тепло из системы охлаждения инвертора.","checks":"Сверьте контур охлаждения, размеры, расположение патрубков и креплений.","features":""},"uk":{"name":"Радіатор охолодження інвертора","short_description":"Радіатор для контуру охолодження інвертора.","purpose":"Відводить тепло із системи охолодження інвертора.","checks":"Звірте контур охолодження, розміри, розташування патрубків і кріплень.","features":""}}$json$::jsonb),
  ('Усилитель бампера переднего',$json${"ru":{"name":"Усилитель переднего бампера","short_description":"Элемент конструкции переднего бампера.","purpose":"Предназначен для усиления конструкции переднего бампера.","checks":"Сверьте исполнение кузова и конструкцию креплений усилителя.","features":""},"uk":{"name":"Підсилювач переднього бампера","short_description":"Елемент конструкції переднього бампера.","purpose":"Призначений для підсилення конструкції переднього бампера.","checks":"Звірте виконання кузова та конструкцію кріплень підсилювача.","features":""}}$json$::jsonb),
  ('Крыло переднее',$json${"ru":{"name":"Переднее крыло","short_description":"Передняя наружная панель кузова.","purpose":"Формирует внешнюю поверхность кузова.","checks":"Сверьте сторону установки, исполнение кузова и расположение креплений.","features":"Расположено возле передней колесной арки."},"uk":{"name":"Переднє крило","short_description":"Передня зовнішня панель кузова.","purpose":"Формує зовнішню поверхню кузова.","checks":"Звірте бік встановлення, виконання кузова та розташування кріплень.","features":"Розташоване біля передньої колісної арки."}}$json$::jsonb),
  ('Облицовка бампера',$json${"ru":{"name":"Облицовка бампера","short_description":"Наружная панель бампера.","purpose":"Оформляет внешнюю поверхность бампера.","checks":"Сверьте место установки, исполнение бампера и расположение креплений.","features":""},"uk":{"name":"Облицювання бампера","short_description":"Зовнішня панель бампера.","purpose":"Оформлює зовнішню поверхню бампера.","checks":"Звірте місце встановлення, виконання бампера та розташування кріплень.","features":""}}$json$::jsonb),
  ('Накладка переднего бампера',$json${"ru":{"name":"Накладка переднего бампера","short_description":"Элемент облицовки переднего бампера.","purpose":"Устанавливается на переднем бампере как часть его наружного оформления.","checks":"Сверьте исполнение бампера, форму и расположение креплений.","features":""},"uk":{"name":"Накладка переднього бампера","short_description":"Елемент облицювання переднього бампера.","purpose":"Встановлюється на передньому бампері як частина його зовнішнього оформлення.","checks":"Звірте виконання бампера, форму та розташування кріплень.","features":""}}$json$::jsonb)
)
INSERT INTO content.type_templates(type_id,draft,draft_type_name,approved,approved_revision,approved_type_name,
  active_since_revision,updated_by,approved_by,approved_at)
SELECT t.id,b.payload,t.name,b.payload,1,t.name,1,
  coalesce(technical.id,t.created_by),coalesce(technical.id,t.created_by),clock_timestamp()
FROM taxonomy.part_types t JOIN baseline b ON b.name=t.name
LEFT JOIN LATERAL (SELECT id FROM staff.users WHERE is_codex AND status='disabled' LIMIT 1) technical ON true;


INSERT INTO content.type_template_versions(type_id,revision,method,snapshot,actor_id,created_at)
SELECT t.type_id,t.revision,'baseline',to_jsonb(t),t.updated_by,t.updated_at FROM content.type_templates t;

ALTER TABLE content.type_templates ADD FOREIGN KEY(type_id,approved_revision)
  REFERENCES content.type_template_versions(type_id,revision) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE content.generated_copies ADD COLUMN template_revision bigint;
UPDATE content.generated_copies g SET template_revision=t.approved_revision
FROM content.type_templates t WHERE t.type_id=g.type_id AND t.approved_type_name=g.type_name;
ALTER TABLE content.generated_copies ADD FOREIGN KEY(type_id,template_revision)
  REFERENCES content.type_template_versions(type_id,revision);

-- Keep the current approved edition visible while an approved replacement is
-- being generated. Withdrawing closes the approval interval immediately.
-- A later approval opens a new interval, so an old edition cannot reappear.
CREATE OR REPLACE FUNCTION content.generated_is_current(g content.generated_copies) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
SELECT EXISTS (SELECT FROM catalog.parts p
JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
JOIN taxonomy.part_types t ON t.id=a.type_id
JOIN content.type_templates h ON h.type_id=t.id AND h.approved_type_name=t.name
JOIN content.type_template_versions v ON v.type_id=t.id AND v.revision=g.template_revision
JOIN enrichment.runs r ON r.id=g.classification_run_id
JOIN evidence.part_sources s ON s.id=g.source_id AND s.part_id=p.id
LEFT JOIN content.part_texts ru ON ru.part_id=p.id AND ru.language='ru'
LEFT JOIN content.part_texts uk ON uk.part_id=p.id AND uk.language='uk'
WHERE p.id=g.part_id AND g.active AND g.part_revision=p.revision AND g.brand_id=b.id AND g.brand_revision=b.revision
  AND catalog.strict_key(g.brand)=catalog.strict_key(b.name) AND catalog.strict_key(g.number)=n.strict_key
  AND h.approved IS NOT NULL AND g.template_revision BETWEEN h.active_since_revision AND h.approved_revision
  AND v.method IN ('baseline','approve')
  AND g.assignment_revision=a.revision AND g.type_id=t.id AND g.type_name=t.name AND g.type_revision=t.revision
  AND r.part_id=p.id AND r.block='classification' AND r.status='completed' AND r.dismissed_at IS NULL
  AND r.brand_id=b.id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
  AND s.revision=g.source_revision AND s.decision<>'rejected' AND s.brand_id=b.id
  AND catalog.strict_key(s.brand_name)=catalog.strict_key(b.name) AND catalog.strict_key(s.number)=n.strict_key
  AND g.manual_ru_revision IS NOT DISTINCT FROM ru.revision
  AND g.manual_uk_revision IS NOT DISTINCT FROM uk.revision
  AND NOT EXISTS(SELECT FROM taxonomy.pending pending JOIN enrichment.runs proposed ON proposed.id=pending.run_id
    WHERE pending.part_id=g.part_id AND catalog.strict_key(coalesce(proposed.result->>'part_type',''))<>catalog.strict_key(t.name)
      AND NOT EXISTS(SELECT FROM taxonomy.type_aliases x WHERE x.type_id=t.id
        AND x.alias_key=catalog.strict_key(coalesce(proposed.result->>'part_type',''))))
  AND content.copy_safe(g.ru->>'name','{}',g.ru->>'short_description',g.ru->>'description')
  AND content.copy_safe(g.uk->>'name','{}',g.uk->>'short_description',g.uk->>'description'));
$$;

CREATE OR REPLACE VIEW content.active_generated_copies AS
SELECT g.* FROM content.generated_copies g WHERE g.active AND content.generated_is_current(g);

ALTER TABLE content.generation_jobs ADD COLUMN template_type_id uuid REFERENCES taxonomy.part_types;
ALTER TABLE content.generation_jobs ADD COLUMN template_revision bigint;
ALTER TABLE content.generation_jobs ADD FOREIGN KEY(template_type_id,template_revision)
  REFERENCES content.type_template_versions(type_id,revision);

CREATE OR REPLACE FUNCTION content.queue_generation(target uuid) RETURNS void LANGUAGE sql SET search_path=pg_catalog AS $$
  INSERT INTO content.generation_jobs(part_id,template_type_id,template_revision)
  SELECT target,a.type_id,h.approved_revision
  FROM (VALUES(target)) p(id)
  LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
  LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
  LEFT JOIN content.type_templates h ON h.type_id=t.id AND h.approved_type_name=t.name
  ON CONFLICT(part_id) DO UPDATE SET generation=content.generation_jobs.generation+1,
    attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL,
    template_type_id=excluded.template_type_id,template_revision=excluded.template_revision;
$$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT,INSERT,UPDATE ON content.type_templates TO partsmarket_app;
    GRANT SELECT,INSERT ON content.type_template_versions TO partsmarket_app;
  END IF;
END $$;
