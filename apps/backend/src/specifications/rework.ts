import type pg from 'pg';
import { z } from 'zod';
import { assessParts, definitions, typeTerms } from './report.js';
import { deletedNamesForType, deletedParameterNames, deletedTypeTerms, matchParameter, termKey } from './vocabulary.js';

const id=z.uuid().transform(s=>s.toLowerCase());
export const ids=z.array(id).min(1).max(100).refine(a=>a.length===new Set(a).size);
export const reworkQuery=z.strictObject({
  type_id:id,parts:ids.optional(),parameter_ids:ids.optional(),
  after:id.optional(),limit:z.int().min(1).max(100).optional(),
});
type Query=z.infer<typeof reworkQuery>;
type Assessment=Awaited<ReturnType<typeof assessParts>>[number];
type Item=Assessment['items'][number];

export async function reworkTypes(c:pg.PoolClient) {
  const hasTerms=(await c.query("SELECT to_regclass('specs.current_terms') IS NOT NULL AS ready")).rows[0].ready;
  return (await c.query(`WITH processed AS (
    SELECT a.type_id,a.part_id FROM taxonomy.part_type_assignments a
    WHERE a.type_id IS NOT NULL AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=a.part_id AND d.deferred_at IS NOT NULL)
      AND (EXISTS (SELECT FROM specs.part_values WHERE part_id=a.part_id)
      OR EXISTS (SELECT FROM enrichment.runs WHERE part_id=a.part_id AND block='specifications' AND status='completed'))
  ), fields AS (
    SELECT t.type_id,t.parameter_id FROM specs.type_parameters t JOIN specs.active_parameters f ON f.id=t.parameter_id
    WHERE NOT f.identification
  ), candidates AS (
    SELECT a.type_id,v.parameter_id FROM taxonomy.part_type_assignments a JOIN specs.checked_values v ON v.part_id=a.part_id
    WHERE a.type_id IS NOT NULL AND NOT v.stale AND v.state='known'
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=a.part_id AND d.deferred_at IS NOT NULL)
    ${hasTerms?'UNION SELECT type_id,parameter_id FROM specs.current_terms WHERE parameter_id IS NOT NULL':''}
  ), suggestions AS (
    SELECT c.type_id,count(DISTINCT c.parameter_id)::int AS total FROM candidates c JOIN specs.active_parameters f ON f.id=c.parameter_id
    WHERE NOT f.identification AND NOT EXISTS (SELECT FROM fields t WHERE t.type_id=c.type_id AND t.parameter_id=c.parameter_id)
    GROUP BY c.type_id
  )
  SELECT t.id,t.name,count(p.part_id)::int AS processed,
    count(p.part_id) FILTER (WHERE EXISTS (SELECT FROM fields f WHERE f.type_id=t.id AND NOT EXISTS
      (SELECT FROM specs.part_values v WHERE v.part_id=p.part_id AND v.parameter_id=f.parameter_id)))::int AS incomplete,
    coalesce(s.total,0) AS suggestions
  FROM taxonomy.part_types t LEFT JOIN processed p ON p.type_id=t.id LEFT JOIN suggestions s ON s.type_id=t.id
  GROUP BY t.id,s.total ORDER BY incomplete DESC,suggestions DESC,processed DESC,lower(t.name),t.id`)).rows;
}

function savedEvidence(item:Item) {
  return !item.current && item.parameter_id && item.reasons.length===1 && item.reasons[0]==='no_draft'
    && item.evidence.length>0 && item.evidence.every(s=>s?.original && s.id && s.identity==='exact');
}

function classify(a:Assessment|undefined,item:Item|undefined,history:'dismissed'|'earlier'|undefined) {
  if(history==='dismissed' || item?.outcome==='protected') return 'protected';
  if(a && !['open','empty','seen','dismissed'].includes(a.status)) return 'review';
  if(item) return savedEvidence(item)?'saved':'review';
  return history?'review':'research';
}

// An unfinished field is a missing row, never "unknown", "absent", "na" or
// a draft. Scan only previously processed parts. Pagination is by part so
// applying a manual edit to an earlier page cannot shift the next page.
export async function inspectRework(c:pg.PoolClient,q:Query) {
  const {type_id,parts,parameter_ids,after,limit=20}=q;
  const available=(await c.query(`SELECT f.id,f.name,f.kind,f.unit,f.options
    FROM specs.type_parameters t JOIN specs.active_parameters f ON f.id=t.parameter_id
    WHERE t.type_id=$1 AND NOT f.identification
    ORDER BY coalesce(t.sort_order,f.sort_order),f.name,f.id`,[type_id])).rows;
  const fields=parameter_ids?available.filter(f=>parameter_ids.includes(f.id)):available;
  const {rows}=await c.query(`SELECT p.id,b.name AS brand,n.number,
      ARRAY(SELECT v.parameter_id FROM specs.part_values v WHERE v.part_id=p.id) AS present
    FROM taxonomy.part_type_assignments t JOIN catalog.parts p ON p.id=t.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE t.type_id=$1 AND ($2::uuid[] IS NULL OR p.id=ANY($2)) AND ($3::uuid IS NULL OR p.id>$3)
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.id AND d.deferred_at IS NOT NULL)
      AND (EXISTS(SELECT FROM specs.part_values WHERE part_id=p.id)
        OR EXISTS(SELECT FROM enrichment.runs WHERE part_id=p.id AND block='specifications' AND status='completed'))
      AND EXISTS(SELECT FROM unnest($4::uuid[]) f(id) WHERE NOT EXISTS
        (SELECT FROM specs.part_values WHERE part_id=p.id AND parameter_id=f.id))
    ORDER BY p.id LIMIT $5`,[type_id,parts,after,fields.map(f=>f.id),limit+1]);
  const page=rows.slice(0,limit),selected=page.map(p=>p.id);
  const assessments=new Map((await assessParts(c,selected)).map(a=>[a.part_id,a]));
  // An older observation is a reason to check the card, not a fallback for
  // the last attempt. Preserve previous dismissals even after another run.
  const previous=await c.query(`SELECT DISTINCT r.part_id,a->>'parameter' AS label,r.dismissed_at IS NOT NULL AS dismissed
    FROM enrichment.runs r CROSS JOIN LATERAL jsonb_array_elements(CASE
      WHEN jsonb_typeof(r.result->'attributes')='array' THEN r.result->'attributes' ELSE '[]' END) a
    WHERE r.part_id=ANY($1) AND r.block='specifications' AND r.status='completed'
      AND r.id<>ALL($2::uuid[]) AND a->>'parameter' IS NOT NULL`,[selected,[...assessments.values()].map(a=>a.run_id)]);
  const history=new Map<string,'dismissed'|'earlier'>();
  if(previous.rowCount) {
    const parameters=await definitions(c);
    const terms=(await typeTerms(c,[type_id],parameters)).get(type_id);
    const deleted=deletedNamesForType(await deletedParameterNames(c),await deletedTypeTerms(c,[type_id]),type_id);
    for(const r of previous.rows) {
      if(deleted.has(termKey(r.label))) continue;
      const p=matchParameter(parameters,r.label)??terms?.get(termKey(r.label));
      if(!p) continue;
      const key=r.part_id+p.id;
      if(r.dismissed || !history.has(key)) history.set(key,r.dismissed?'dismissed':'earlier');
    }
  }
  const counts={research:0,saved:0,review:0,protected:0};
  const items=[],matches=[];
  const skipped=[];
  for(const p of page) {
    const a=assessments.get(p.id);
    const gaps=[];
    for(const f of fields) {
      if(p.present.includes(f.id)) continue;
      const item=a?.items.find(i=>i.parameter_id===f.id);
      const state=classify(a,item,history.get(p.id+f.id));
      counts[state]++;
      if(state==='saved' && a && item) {
        matches.push({part_id:p.id,brand:p.brand,number:p.number,parameter_id:f.id,name:f.name,unit:f.unit,
          part_revision:a.part_revision,brand_revision:a.brand_revision,run_id:a.run_id,batch_id:a.batch_id,
          claims:item.claims,sources:item.evidence,value_after:item.claims[0]!.value,
          public_before:false,public_after:false,evidence_level:'exact',skip:null});
      } else skipped.push({part_id:p.id,parameter_id:f.id,skip:state,reasons:item?.reasons??[]});
      if(state!=='protected') gaps.push({parameter_id:f.id,state});
    }
    if(gaps.length) items.push({id:p.id,brand:p.brand,number:p.number,gaps});
  }
  const result={type_id,fields,items,counts,next:rows.length>limit?page.at(-1)!.id:null};
  return {result,matches,skipped,available};
}

// Only names and counts reach the type editor. New raw labels still go
// through the terms review before they can become a shared definition.
export async function rework(c:pg.PoolClient,q:Query) {
  const {result,available}=await inspectRework(c,q);
  const hasTerms=(await c.query("SELECT to_regclass('specs.current_terms') IS NOT NULL AS ready")).rows[0].ready;
  const suggestions=(await c.query(`WITH candidates AS (
    SELECT f.id,count(*)::integer AS occurrences
    FROM taxonomy.part_type_assignments a JOIN specs.checked_values v ON v.part_id=a.part_id
    JOIN specs.active_parameters f ON f.id=v.parameter_id
    WHERE a.type_id=$1 AND NOT f.identification AND NOT v.stale AND v.state='known'
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=a.part_id AND d.deferred_at IS NOT NULL)
    GROUP BY f.id
  ), mapped AS (
    ${hasTerms?'SELECT DISTINCT parameter_id AS id FROM specs.current_terms WHERE type_id=$1 AND parameter_id IS NOT NULL':
      'SELECT NULL::uuid AS id WHERE false'}
  )
  SELECT f.id,f.name,f.kind,f.unit,coalesce(c.occurrences,0) AS occurrences,m.id IS NOT NULL AS mapped
    FROM specs.active_parameters f LEFT JOIN candidates c ON c.id=f.id LEFT JOIN mapped m ON m.id=f.id
    WHERE (c.id IS NOT NULL OR m.id IS NOT NULL) AND NOT f.identification
      AND NOT EXISTS (SELECT FROM specs.type_parameters t WHERE t.type_id=$1 AND t.parameter_id=f.id)
    ORDER BY occurrences DESC,f.name,f.id`,[q.type_id])).rows;
  return {...result,suggestions,available_fields:available.map(({id,name,unit})=>({id,name,unit}))};
}
