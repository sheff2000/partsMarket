import type pg from 'pg';
import { relatedParts } from '../taxonomy/peers.js';

type Terms={make:string;model:string;make_aliases?:string[];model_aliases?:string[]};
export type VehicleVocabulary={models:Terms[];partial:boolean};

// Pass independent spelling lists, never a ready-made vehicle, year or part link.
export async function vehicleVocabulary(db:pg.Pool|pg.PoolClient,partId:string,hints?:{type?:string;categories:string[]}) {
  const {rows}=await db.query<Terms>(`${relatedParts}, target AS (
    SELECT p.brand_id,catalog.strict_key(b.name) AS brand,
      ' '||regexp_replace(lower(p.name),'[^[:alnum:]]+',' ','g')||' ' AS title
    FROM catalog.parts p JOIN catalog.brands b ON p.brand_id=b.id WHERE p.id=$1
  ), candidates AS (
    SELECT $1::uuid AS part_id,4 AS priority
    UNION ALL
    SELECT p.id,CASE WHEN peers.by_type THEN 2 ELSE 1 END
    FROM peers JOIN catalog.parts p ON p.id=peers.part_id JOIN target t ON t.brand_id=p.brand_id
  ), known AS (
    SELECT v.model_id AS model_id,max(c.priority) AS priority,count(DISTINCT c.part_id) AS uses
    FROM candidates c CROSS JOIN LATERAL (
      SELECT vehicle_id,certainty FROM fitment.active_links WHERE part_id=c.part_id
    ) a
    JOIN vehicles.directory v ON v.id=a.vehicle_id
    GROUP BY v.model_id
  ), ranked AS (
    SELECT m.id,m.make_id,m.make,m.model,k.uses,greatest(k.priority,
      CASE WHEN (length(m.model)>=3 OR t.brand=catalog.strict_key(m.make))
        AND strpos(t.title,' '||regexp_replace(lower(m.model),'[^[:alnum:]]+',' ','g')||' ')>0 THEN 3
        WHEN t.brand=catalog.strict_key(m.make)
          OR strpos(t.title,' '||catalog.strict_key(m.make)||' ')>0 THEN 0 END) AS priority
    FROM (SELECT DISTINCT model_id AS id,make,model,make_id FROM vehicles.directory) m CROSS JOIN target t LEFT JOIN known k ON k.model_id=m.id
  ), chosen AS (
    SELECT * FROM ranked WHERE priority IS NOT NULL
    ORDER BY priority DESC,uses DESC NULLS LAST,make,model LIMIT 65
  )
  SELECT make,model,
    ARRAY(SELECT name FROM vehicles.make_names WHERE make_id=m.make_id AND name<>m.make ORDER BY name LIMIT 8) make_aliases,
    ARRAY(SELECT name FROM vehicles.model_names WHERE model_id=m.id AND name<>m.model ORDER BY name LIMIT 8) model_aliases
  FROM chosen m ORDER BY priority DESC,uses DESC NULLS LAST,make,model`,[partId,hints?.type,hints?.categories??[]]);
  const models:Terms[]=[];
  let size=0;
  for(const row of rows) {
    size+=JSON.stringify(row).length;
    if(size>9000 || models.length>=64) break;
    models.push(row);
  }
  return {models,partial:models.length<rows.length};
}
