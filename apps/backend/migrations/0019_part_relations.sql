ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check;
ALTER TABLE enrichment.runs ADD CHECK(block IN ('classification','text','translation','specifications','media','fitment','relations'));
CREATE SCHEMA relations;

-- One statement about one other part from one page. Keep the original orientation for editing.
CREATE TABLE relations.claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  part_id uuid NOT NULL REFERENCES catalog.parts(id),
  source_id uuid NOT NULL,
  FOREIGN KEY(part_id,source_id) REFERENCES evidence.part_sources(part_id,id),
  source_revision bigint NOT NULL CHECK(source_revision>0),
  run_id uuid REFERENCES enrichment.runs(id),
  proposal_key text,
  UNIQUE(part_id,source_id,proposal_key),
  kind text NOT NULL CHECK(kind IN ('replaced_by','replaces','alternative','pair','hardware','required_with',
    'optional_with','same_assembly','service_kit','repair_related')),
  brand text NOT NULL CHECK(length(catalog.strict_key(brand))>0 AND length(brand)<=200),
  number text NOT NULL CHECK(length(catalog.strict_key(number))>0 AND length(number)<=200),
  name text NOT NULL CHECK(length(name)<=500),
  conditions text NOT NULL CHECK(length(conditions)<=1200),
  reason text NOT NULL CHECK(length(reason)<=1000),
  quantity int CHECK(quantity BETWEEN 1 AND 10000),
  decision text NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','confirmed','rejected')),
  target_id uuid REFERENCES catalog.parts(id),
  target_brand_id uuid REFERENCES catalog.brands(id),
  target_primary text,
  CHECK((decision='confirmed')=(target_id IS NOT NULL) AND (target_id IS NULL)=(target_brand_id IS NULL)
    AND (target_id IS NULL)=(target_primary IS NULL) AND target_id<>part_id),
  CHECK(decision='pending' OR length(btrim(reason))>0),
  updated_by uuid NOT NULL REFERENCES staff.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE INDEX relation_targets ON relations.claims(target_id) WHERE target_id IS NOT NULL;
CREATE INDEX relation_drafts ON relations.claims(updated_by,updated_at DESC) WHERE decision='pending';
CREATE INDEX relation_replacements ON relations.claims(part_id,target_id)
  WHERE decision='confirmed' AND kind IN ('replaces','replaced_by');

CREATE VIEW relations.checked_claims AS
SELECT r.*,s.url,s.source_name,s.revision AS current_revision,b.name AS owner_brand,n.number AS owner_number,
  p.name AS owner_name,
  (r.source_revision<>s.revision OR s.decision='rejected' OR s.brand_id<>p.brand_id
    OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name) OR catalog.strict_key(s.number)<>n.strict_key
    OR (r.target_id IS NOT NULL AND (t.brand_id<>r.target_brand_id OR catalog.strict_key(tb.name)<>catalog.strict_key(r.brand)
      OR tn.strict_key<>catalog.strict_key(r.target_primary) OR NOT EXISTS (
        SELECT FROM catalog.part_numbers a WHERE a.part_id=r.target_id AND a.strict_key=catalog.strict_key(r.number)
      )))) AS stale
FROM relations.claims r JOIN evidence.part_sources s ON s.id=r.source_id
JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN catalog.parts t ON t.id=r.target_id LEFT JOIN catalog.brands tb ON tb.id=t.brand_id
LEFT JOIN catalog.part_numbers tn ON tn.id=t.primary_number_id;

-- Only explicit, checked manufacturer replacements belong to the directed graph.
CREATE VIEW relations.replacements AS
SELECT id,part_id,conditions,url,source_name,
  CASE kind WHEN 'replaces' THEN target_id ELSE part_id END AS older,
  CASE kind WHEN 'replaces' THEN part_id ELSE target_id END AS newer
FROM relations.checked_claims WHERE decision='confirmed' AND kind IN ('replaced_by','replaces') AND NOT stale;

ALTER VIEW enrichment.progress RENAME TO fitment_progress;
CREATE VIEW enrichment.progress AS
SELECT r.part_id,
  CASE WHEN r.state IN ('running','failed','stale') THEN r.state
    WHEN l.stale THEN 'stale' WHEN l.pending THEN 'review'
    WHEN r.state='empty' AND l.total>0 THEN 'done' ELSE r.state END AS state,
  r.has_draft OR l.pending AS has_draft,r.needs_review OR l.pending AS needs_review,r.texts_ready,
  r.stale OR l.stale AS stale,r.ru_ready,r.uk_ready,r.run_count,greatest(r.last_at,l.last_at) AS last_at,
  r.source_count,r.text_states,r.spec_review,r.spec_count,r.spec_draft,r.spec_stale,
  r.media_count,r.media_review,r.media_stale,r.tax_review,r.fitment_count,r.fitment_review,r.fitment_stale,
  l.total AS relation_count,l.pending AS relation_review,l.stale AS relation_stale
FROM enrichment.fitment_progress r LEFT JOIN LATERAL (
  SELECT count(*)::int total,coalesce(bool_or(stale),false) stale,coalesce(bool_or(decision='pending'),false) pending,
    max(updated_at) last_at FROM relations.checked_claims
  WHERE (part_id=r.part_id OR target_id=r.part_id) AND decision<>'rejected'
) l ON true;
