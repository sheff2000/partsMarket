CREATE SCHEMA specs;

-- A definition is shared. The unit and the value domain belong to the parameter.
CREATE TABLE specs.parameters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('text','number','boolean','choice')),
  unit text NOT NULL DEFAULT '' CHECK (length(unit)<=24 AND (kind='number' OR unit='')),
  options text[] NOT NULL DEFAULT '{}',
  CHECK (CASE WHEN kind='choice' THEN cardinality(options) BETWEEN 2 AND 50 ELSE cardinality(options)=0 END),
  common boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id,kind)
);
CREATE UNIQUE INDEX spec_parameter_name ON specs.parameters ((catalog.strict_key(name) COLLATE "C"));
INSERT INTO specs.parameters(name,kind,unit,options,common) VALUES
  ('Сторона','choice','','{Левая,Правая,Центр}',true),
  ('Расположение','choice','','{Спереди,Сзади}',true),
  ('Материал','text','','{}',true), ('Цвет','text','','{}',true), ('Исполнение','text','','{}',true),
  ('Длина','number','мм','{}',true), ('Ширина','number','мм','{}',true), ('Высота','number','мм','{}',true),
  ('Масса нетто','number','кг','{}',true), ('Комплектность','text','','{}',true),
  ('Напряжение','number','В','{}',false), ('Мощность','number','Вт','{}',false),
  ('Грунт','boolean','','{}',false), ('Наружный диаметр','number','мм','{}',false);

CREATE TABLE specs.type_parameters (
  type_id uuid NOT NULL REFERENCES taxonomy.part_types(id),
  parameter_id uuid NOT NULL REFERENCES specs.parameters(id),
  created_by uuid NOT NULL REFERENCES staff.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (type_id,parameter_id)
);

-- No row means unknown. Clearing keeps a revision to prevent stale overwrites.
CREATE TABLE specs.part_values (
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  parameter_id uuid NOT NULL,
  kind text NOT NULL,
  FOREIGN KEY (parameter_id,kind) REFERENCES specs.parameters(id,kind),
  state text NOT NULL CHECK (state IN ('known','absent','na','unknown')),
  value text CHECK (length(btrim(value)) BETWEEN 1 AND 500),
  numeric_value numeric GENERATED ALWAYS AS (CASE WHEN kind='number' THEN value::numeric END) STORED,
  CHECK ((state='known')=(value IS NOT NULL)),
  CHECK (kind<>'boolean' OR value IN ('Да','Нет')),
  CHECK (kind<>'number' OR value ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'),
  note text NOT NULL DEFAULT '' CHECK (length(note)<=1000),
  brand_id uuid NOT NULL REFERENCES catalog.brands(id),
  brand_name text NOT NULL,
  number text NOT NULL,
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewed_by uuid REFERENCES staff.users(id),
  reviewed_at timestamptz,
  CHECK ((reviewed_by IS NULL)=(reviewed_at IS NULL) AND (state<>'unknown' OR reviewed_by IS NULL)),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision>0),
  PRIMARY KEY (part_id,parameter_id)
);
CREATE INDEX spec_number_lookup ON specs.part_values(parameter_id,numeric_value) WHERE numeric_value IS NOT NULL;
CREATE TABLE specs.value_sources (
  part_id uuid NOT NULL,
  parameter_id uuid NOT NULL,
  source_id uuid NOT NULL,
  source_revision bigint NOT NULL CHECK (source_revision>0),
  PRIMARY KEY (part_id,parameter_id,source_id),
  FOREIGN KEY (part_id,parameter_id) REFERENCES specs.part_values(part_id,parameter_id),
  FOREIGN KEY (part_id,source_id) REFERENCES evidence.part_sources(part_id,id)
);
CREATE INDEX spec_source_lookup ON specs.value_sources(source_id);

CREATE VIEW specs.checked_values AS
SELECT v.*, v.state<>'unknown' AND (
  v.brand_id<>p.brand_id OR catalog.strict_key(v.brand_name)<>catalog.strict_key(b.name)
  OR catalog.strict_key(v.number)<>n.strict_key OR EXISTS (
    SELECT FROM specs.value_sources l JOIN evidence.part_sources s ON s.id=l.source_id
    WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id
      AND (l.source_revision<>s.revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
        OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key)
  )) AS stale
FROM specs.part_values v JOIN catalog.parts p ON p.id=v.part_id
JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

CREATE INDEX specs_recent_drafts ON specs.part_values(updated_by,updated_at DESC,part_id)
  WHERE reviewed_at IS NULL AND state<>'unknown';

ALTER VIEW enrichment.progress RENAME TO research_progress;
CREATE VIEW enrichment.progress AS
SELECT r.part_id,
  CASE WHEN r.state IN ('running','failed','stale') THEN r.state
    WHEN s.stale THEN 'stale'
    WHEN r.needs_review THEN 'review'
    WHEN s.draft THEN 'draft'
    WHEN r.state='empty' AND s.total>0 THEN 'done'
    ELSE r.state END AS state,
  r.has_draft OR s.draft AS has_draft,r.needs_review,r.texts_ready,r.stale OR s.stale AS stale,
  r.ru_ready,r.uk_ready,r.run_count,greatest(r.last_at,s.last_at) AS last_at,
  r.source_count,r.text_states,r.spec_review,s.total AS spec_count,s.draft AS spec_draft,s.stale AS spec_stale
FROM enrichment.research_progress r
LEFT JOIN LATERAL (
  SELECT count(*)::int total,coalesce(bool_or(v.stale),false) AS stale,
    coalesce(bool_or(v.reviewed_at IS NULL),false) AS draft,max(v.updated_at) AS last_at
  FROM specs.checked_values v WHERE v.part_id=r.part_id AND v.state<>'unknown'
) s ON true;
