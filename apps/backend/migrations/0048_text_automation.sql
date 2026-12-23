-- Keep this predicate aligned with content/copy-quality.ts.
CREATE FUNCTION content.copy_safe(
  name text, aliases text[], summary text, description text
) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN translate(normalize(concat_ws(E'\n',name,array_to_string(aliases,E'\n'),summary,description),NFKC),
    U&'\200B\200C\200D\FEFF','') !~* (
  $re$(?:https?|ftps?|mailto|tel)[ \t]*:|www[ \t]*[.]$re$ ||
  $re$|(?:[a-z0-9а-яёіїєґ](?:[a-z0-9а-яёіїєґ-]*[a-z0-9а-яёіїєґ])?[.])+(?:com|org|net|info|biz|name|pro|edu|gov|mil|int|shop|store|online|site|xyz|parts|auto|tech|cloud|io|ai|co|me|tv|app|dev|eu|ua|ru|uk|de|jp|cn|pl|fr|it|es|us|ca|au|by|kz|su|nl|cz|se|kr|tr|tw|рф|укр|xn--[a-z0-9-]+)(?![a-z0-9а-яёіїєґ-])$re$ ||
  $re$|(?:[a-z0-9а-яёіїєґ](?:[a-z0-9а-яёіїєґ-]*[a-z0-9а-яёіїєґ])?[.])+(?:[a-z]{2,24}|xn--[a-z0-9-]+)[/:?#]$re$ ||
  $re$|[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,24}(?![a-z0-9-])$re$ ||
  $re$|</?[a-z][a-z0-9:-]*(?:[ \t\r\n]+[^<>]*)?[ \t\r\n]*/?>|<!--|<!doctype|<!\[CDATA\[$re$ ||
  $re$|\[[^\]\r\n]+\][ \t]*(?:\(|\[)$re$ ||
  $re$|(^|[\r\n])[ \t]{0,3}#{1,6}[ \t]+|\*\*[^*\r\n]+\*\*|__[^_\r\n]+__$re$
);

CREATE TABLE content.copy_actions (
  id uuid PRIMARY KEY,
  method text NOT NULL CHECK(method IN ('batch','auto','rollback')),
  actor_id uuid NOT NULL REFERENCES staff.users,
  rule text NOT NULL,
  request jsonb NOT NULL CHECK(jsonb_typeof(request)='object'),
  result jsonb NOT NULL CHECK(jsonb_typeof(result)='object'),
  rollback_of uuid REFERENCES content.copy_actions,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((method='rollback')=(rollback_of IS NOT NULL))
);
CREATE TABLE content.generated_copies (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts,
  action_id uuid NOT NULL REFERENCES content.copy_actions,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  active boolean NOT NULL DEFAULT true,
  type_id uuid NOT NULL REFERENCES taxonomy.part_types,
  type_name text NOT NULL,
  type_revision bigint NOT NULL,
  assignment_revision bigint NOT NULL,
  part_revision bigint NOT NULL,
  brand_id uuid NOT NULL REFERENCES catalog.brands,
  brand_revision bigint NOT NULL,
  brand text NOT NULL,
  number text NOT NULL,
  classification_run_id uuid NOT NULL REFERENCES enrichment.runs,
  source_id uuid NOT NULL,
  source_revision bigint NOT NULL,
  FOREIGN KEY(part_id,source_id) REFERENCES evidence.part_sources(part_id,id),
  manual_ru_revision bigint,
  manual_uk_revision bigint,
  ru jsonb NOT NULL CHECK(jsonb_typeof(ru)='object'),
  uk jsonb NOT NULL CHECK(jsonb_typeof(uk)='object'),
  updated_by uuid NOT NULL REFERENCES staff.users,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE content.copy_changes (
  action_id uuid NOT NULL REFERENCES content.copy_actions,
  part_id uuid NOT NULL REFERENCES catalog.parts,
  revision_after bigint NOT NULL CHECK(revision_after>0),
  before_state jsonb,
  after_state jsonb NOT NULL CHECK(jsonb_typeof(after_state)='object'),
  PRIMARY KEY(action_id,part_id),
  UNIQUE(part_id,revision_after)
);
CREATE INDEX generated_copy_part_history ON content.copy_changes(part_id,action_id);

-- The saved bilingual variant is a separate edition. It never upgrades the
-- decision on the shared source or replaces an editorial draft in place.
CREATE FUNCTION content.generated_is_current(g content.generated_copies) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
SELECT EXISTS (SELECT FROM catalog.parts p
JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
JOIN taxonomy.part_types t ON t.id=a.type_id
JOIN enrichment.runs r ON r.id=g.classification_run_id
JOIN evidence.part_sources s ON s.id=g.source_id AND s.part_id=p.id
LEFT JOIN content.part_texts ru ON ru.part_id=p.id AND ru.language='ru'
LEFT JOIN content.part_texts uk ON uk.part_id=p.id AND uk.language='uk'
WHERE p.id=g.part_id AND g.active AND g.part_revision=p.revision AND g.brand_id=b.id AND g.brand_revision=b.revision
  AND catalog.strict_key(g.brand)=catalog.strict_key(b.name) AND catalog.strict_key(g.number)=n.strict_key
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

CREATE VIEW content.active_generated_copies AS
SELECT g.* FROM content.generated_copies g WHERE g.active AND content.generated_is_current(g);

-- Manual text eligibility remains tied to the selected current accepted
-- sources. Unsafe historical copy is preserved internally for correction.
CREATE VIEW content.manual_text_states AS
SELECT t.part_id,t.language,t.updated_at,t.reviewed_at,
  ((t.language='uk' AND t.translated_from IS NOT NULL AND t.translated_from IS DISTINCT FROM
    (SELECT revision FROM content.part_texts WHERE part_id=t.part_id AND language='ru'))
  OR EXISTS(SELECT FROM content.text_sources l JOIN evidence.part_sources s ON s.id=l.source_id
    WHERE l.part_id=t.part_id AND l.language=t.language AND (s.revision<>l.source_revision OR
    s.decision='rejected' OR (t.reviewed_at IS NOT NULL AND s.decision<>'accepted') OR s.brand_id<>p.brand_id
    OR catalog.strict_key(s.number)<>n.strict_key OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name)))
  OR (t.reviewed_at IS NOT NULL AND NOT content.copy_safe(t.name,t.aliases,t.short_description,t.description))) AS stale,
  NOT content.copy_safe(t.name,t.aliases,t.short_description,t.description) AS unsafe
FROM content.part_texts t JOIN catalog.parts p ON p.id=t.part_id
JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id;

CREATE VIEW content.effective_text_states AS
SELECT s.part_id,s.language,s.updated_at,s.reviewed_at,s.stale
FROM content.manual_text_states s
WHERE NOT EXISTS (SELECT FROM content.active_generated_copies g WHERE g.part_id=s.part_id AND s.language IN ('ru','uk'))
UNION ALL
SELECT g.part_id,l.language,g.updated_at,g.updated_at,false
FROM content.active_generated_copies g CROSS JOIN (VALUES('ru'),('uk')) l(language);

-- Use the same eligibility in the catalog list, related labels, previews and
-- storefront details. It projects only buyer-facing fields.
CREATE VIEW content.published_copies AS
SELECT t.part_id,t.language,t.name,t.aliases,t.short_description,t.description,t.revision,false AS generated,
  (SELECT count(*)::int FROM content.text_sources x WHERE x.part_id=t.part_id AND x.language=t.language) AS source_count
FROM content.part_texts t JOIN content.manual_text_states s USING(part_id,language)
WHERE t.reviewed_at IS NOT NULL AND NOT s.stale
  AND EXISTS(SELECT FROM content.text_sources x WHERE x.part_id=t.part_id AND x.language=t.language)
  AND NOT EXISTS(SELECT FROM content.active_generated_copies g WHERE g.part_id=t.part_id AND t.language IN ('ru','uk'))
UNION ALL
SELECT g.part_id,l.language,l.copy->>'name','{}'::text[],l.copy->>'short_description',l.copy->>'description',g.revision,true,1
FROM content.active_generated_copies g CROSS JOIN LATERAL (VALUES('ru',g.ru),('uk',g.uk)) l(language,copy);

CREATE TABLE content.generation_jobs (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts,
  generation bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  applied integer CHECK(applied BETWEEN 0 AND 1)
);
CREATE INDEX generation_jobs_due ON content.generation_jobs(retry_at,created_at) WHERE finished_at IS NULL;

CREATE FUNCTION content.queue_generation(target uuid) RETURNS void LANGUAGE sql SET search_path=pg_catalog AS $$
  INSERT INTO content.generation_jobs(part_id) VALUES(target)
  ON CONFLICT(part_id) DO UPDATE SET generation=content.generation_jobs.generation+1,
    attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL;
$$;
CREATE FUNCTION content.queue_generation_type() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.type_id IS NOT NULL THEN PERFORM content.queue_generation(NEW.part_id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generation_type AFTER INSERT OR UPDATE OF type_id ON taxonomy.part_type_assignments
  FOR EACH ROW EXECUTE FUNCTION content.queue_generation_type();

CREATE FUNCTION content.queue_generation_research() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF (TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status) AND NEW.part_id IS NOT NULL THEN
    PERFORM content.queue_generation(NEW.part_id);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generation_text AFTER INSERT OR UPDATE OF status ON enrichment.runs
  FOR EACH ROW WHEN(NEW.block IN ('text','translation') AND NEW.status IN ('completed','failed') AND NEW.origin IN ('api','codex_mcp'))
  EXECUTE FUNCTION content.queue_generation_research();

DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='partsmarket_app') THEN
    GRANT SELECT ON content.active_generated_copies,content.manual_text_states,content.effective_text_states,content.published_copies TO partsmarket_app;
    GRANT SELECT,INSERT,UPDATE ON content.generated_copies,content.generation_jobs TO partsmarket_app;
    GRANT SELECT,INSERT ON content.copy_actions,content.copy_changes TO partsmarket_app;
  END IF;
END $$;


-- Keep every existing progress consumer on the same effective language states.
CREATE OR REPLACE VIEW enrichment.research_progress AS
SELECT p.id AS part_id,
  CASE WHEN jobs.active THEN 'running'
    WHEN jobs.failed THEN 'failed'
    WHEN txt.stale THEN 'stale'
    WHEN jobs.proposal THEN 'review'
    WHEN txt.ready THEN 'ready'
    WHEN txt.drafts>0 THEN 'draft'
    WHEN txt.ru OR txt.uk OR jobs.total>0 OR a.part_id IS NOT NULL OR ev.total>0 THEN 'done'
    ELSE 'empty' END AS state,
  txt.drafts>0 AS has_draft, coalesce(jobs.proposal,false) AS needs_review,
  coalesce(txt.ready,false) AS texts_ready,coalesce(txt.stale,false) AS stale,
  coalesce(txt.ru,false) AS ru_ready, coalesce(txt.uk,false) AS uk_ready,
  coalesce(jobs.total,0) AS run_count,
  greatest(jobs.last_at,txt.last_at,ev.last_at,coalesce(a.updated_at,a.created_at)) AS last_at,ev.total AS source_count,
  coalesce(txt.states,'{}'::jsonb) AS text_states,
  coalesce(jobs.spec_review,false) AS spec_review
FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
LEFT JOIN LATERAL (SELECT part_id,updated_at FROM content.active_generated_copies WHERE part_id=p.id) g ON true
LEFT JOIN LATERAL (SELECT count(*)::int AS total,max(greatest(s.recorded_at,s.reviewed_at)) AS last_at
    FROM evidence.part_sources s WHERE s.part_id=p.id) ev ON true
LEFT JOIN LATERAL (
  SELECT max(greatest(d.updated_at,d.reviewed_at)) last_at,count(*) FILTER (WHERE reviewed_at IS NULL) AS drafts,
    bool_or(d.stale) stale,
    jsonb_object_agg(d.language,CASE WHEN d.stale THEN 'stale' WHEN reviewed_at IS NULL THEN 'draft' ELSE 'ready' END) AS states,
    count(*) FILTER(WHERE reviewed_at IS NOT NULL AND NOT d.stale)=2 AS ready,
    bool_or(language='ru' AND reviewed_at IS NOT NULL AND NOT d.stale) ru,
    bool_or(language='uk' AND reviewed_at IS NOT NULL AND NOT d.stale) uk
  FROM (SELECT t.language,t.updated_at,t.reviewed_at,(
    (t.language='uk' AND t.translated_from IS NOT NULL AND t.translated_from IS DISTINCT FROM
      (SELECT revision FROM content.part_texts WHERE part_id=t.part_id AND language='ru'))
    OR EXISTS(SELECT FROM content.text_sources l JOIN evidence.part_sources s ON s.id=l.source_id
      WHERE l.part_id=t.part_id AND l.language=t.language AND (s.revision<>l.source_revision OR
      s.decision='rejected' OR (t.reviewed_at IS NOT NULL AND s.decision<>'accepted') OR s.brand_id<>p.brand_id
      OR catalog.strict_key(s.number)<>n.strict_key OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name)))
    OR (t.reviewed_at IS NOT NULL AND NOT content.copy_safe(t.name,t.aliases,t.short_description,t.description))) AS stale
    FROM content.part_texts t WHERE t.part_id=p.id AND t.language IN ('ru','uk') AND g.part_id IS NULL
    UNION ALL SELECT l.language,g.updated_at,g.updated_at,false FROM (VALUES('ru'),('uk')) l(language)
    WHERE g.part_id IS NOT NULL) d
) txt ON true
LEFT JOIN LATERAL (
  SELECT sum(quantity)::int AS total,max(started_at) last_at,
    bool_or(status='running' AND (dispatched_at IS NULL OR dispatched_at>now()-interval '5 minutes')) active,
    bool_or(status='failed' OR (status='running' AND dispatched_at<=now()-interval '5 minutes')) failed,
    bool_or(block='specifications' AND status='completed' AND dismissed_at IS NULL AND seen_at IS NULL) AS spec_review,
    bool_or(status='completed' AND dismissed_at IS NULL AND seen_at IS NULL AND
      (block='specifications' OR (block='text' AND NOT EXISTS(SELECT FROM content.part_texts t WHERE t.part_id=p.id AND t.language=r.language
        AND t.updated_at>=r.finished_at) AND g.part_id IS NULL) OR
       (block='classification' AND NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id
        AND a.type_id IS NOT NULL AND a.updated_at>=r.finished_at)))) AS proposal
  FROM (SELECT DISTINCT ON (block) block,status,started_at,finished_at,dismissed_at,seen_at,dispatched_at,language,
    count(*) OVER(PARTITION BY block) quantity
    FROM enrichment.runs WHERE part_id=p.id AND brand_id=p.brand_id
    AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
    ORDER BY block,started_at DESC,id DESC) r
) jobs ON true;
