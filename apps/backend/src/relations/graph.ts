import type pg from 'pg';
import type { Fail } from '../catalog/routes.js';

export async function checkDirection(c:pg.PoolClient,fail:Fail,from:string,to:string,original:boolean,except?:string) {
  // UNION visits each reachable part once, including when several sources describe the same edge.
  // Include stale confirmations here. Restoring an old article number must not reintroduce a cycle.
  const cycle=await c.query(`WITH RECURSIVE edges AS (
    SELECT id,CASE kind WHEN 'replaces' THEN target_id ELSE part_id END AS origin,
      CASE kind WHEN 'replaces' THEN part_id ELSE target_id END AS destination
    FROM relations.claims WHERE target_id IS NOT NULL AND decision='confirmed' AND ${original?"kind='original'":"kind IN ('replaced_by','replaces')"}
  ), reachable(id) AS (
    SELECT $1::uuid UNION SELECT e.destination FROM reachable r JOIN edges e ON e.origin=r.id
    WHERE e.id IS DISTINCT FROM $3::uuid
  ) SELECT FROM reachable WHERE id=$2 LIMIT 1`,[to,from,except]);
  if(cycle.rowCount) fail(409,original?'Связь замыкает цепочку оригиналов. Сверьте роли деталей и прежние связи.':'Замена замыкает цепочку. Сверьте направление, включая устаревшие связи.');
}
