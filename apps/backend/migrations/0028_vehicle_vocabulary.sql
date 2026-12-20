-- Keep the dispatch index independent of future prompt revisions.
DROP INDEX enrichment.research_queue;
CREATE INDEX research_queue ON enrichment.runs(started_at,id)
  WHERE status='running' AND dispatched_at IS NULL;
CREATE INDEX fitment_links_by_part ON fitment.part_links(part_id,vehicle_id);
