import { createHash } from 'node:crypto';
import type pg from 'pg';
import { evidenceOfRole, relationCopy, supported } from './evidence.js';
import { relationScope } from './claims.js';
import { legacyScopeCandidate, splitLegacyScope, supportsScope, type RelationScope, type ScopeEvidence } from './scope.js';

export const relationRule='relations-v3';
type Copy={ru:string;uk:string};

export type RelationAssessment={
  id:string;part_id:string;run_id:string|null;actor_id:string|null;outcome:'ready'|'review'|'none';
  reasons:string[];kind:string;brand:string;number:string;name:string;
  owner_brand:string;owner_number:string;owner_name:string;target_name:string|null;
  scope:RelationScope|null;scope_origin:'structured'|'legacy'|null;
  conditions:string;raw_conditions:string;condition:string;quantity:number|null;raw_reason:string;guidance:unknown;
  source_id:string;source_url:string;source_name:string;source_findings:string;source_origin:string|null;
  page_exact:boolean;decision:string;run_status:string|null;latest_run:boolean;seen:boolean;dismissed:boolean;stale:boolean;opposed:boolean;
  automated_proposal:boolean;
  target_id:string|null;target_brand_id:string|null;target_primary:string|null;
  copy:Copy|null;revision:string;source_revision:string;token:string;
};
type Row={
  id:string;part_id:string;run_id:string|null;started_by:string|null;origin:string|null;
  kind:string;brand:string;number:string;name:string;owner_brand:string;owner_number:string;owner_name:string;target_name:string|null;
  source_id:string;url:string;source_name:string;
  decision:string;revision:string;source_revision:string;current_revision:string;
  reason:string;conditions:string;quantity:number|null;guidance:unknown;
  matched_id:string|null;matched_brand_id:string|null;matched_primary:string|null;
  target_id:string|null;target_brand_id:string|null;target_primary:string|null;
  owner_key:string;other_key:string;directed_kind:string|null;edge_from:string;edge_to:string;
  stale:boolean;opposed:boolean;related_protected:boolean;linked_duplicate:boolean;
  dismissed:boolean;seen:boolean;latest_run:boolean;run_status:string|null;identity:boolean;incomplete:boolean;
  page_exact:boolean;page_number:string|null;source_origin:string|null;findings:string|null;proposal_key:string|null;same_brand:boolean;
};
const hash=(items:unknown)=>createHash('sha256').update(JSON.stringify(items)).digest('hex');

export function assessRelation(row:Row):RelationAssessment {
  const reasons:string[]=[];
  const linked=row.decision==='confirmed' && row.target_id!==null;
  const item:RelationAssessment={
    id:row.id,part_id:row.part_id,run_id:row.run_id,actor_id:row.started_by,
    outcome:'review',reasons,kind:row.kind,brand:row.brand,number:row.number,name:row.name,
    owner_brand:row.owner_brand,owner_number:row.owner_number,owner_name:row.owner_name,target_name:row.target_name,
    scope:null,scope_origin:null,conditions:row.conditions,condition:row.conditions,raw_conditions:row.conditions,
    quantity:row.quantity,raw_reason:row.reason,guidance:row.guidance,
    source_id:row.source_id,source_url:row.url,source_name:row.source_name,source_findings:row.findings??'',source_origin:row.source_origin,
    page_exact:row.page_exact,decision:row.decision,run_status:row.run_status,latest_run:row.latest_run,seen:row.seen,dismissed:row.dismissed,stale:row.stale,opposed:row.opposed,
    automated_proposal:!!row.run_id && !!row.proposal_key,
    target_id:linked?row.target_id:row.matched_id,
    target_brand_id:linked?row.target_brand_id:row.matched_id?row.matched_brand_id:null,
    target_primary:linked?row.target_primary:row.matched_primary,copy:null,revision:row.revision,
    source_revision:row.source_revision,token:'',
  };
  const finish=()=>{
    item.token=hash([relationRule,row,item]);return item;
  };
  const evidence:ScopeEvidence={ownerBrand:row.owner_brand,reason:row.reason,findings:row.findings??''};
  const rawScope=row.guidance && typeof row.guidance==='object' && 'scope' in row.guidance?row.guidance.scope:undefined;
  const supplied=rawScope===undefined?null:relationScope.safeParse(rawScope);
  if(supplied?.success && Object.values(supplied.data).some(Boolean)) {
    item.scope=supplied.data;
    item.scope_origin='structured';
  } else if(rawScope===undefined) {
    const legacy=splitLegacyScope(row.conditions,evidence);
    if(legacy) {
      item.scope=legacy.scope;
      item.scope_origin='legacy';
      item.conditions=legacy.conditions;
      item.condition=legacy.conditions;
    }
  }
  if(row.decision!=='pending') {item.outcome='none';return finish();}
  if(row.revision!=='1'||!row.run_id||!row.proposal_key||row.related_protected || row.seen || row.dismissed || !row.latest_run) reasons.push('protected');
  if(row.stale||!row.identity) reasons.push('stale');

  if(row.opposed || row.owner_key===row.other_key) reasons.push('conflict');
  if(row.run_status!=='completed'||row.incomplete) reasons.push('incomplete');
  if(!supported(row.kind)) reasons.push('role');
  if(row.quantity!==null) reasons.push('quantity');
  if(!row.page_exact) reasons.push('identity');
  if(!evidenceOfRole({kind:row.kind,reason:row.reason,findings:row.findings??'',target_number:row.number,
    owner_number:row.owner_number,page_number:row.page_exact?row.page_number??undefined:undefined,
    source_origin:row.source_origin??'',sameBrand:row.same_brand,guidance:row.guidance})) reasons.push('evidence');
  const badScope=!!(supplied && !supplied.success) || !!(item.scope && !supportsScope(item.scope,evidence))
    || rawScope===undefined && !item.scope && legacyScopeCandidate(row.conditions);
  item.copy=badScope?null:relationCopy(row.kind,item.conditions,item.scope,evidence);
  if(badScope) reasons.push('scope');
  else if(!item.copy) reasons.push('conditions');
  if(!reasons.length) item.outcome='ready';
  return finish();
}

const observations=`WITH evidence AS MATERIALIZED (
  SELECT observed.id,observed.part_id,observed.brand_id,observed.brand,observed.number,observed.started_by,observed.origin,
    observed.status,observed.seen_at,observed.dismissed_at,
    NOT EXISTS(SELECT FROM enrichment.runs newer WHERE newer.part_id=observed.part_id AND newer.block='relations'
      AND (newer.started_at,newer.id)>(observed.started_at,observed.id)) AS latest_run,
    coalesce(observed.result->>'relations_incomplete'='true',false) AS incomplete, observed.result->'sources' AS sources
  FROM enrichment.runs observed WHERE observed.part_id=ANY($1::uuid[]) AND observed.block='relations'
)
SELECT r.*,b.guidance,q.id AS run_id,q.started_by,q.origin,q.status AS run_status,
  q.dismissed_at IS NOT NULL AS dismissed,q.seen_at IS NOT NULL AS seen,coalesce(q.latest_run,false) AS latest_run,
  target.name AS target_name,coalesce(q.incomplete,false) AS incomplete,
  coalesce(q.brand_id=p.brand_id AND catalog.strict_key(q.brand)=catalog.strict_key(r.owner_brand)
    AND catalog.strict_key(q.number)=catalog.strict_key(r.owner_number),false) AS identity,
  coalesce(catalog.strict_key(src.item->>'brand')=catalog.strict_key(r.owner_brand) AND EXISTS (
    SELECT FROM catalog.part_numbers pn WHERE pn.part_id=r.part_id AND pn.strict_key=catalog.strict_key(src.item->>'number')
  ),false) AS page_exact,
  src.item->>'origin' AS source_origin,src.item->>'findings' AS findings,src.item->>'number' AS page_number,
  catalog.strict_key(r.owner_brand)=catalog.strict_key(r.brand) AS same_brand,
  EXISTS(SELECT FROM relations.resolved_claims x WHERE x.id<>r.id
    AND ((x.owner_key=r.owner_key AND x.other_key=r.other_key) OR
         (x.owner_key=r.other_key AND x.other_key=r.owner_key))
    AND (x.kind=r.kind OR (x.directed_kind=r.directed_kind AND x.directed_kind IS NOT NULL))
    AND (x.decision='rejected' OR (x.decision='pending' AND (x.stale OR x.revision<>1))
      OR (x.decision='confirmed' AND (x.conditions IS DISTINCT FROM r.conditions OR x.quantity IS DISTINCT FROM r.quantity)))) AS related_protected,
  EXISTS(SELECT FROM relations.active_claims x JOIN relations.claims original ON original.id=x.id WHERE x.id<>r.id
    AND (x.kind=r.kind AND x.owner_key=r.owner_key AND x.other_key=r.other_key OR
         (r.kind IN ('pair','same_assembly','alternative') AND x.kind=r.kind AND x.owner_key=r.other_key AND x.other_key=r.owner_key) OR
         (x.directed_kind IS NOT NULL AND x.directed_kind=r.directed_kind AND x.edge_from=r.edge_from AND x.edge_to=r.edge_to))
    AND x.conditions=r.conditions AND x.quantity IS NOT DISTINCT FROM r.quantity
    AND original.guidance->'scope' IS NOT DISTINCT FROM b.guidance->'scope') AS linked_duplicate
FROM relations.resolved_claims r JOIN relations.claims b ON b.id=r.id
JOIN catalog.parts p ON p.id=r.part_id
LEFT JOIN catalog.parts target ON target.id=coalesce(r.target_id,r.matched_id)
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
