-- A presentation change must not invalidate diagram evidence or vehicle fitment.
ALTER TABLE media.items ADD COLUMN added_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN parent_callout text, ADD COLUMN recognition_run uuid REFERENCES enrichment.runs(id);
UPDATE media.items SET added_at=updated_at;
CREATE TABLE media.galleries (
  part_id uuid PRIMARY KEY REFERENCES catalog.parts(id),
  main_id uuid,
  FOREIGN KEY(part_id,main_id) REFERENCES media.items(part_id,id),
  display_order uuid[] NOT NULL,
  CHECK(main_id IS NULL OR main_id=ANY(display_order)),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE VIEW media.gallery_items AS
SELECT i.*, f.width,f.height,m.parent_callout,m.recognition_run,
  coalesce(i.id=g.main_id,false) AS is_main,
  row_number() OVER(PARTITION BY i.part_id ORDER BY array_position(g.display_order,i.id),
    m.added_at,i.id) AS display_index
FROM media.checked_items i JOIN media.items m ON i.id=m.id
LEFT JOIN media.files f ON f.digest=i.file_digest
LEFT JOIN media.galleries g ON g.part_id=i.part_id;

ALTER TABLE enrichment.runs DROP CONSTRAINT runs_block_check,
  ADD COLUMN diagram_id uuid,
  ADD FOREIGN KEY(part_id,diagram_id) REFERENCES media.items(part_id,id),
  ADD CHECK(block IN ('classification','text','translation','specifications','media','fitment','relations','locate')),
  ADD CHECK((block='locate')=(diagram_id IS NOT NULL) AND (block<>'locate' OR input_revision IS NOT NULL));
CREATE INDEX location_history ON enrichment.runs(diagram_id,started_at DESC) WHERE block='locate';

CREATE INDEX recognized_outline ON media.items(recognition_run) WHERE recognition_run IS NOT NULL;
CREATE VIEW media.pending_locations AS
SELECT i.part_id,i.id AS diagram_id,r.id AS run_id,r.started_by,r.finished_at
FROM media.checked_items i JOIN LATERAL (
  SELECT * FROM enrichment.runs WHERE diagram_id=i.id AND block='locate' AND input_revision=i.revision
  ORDER BY started_at DESC,id DESC LIMIT 1
) r ON true
WHERE NOT i.stale AND i.decision<>'rejected' AND r.status='completed' AND r.dismissed_at IS NULL
  AND r.result->>'region' IS NOT NULL AND NOT EXISTS(SELECT FROM media.items child WHERE child.recognition_run=r.id);

ALTER VIEW enrichment.progress RENAME TO relation_progress;
CREATE VIEW enrichment.progress AS
SELECT r.part_id,
  CASE WHEN l.last_at IS NOT NULL AND r.state NOT IN ('running','failed','stale') THEN 'review' ELSE r.state END AS state,
  r.has_draft OR l.last_at IS NOT NULL AS has_draft,r.needs_review OR l.last_at IS NOT NULL AS needs_review,
  r.texts_ready,r.stale,r.ru_ready,r.uk_ready,r.run_count,greatest(r.last_at,l.last_at) AS last_at,
  r.source_count,r.text_states,r.spec_review,r.spec_count,r.spec_draft,r.spec_stale,
  r.media_count,r.media_review OR l.last_at IS NOT NULL AS media_review,r.media_stale,r.tax_review,
  r.fitment_count,r.fitment_review,r.fitment_stale,r.relation_count,r.relation_review,r.relation_stale
FROM enrichment.relation_progress r LEFT JOIN LATERAL (
  SELECT max(finished_at) AS last_at FROM media.pending_locations WHERE part_id=r.part_id
) l ON true;
