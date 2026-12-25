-- Comparison belongs to the last successfully applied source file, independently of stock reset.
ALTER TABLE supply.draft_rows
 ADD COLUMN import_change text NOT NULL DEFAULT 'untracked'
  CHECK (import_change IN ('untracked','new','missing','rejected','increased','decreased','unchanged','unknown')),
 ADD COLUMN previous_stock numeric(20,6) CHECK (previous_stock >= 0);

-- Rejected identities also participate in comparison; the older partial index excludes them.
CREATE INDEX import_rows_comparison ON supply.import_rows(run_id,identity) INCLUDE(error);

-- Reconstruct only complete, ordered histories. In particular, do not infer quantities
-- from today's potentially reset stock or from an incomplete historical staging table.
-- NULL reset policy predates the reset feature; only explicit TRUE resets quantities.
WITH history AS MATERIALIZED (
 SELECT i.id,i.source_id,i.published_at,i.reset_missing_stock,i.total_rows,
  count(r.row_number) AS staged_rows
 FROM supply.imports i LEFT JOIN supply.import_rows r ON r.run_id=i.id
 WHERE i.status='published'
 GROUP BY i.id
), reliable AS MATERIALIZED (
 SELECT s.id,s.last_import_id,latest.published_at AS latest_at,
  max(h.published_at) FILTER (WHERE h.id<>s.last_import_id AND h.reset_missing_stock) AS last_reset_at
 FROM supply.sources s JOIN history latest ON latest.id=s.last_import_id
 JOIN history h ON h.source_id=s.id
 GROUP BY s.id,latest.published_at
 HAVING bool_and(h.published_at IS NOT NULL AND h.total_rows>0 AND h.staged_rows=h.total_rows)
  AND count(DISTINCT h.published_at)=count(*)
  AND max(h.published_at)=latest.published_at
), prior AS MATERIALIZED (
 SELECT DISTINCT ON (d.id) d.id,h.published_at,(r.data->>'stock')::numeric AS stock
 FROM reliable s JOIN supply.draft_rows d ON d.source_id=s.id
 JOIN history h ON h.source_id=s.id AND h.published_at<s.latest_at
 JOIN supply.import_rows r ON r.run_id=h.id AND r.identity=d.identity AND r.error IS NULL
 ORDER BY d.id,h.published_at DESC
), current_rows AS MATERIALIZED (
 SELECT r.run_id,r.identity,bool_or(r.error IS NULL) AS accepted,
  max((CASE WHEN r.error IS NULL THEN r.data->>'stock' END)::numeric) AS stock
 FROM reliable s JOIN supply.import_rows r ON r.run_id=s.last_import_id
 GROUP BY r.run_id,r.identity
), evidence AS (
 SELECT d.id,cur.accepted,cur.identity AS incoming_identity,cur.stock AS incoming_stock,
  p.id IS NOT NULL AS existed,
  CASE WHEN s.last_reset_at>p.published_at THEN 0 ELSE p.stock END AS old_stock
 FROM reliable s JOIN supply.draft_rows d ON d.source_id=s.id
 LEFT JOIN prior p ON p.id=d.id
 LEFT JOIN current_rows cur ON cur.run_id=s.last_import_id AND cur.identity=d.identity
)
UPDATE supply.draft_rows d SET previous_stock=e.old_stock,
 import_change=CASE
  WHEN e.accepted AND NOT e.existed THEN 'new'
  WHEN NOT e.existed THEN 'untracked'
  WHEN e.incoming_identity IS NULL THEN 'missing'
  WHEN NOT e.accepted THEN 'rejected'
  WHEN e.old_stock IS NULL OR e.incoming_stock IS NULL THEN 'unknown'
  WHEN e.incoming_stock>e.old_stock THEN 'increased'
  WHEN e.incoming_stock<e.old_stock THEN 'decreased'
  ELSE 'unchanged' END
FROM evidence e WHERE e.id=d.id;

CREATE INDEX draft_purchase_price ON supply.draft_rows(source_id,purchase_price);
CREATE INDEX draft_stock ON supply.draft_rows(source_id,stock);
CREATE INDEX draft_import_change ON supply.draft_rows(source_id,import_change);
