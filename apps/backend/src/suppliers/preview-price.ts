import type pg from 'pg';

/** Compare only linked external-site prices. Keep decimal precision until the final UAH amount. */
export async function previewPriceUah(c:pg.PoolClient,partId:string):Promise<string|null> {
  const result=await c.query(`SELECT round(min(amount),2)::text AS price FROM (
    SELECT d.rrp * CASE WHEN d.currency='UAH' THEN 1 ELSE rate.uah_per_unit END AS amount
    FROM supply.part_links l
    JOIN supply.eligible_draft_rows d ON d.id=l.draft_row_id
    LEFT JOIN configuration.exchange_rates rate ON rate.currency=d.currency
    WHERE l.part_id=$1 AND d.rrp>0 AND d.rrp<'Infinity'::numeric
  ) prices WHERE amount>=0.005`,[partId]);
  return result.rows[0].price;
}
