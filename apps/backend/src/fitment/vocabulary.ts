import type pg from 'pg';
import { relatedParts } from '../taxonomy/peers.js';
import type { Claim } from './claims.js';

type Terms = {make:string; model:string; generations:string[]; markets:string[]; bodies:string[]; trims:string[]; engines:string[]};
type ModelTerms = Pick<Terms,'make'|'model'> & Partial<Terms>;
export type VehicleVocabulary = {models:ModelTerms[]; partial:boolean};

// Pass independent spelling lists, never a ready-made vehicle, year or part link.
export async function vehicleVocabulary(db:pg.Pool,partId:string,hints?:{type?:string;categories:string[]}) {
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
    SELECT coalesce(v.model_id,a.vehicle_id) AS model_id,max(c.priority) AS priority,count(DISTINCT c.part_id) AS uses
    FROM candidates c CROSS JOIN LATERAL (
      SELECT vehicle_id,certainty FROM fitment.active_links WHERE part_id=c.part_id
    ) a
    LEFT JOIN vehicles.scopes v ON v.id=a.vehicle_id
    WHERE c.part_id=$1 OR a.certainty='exact'
    GROUP BY coalesce(v.model_id,a.vehicle_id)
  ), ranked AS (
    SELECT m.id,m.make,m.model,k.uses,greatest(k.priority,
      CASE WHEN (length(m.model)>=3 OR t.brand=catalog.strict_key(m.make))
        AND strpos(t.title,' '||regexp_replace(lower(m.model),'[^[:alnum:]]+',' ','g')||' ')>0 THEN 3
        WHEN t.brand=catalog.strict_key(m.make)
          OR strpos(t.title,' '||catalog.strict_key(m.make)||' ')>0 THEN 0 END) AS priority
    FROM vehicles.models m CROSS JOIN target t LEFT JOIN known k ON k.model_id=m.id
  ), chosen AS (
    SELECT * FROM ranked WHERE priority IS NOT NULL
    ORDER BY priority DESC,uses DESC NULLS LAST,make,model LIMIT 65
  ), spellings AS (
    SELECT v.model_id,t.field,min(t.name) AS name
    FROM chosen m JOIN vehicles.scopes v ON v.model_id=m.id
    CROSS JOIN LATERAL (VALUES
      ('generations',catalog.strict_key(v.generation),v.generation),
      ('markets',vehicles.market_key(v.market),v.market),
      ('bodies',catalog.strict_key(v.body),v.body),
      ('trims',vehicles.trim_key(v.trim_name),v.trim_name)
    ) t(field,key,name)
    WHERE t.name<>'' GROUP BY v.model_id,t.field,t.key
    UNION ALL
    SELECT e.model_id,'engines',min(e.engine) FROM chosen m JOIN vehicles.year_engines e ON e.model_id=m.id
    GROUP BY e.model_id,catalog.strict_key(e.engine)
  )
  SELECT m.make,m.model,
    coalesce(array_agg(s.name ORDER BY s.name) FILTER(WHERE field='generations'),'{}') AS generations,
    coalesce(array_agg(s.name ORDER BY s.name) FILTER(WHERE field='markets'),'{}') AS markets,
    coalesce(array_agg(s.name ORDER BY s.name) FILTER(WHERE field='bodies'),'{}') AS bodies,
    coalesce(array_agg(s.name ORDER BY s.name) FILTER(WHERE field='trims'),'{}') AS trims,
    coalesce(array_agg(s.name ORDER BY s.name) FILTER(WHERE field='engines'),'{}') AS engines
  FROM chosen m LEFT JOIN spellings s ON s.model_id=m.id
  GROUP BY m.priority,m.uses,m.make,m.model
  ORDER BY m.priority DESC,m.uses DESC NULLS LAST,m.make,m.model`,[partId,hints?.type,hints?.categories??[]]);

  const models:VehicleVocabulary['models']=[];
  let remaining=9000,partial=rows.length>64;
  for(const {make,model,...groups} of rows.slice(0,64)) {
    const item:ModelTerms={make,model};
    for(const field of ['generations','markets','bodies','trims','engines'] as const) {
      const names=groups[field];
      if(names.length>16) partial=true;
      if(names.length) item[field]=names.slice(0,16);
    }
    const entry=JSON.stringify(item).length+1<=remaining ? item : {make,model};
    if(entry!==item) partial=true;
    const size=JSON.stringify(entry).length+1;
    if(size<=remaining) {models.push(entry);remaining-=size;}
  }
  return {models,partial};
}

type Lead=Claim & {source_url:string};
type Match=Pick<Claim,'make'|'model'|'market'|'generation'|'body'|'trim'> & {market_key:string;trim_key:string};

// Resolve against the live directory, including models outside the prompt. Match each
// supplied field independently. A missing field must stay missing even for a unique version.
export async function matchVehicles(db:pg.PoolClient,leads:Lead[]) {
  if(!leads.length) return [];
  const {rows}=await db.query<Match>(`SELECT coalesce(m.make,d.make) AS make,coalesce(m.model,d.model) AS model,
      coalesce(s.market,d.market) AS market,coalesce(s.trim_name,d.trim_name) AS trim,
      coalesce(s.generation,d.generation) AS generation,coalesce(s.body,d.body) AS body,
      vehicles.market_key(d.market) AS market_key,vehicles.trim_key(d.trim_name) AS trim_key
    FROM jsonb_to_recordset($1) d(i int,make text,model text,generation text,body text,market text,trim_name text)
    LEFT JOIN vehicles.models m ON catalog.strict_key(m.make)=catalog.strict_key(d.make)
      AND catalog.strict_key(m.model)=catalog.strict_key(d.model)
    LEFT JOIN LATERAL (
      SELECT min(v.market) FILTER(WHERE vehicles.market_key(v.market)=vehicles.market_key(d.market)) AS market,
        min(v.trim_name) FILTER(WHERE vehicles.trim_key(v.trim_name)=vehicles.trim_key(d.trim_name)) AS trim_name,
        min(v.generation) FILTER(WHERE catalog.strict_key(v.generation)=catalog.strict_key(d.generation)) AS generation,
        min(v.body) FILTER(WHERE catalog.strict_key(v.body)=catalog.strict_key(d.body)) AS body
      FROM vehicles.scopes v WHERE v.model_id=m.id
    ) s ON true ORDER BY d.i`,[JSON.stringify(leads.map(({make,model,generation,body,market,trim},i)=>
      ({i,make,model,generation,body,market,trim_name:trim})))]);
  return leads.map((lead,i)=>{
    const {market_key,trim_key,...names}=rows[i]!;
    return {lead:{...lead,...names},market_key,trim_key};
  });
}
