import type pg from 'pg';

// Match enrichment.research_progress, independently of pagination of the operator's history.
export async function latestFailures(c:pg.PoolClient, ids:string[]) {
  const failures=new Map<string,pg.QueryResultRow[]>();
  if(!ids.length) return failures;
  const {rows}=await c.query(`WITH latest AS (
    SELECT DISTINCT ON (r.part_id,r.block) r.id,r.part_id,r.block,r.model,r.status,r.error,
      r.started_at,r.finished_at,r.dispatched_at
    FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE r.part_id=ANY($1::uuid[]) AND r.brand_id=p.brand_id
      AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
    ORDER BY r.part_id,r.block,r.started_at DESC,r.id DESC
  ) SELECT part_id,block,model,coalesce(finished_at,started_at) AS occurred_at,
    CASE WHEN status='running' THEN 'Время ожидания истекло.'
      ELSE coalesce(nullif(error,''),'Причина сбоя не записана.') END AS error
    FROM latest WHERE status='failed' OR (status='running' AND enrichment.run_expired(id,dispatched_at))
    ORDER BY occurred_at DESC,block`,[ids]);
  for(const {part_id,...failure} of rows) {
    const items=failures.get(part_id)??[];
    items.push(failure);
    failures.set(part_id,items);
  }
  return failures;
}
