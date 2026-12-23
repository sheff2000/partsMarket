import { createHash } from 'node:crypto';
import type pg from 'pg';
import { evidenceOfRole, relationCopy, supported } from './evidence.js';

export const relationRule='relations-v1';
type Copy={ru:string;uk:string};

export type RelationAssessment={
  id:string;part_id:string;run_id:string|null;actor_id:string|null;outcome:'ready'|'review'|'none';
  reasons:string[];kind:string;brand:string;number:string;
  owner_brand:string;owner_number:string;
  target_id:string|null;target_brand_id:string|null;target_primary:string|null;
  copy:Copy|null;revision:string;source_revision:string;token:string;
};
type Row={
  id:string;part_id:string;run_id:string|null;started_by:string|null;origin:string|null;
  kind:string;brand:string;number:string;owner_brand:string;owner_number:string;
  decision:string;revision:string;source_revision:string;current_revision:string;
  reason:string;conditions:string;quantity:number|null;guidance:unknown;
  matched_id:string|null;matched_brand_id:string|null;matched_primary:string|null;
  target_id:string|null;owner_key:string;other_key:string;directed_kind:string|null;edge_from:string;edge_to:string;
  stale:boolean;opposed:boolean;related_protected:boolean;linked_duplicate:boolean;
  dismissed:boolean;seen:boolean;run_status:string|null;identity:boolean;incomplete:boolean;
  page_exact:boolean;source_origin:string;findings:string;proposal_key:string|null;same_brand:boolean;
};
const hash=(items:unknown)=>createHash('sha256').update(JSON.stringify(items)).digest('hex');

export function assessRelation(row:Row):RelationAssessment {
  const reasons:string[]=[];
  const item:RelationAssessment={
    id:row.id,part_id:row.part_id,run_id:row.run_id,actor_id:row.started_by,
    outcome:'review',reasons,kind:row.kind,brand:row.brand,number:row.number,
    owner_brand:row.owner_brand,owner_number:row.owner_number,
    target_id:row.matched_id,target_brand_id:row.matched_id?row.matched_brand_id:null,
    target_primary:row.matched_primary,copy:null,revision:row.revision,
    source_revision:row.source_revision,token:'',
  };
  const finish=()=>{
    item.token=hash([relationRule,row,item]);return item;
  };
  if(row.decision!=='pending') {item.outcome='none';return finish();}
  if(row.revision!=='1'||!row.run_id||!row.proposal_key||row.related_protected || row.seen || row.dismissed) reasons.push('protected');
  if(row.stale||!row.identity) reasons.push('stale');

  if(row.opposed || row.owner_key===row.other_key) reasons.push('conflict');
  if(row.run_status!=='completed'||row.incomplete) reasons.push('incomplete');
  if(!supported(row.kind)) reasons.push('role');
  if(row.quantity!==null) reasons.push('quantity');
  if(!row.page_exact) reasons.push('identity');
  if(!evidenceOfRole({kind:row.kind,reason:row.reason,findings:row.findings??'',target_number:row.number,
    source_origin:row.source_origin,sameBrand:row.same_brand,guidance:row.guidance})) reasons.push('evidence');
  item.copy=relationCopy(row.kind,row.conditions);
  if(!item.copy) reasons.push('conditions');
  if(!reasons.length) item.outcome='ready';
  return finish();
}

const observations=`WITH evidence AS MATERIALIZED (
  SELECT id,part_id,brand_id,brand,number,started_by,origin,status,seen_at,dismissed_at,
    coalesce(result->>'relations_incomplete'='true',false) AS incomplete, result->'sources' AS sources
  FROM enrichment.runs WHERE part_id=ANY($1::uuid[]) AND block='relations'
)
SELECT r.*,b.guidance,q.id AS run_id,q.started_by,q.origin,q.status AS run_status,
  q.dismissed_at IS NOT NULL AS dismissed,q.seen_at IS NOT NULL AS seen,
  coalesce(q.incomplete,false) AS incomplete,
  coalesce(q.brand_id=p.brand_id AND catalog.strict_key(q.brand)=catalog.strict_key(r.owner_brand)
    AND catalog.strict_key(q.number)=catalog.strict_key(r.owner_number),false) AS identity,
  coalesce(catalog.strict_key(src.item->>'brand')=catalog.strict_key(r.owner_brand) AND EXISTS (
    SELECT FROM catalog.part_numbers pn WHERE pn.part_id=r.part_id AND pn.strict_key=catalog.strict_key(src.item->>'number')
  ),false) AS page_exact,
  src.item->>'origin' AS source_origin,src.item->>'findings' AS findings,
  catalog.strict_key(r.owner_brand)=catalog.strict_key(r.brand) AS same_brand,
  EXISTS(SELECT FROM relations.resolved_claims x WHERE x.id<>r.id
    AND ((x.owner_key=r.owner_key AND x.other_key=r.other_key) OR
         (x.owner_key=r.other_key AND x.other_key=r.owner_key))
    AND (x.kind=r.kind OR (x.directed_kind=r.directed_kind AND x.directed_kind IS NOT NULL))
    AND (x.decision='rejected' OR (x.decision='pending' AND (x.stale OR x.revision<>1))
      OR (x.decision='confirmed' AND (x.conditions IS DISTINCT FROM r.conditions OR x.quantity IS DISTINCT FROM r.quantity)))) AS related_protected,
  EXISTS(SELECT FROM relations.active_claims x WHERE x.id<>r.id
    AND (x.kind=r.kind AND x.owner_key=r.owner_key AND x.other_key=r.other_key OR
         (r.kind IN ('pair','same_assembly','alternative') AND x.kind=r.kind AND x.owner_key=r.other_key AND x.other_key=r.owner_key) OR
         (x.directed_kind IS NOT NULL AND x.directed_kind=r.directed_kind AND x.edge_from=r.edge_from AND x.edge_to=r.edge_to))
    AND x.conditions=r.conditions AND x.quantity IS NOT DISTINCT FROM r.quantity) AS linked_duplicate
FROM relations.resolved_claims r JOIN relations.claims b ON b.id=r.id
JOIN catalog.parts p ON p.id=r.part_id
LEFT JOIN evidence q ON q.id=r.run_id
LEFT JOIN LATERAL (
  SELECT item FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q.sources)='array' THEN q.sources ELSE '[]'::jsonb END) item
  WHERE item->>'url'=r.url LIMIT 1
) src ON true
WHERE r.part_id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR r.run_id=$2)
ORDER BY r.part_id,r.id`;

export async function assessRelations(c:pg.PoolClient,parts:string[],runId?:string) {
  const rows=(await c.query<Row>(observations,[parts,runId??null])).rows;
  const items=rows.map(assessRelation);
  const summary={parts:parts.length,ready:0,review:0,none:0,linked:0,references:0};
  for(const item of items) {
    summary[item.outcome]++;
    if(item.outcome==='ready') {
      if(item.target_id) summary.linked++;
      else summary.references++;
    }
  }
  return {rule:relationRule,token:hash([relationRule,parts,items]),summary,items};
}
