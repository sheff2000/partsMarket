import type pg from 'pg';

export type RetailOffer = {
  price_uah: string | null;
  availability: 'unknown' | 'out_of_stock' | 'low' | 'in_stock';
};

/** Stable public projection. Keep supplier data and decimal arithmetic inside SQL. */
export async function retailOffers(c:pg.PoolClient,partIds:string[]):Promise<Map<string,RetailOffer>> {
  if(!partIds.length) return new Map();
  const result=await c.query<RetailOffer & {part_id:string}>(`
    WITH offers AS (
      SELECT l.part_id, d.stock, s.stock_semantics,
        CASE WHEN d.rrp>0 AND d.rrp<'Infinity'::numeric THEN
          d.rrp * CASE WHEN d.currency='UAH' THEN 1 ELSE rate.uah_per_unit END
        END AS amount
      FROM supply.part_links l
      JOIN supply.eligible_draft_rows d ON d.id=l.draft_row_id
      JOIN supply.sources s ON s.id=d.source_id
      LEFT JOIN configuration.exchange_rates rate ON rate.currency=d.currency
      WHERE l.part_id=ANY($1::uuid[])
    ), totals AS (
      SELECT part_id,round(min(amount) FILTER (WHERE amount>=0.005),2)::text AS price_uah,
        max(stock) FILTER (WHERE stock_semantics='reported' AND stock<'Infinity'::numeric) AS reported,
        bool_and(stock IS NOT DISTINCT FROM 0) AS all_zero
      FROM offers GROUP BY part_id
    )
    SELECT id AS part_id,price_uah,
      CASE WHEN reported>=3 THEN 'in_stock'
           WHEN reported>0 THEN 'low'
           WHEN all_zero THEN 'out_of_stock'
           ELSE 'unknown' END AS availability
    FROM unnest($1::uuid[]) AS parts(id) LEFT JOIN totals ON totals.part_id=parts.id
  `,[partIds]);
  return new Map(result.rows.map(({part_id,price_uah,availability})=>[part_id,{price_uah,availability}]));
}

export async function previewPriceUah(c:pg.PoolClient,partId:string):Promise<string|null> {
  return (await retailOffers(c,[partId])).get(partId)!.price_uah;
}
