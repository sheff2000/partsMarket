import type pg from 'pg';

type Scope={make?:string;model?:string;car?:string};

// Start at an indexed candidate pair. Both keys are window partition keys in
// checked_claims. Keep the lateral boundary so unrelated claims aren't sorted.
// Only active_links decides whether evidence is current and conflict-free.
const activePair=`JOIN LATERAL (
  SELECT a.certainty FROM fitment.active_links a
  WHERE a.part_id=l.part_id AND a.model_year=d.model_year AND a.vehicle_id=d.id
  LIMIT 1
) active ON true`;

export async function vehicleDirectory(c:pg.PoolClient) {
  return (await c.query(`SELECT d.id,d.make_id,d.make,d.model_id,d.model,d.model_year AS year
    FROM vehicles.directory d WHERE EXISTS (
      SELECT FROM fitment.part_links l JOIN catalog.public_parts p ON p.id=l.part_id ${activePair} WHERE l.vehicle_id=d.id
    ) ORDER BY d.make,d.model,d.model_year DESC`)).rows;
}

export async function vehicleMatches(c:pg.PoolClient,scope:Scope) {
  const id=scope.car??scope.model??scope.make;
  if(!id) return null;
  const column=scope.car?'id':scope.model?'model_id':'make_id';
  // A match for one year or trim does not establish compatibility across a range.
  const {rows}=await c.query<{part_id:string;certainty:string}>(`SELECT l.part_id,
      ${scope.car?'min(active.certainty)':"'check'::text"} AS certainty
    FROM vehicles.directory d JOIN fitment.part_links l ON l.vehicle_id=d.id
    JOIN catalog.public_parts p ON p.id=l.part_id
    ${activePair} WHERE d.${column}=$1 GROUP BY l.part_id`,[id]);
  return new Map(rows.map(r=>[r.part_id,r.certainty]));
}
