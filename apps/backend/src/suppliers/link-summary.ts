import type pg from 'pg';

export type LinkSummary = { link_count: number; linked_sources_count: number; linked_suppliers_count: number; eligible_link_count: number };
const empty: LinkSummary = { link_count: 0, linked_sources_count: 0, linked_suppliers_count: 0, eligible_link_count: 0 };

/** Batch only the requested catalog page; counts include disabled sources. */
export async function partLinkSummaries(c: pg.PoolClient, ids: string[]): Promise<Map<string, LinkSummary>> {
  const result = new Map(ids.map(id => [id, { ...empty }]));
  if (!ids.length) return result;
  const rows = (await c.query(`SELECT l.part_id,count(*)::int AS link_count,
    count(DISTINCT d.source_id)::int AS linked_sources_count,
    count(DISTINCT s.supplier_id)::int AS linked_suppliers_count,
    count(*) FILTER(WHERE d.active AND state.blocked_by IS NULL)::int AS eligible_link_count
    FROM supply.part_links l JOIN supply.draft_rows d ON d.id=l.draft_row_id
    JOIN supply.sources s ON s.id=d.source_id JOIN supply.source_state state ON state.id=s.id
    WHERE l.part_id=ANY($1::uuid[]) GROUP BY l.part_id`, [ids])).rows;
  for (const { part_id, ...summary } of rows) result.set(part_id, summary as LinkSummary);
  return result;
}
