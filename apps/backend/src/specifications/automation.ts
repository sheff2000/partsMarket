import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Fail } from '../catalog/routes.js';
import { isDeferred } from '../catalog/store.js';
import { lockSpecificationParts, publishExactDrafts } from './actions.js';
import { hasOriginalProof, ruleVersion, specificationDecisionResolved } from './assessment.js';
import { assessPart } from './report.js';
import { saveRematched } from './rematch.js';

const fail:Fail=(_status,message)=>{throw new Error(message??'Specification changed.');};

// Materialize only the saved article's own exact observation. A new accepted
// label/choice may complete the vocabulary, but never supply a missing value.
export async function applySavedSpecifications(c:pg.PoolClient,part:string) {
  await lockSpecificationParts(c,[part],fail);
  if(await isDeferred(c,part)) return null;
  const run=(await c.query<{id:string;started_by:string;status:string;seen_at:Date|null;dismissed_at:Date|null;attributes:unknown}>(`SELECT
    id,started_by,status,seen_at,dismissed_at,result->'attributes' AS attributes FROM enrichment.runs WHERE part_id=$1 AND block='specifications'
    ORDER BY started_at DESC,id DESC LIMIT 1`,[part])).rows[0];
  const unresolved=(needs_review:boolean,applied=0)=>({applied,last_run_id:run?.id??null,needs_review});
  if(!run || run.status!=='completed' || run.seen_at || run.dismissed_at) return unresolved(false);
  const assessment=await assessPart(c,part);
  if(assessment?.status==='empty') return unresolved(!Array.isArray(run.attributes) || run.attributes.length===0);
  if(assessment?.status!=='open' || assessment.run_id!==run.id) return unresolved(true);

  const materializable=assessment.items.filter(i=>i.parameter_id && !i.current && i.outcome==='review'
    && i.reasons.includes('no_draft') && i.reasons.every(r=>r==='no_draft'||r==='free_text'||r==='identification')
    && hasOriginalProof(i));
  if(materializable.length) {
    const parameterIds=materializable.map(i=>i.parameter_id!);
    const locked=await c.query(`SELECT id FROM specs.parameters WHERE id=ANY($1::uuid[])
      AND merged_into IS NULL AND deleted_at IS NULL ORDER BY id FOR SHARE`,[parameterIds]);
    if(locked.rowCount!==parameterIds.length) fail(409,'Справочник характеристик изменился.');
    const action=randomUUID();
    const matches=materializable.map(i=>({part_id:part,parameter_id:i.parameter_id!,
      value_after:i.claims[0]!.value,run_id:run.id,sources:i.evidence}));
    const selection={kind:'rematch',parts:[part],type_id:assessment.type_id,parameter_ids:parameterIds};
    const summary={parts:1,changed:matches.length,skipped:0,exact:matches.length,legacy:0,shown:0,hidden:0};
    const result={command_id:action,kind:'rematch',summary,skipped:[]};
    const reason='Черновики из сохранённых источников после согласования справочника';
    await c.query(`INSERT INTO specs.actions(id,actor_id,kind,request,result,reason,rule)
      VALUES($1,$2,'rematch',$3,$4,$5,$6)`,
      [action,run.started_by,{selection,automatic:true,run_id:run.id},result,reason,ruleVersion]);
    await saveRematched(c,{matches},run.started_by,action,fail);
    await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
      VALUES($1,'specs.action.rematch','success','specs.actions',$2,$3)`,
      [run.started_by,action,{automatic:true,reason,rule:ruleVersion,summary:JSON.stringify(summary)}]);
  }
  const applied=await publishExactDrafts(c,part,run.started_by,fail);
  const remaining=await assessPart(c,part);
  if(!remaining || remaining.run_id!==run.id) return unresolved(true,applied);
  return unresolved(remaining.items.some(item=>!specificationDecisionResolved(item)),applied);
}
