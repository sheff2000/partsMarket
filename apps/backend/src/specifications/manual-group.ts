import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Fail, Route } from '../catalog/routes.js';
import { applySpecificationAction, lockSpecificationParts, planAction } from './actions.js';
import { ensureStandardSpecificationTranslations } from './standard-translations.js';

const id=z.uuid().transform(value=>value.toLowerCase());
const fields=z.array(z.strictObject({part_id:id,parameter_id:id})).min(1).max(200)
  .refine(rows=>new Set(rows.map(row=>row.part_id+row.parameter_id)).size===rows.length)
  .refine(rows=>new Set(rows.map(row=>row.part_id)).size<=100);
const input=z.strictObject({fields,confirmation:z.string().regex(/^[a-f0-9]{64}$/).optional()});

// A retry of the same confirmed preview must return the same two journal entries.
function commandId(actor:string,token:string,kind:'stage'|'publish') {
  const hash=createHash('sha256').update(JSON.stringify([actor,token,kind,'manual-group'])).digest('hex');
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-4${hash.slice(13,16)}-8${hash.slice(17,20)}-${hash.slice(20,32)}`;
}

export function registerManualGroup(route:Route,fail:Fail) {
  route('post','/api/specifications/workbench/retry','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    z.strictObject({}).parse(req.body);
    const reset=await c.query(`UPDATE specs.jobs SET generation=generation+1,attempts=0,
      retry_at=clock_timestamp(),finished_at=NULL,applied=NULL,last_run_id=NULL,needs_review=NULL
      WHERE finished_at IS NOT NULL AND applied IS NULL
        AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=specs.jobs.part_id AND d.deferred_at IS NOT NULL)`);
    const queued=reset.rowCount??0;
    if(queued) await c.query(`INSERT INTO staff.audit_events(actor_user_id,actor_session_id,event_code,outcome,resource_type,details)
      VALUES($1,$2,'specs.jobs.retried','success','specs.jobs',$3)`,[actor.id,actor.sessionId,{queued}]);
    return {queued};
  });
  route('post','/api/specifications/workbench/review','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const d=input.parse(req.body);
    const selected=[...d.fields].sort((a,b)=>a.part_id.localeCompare(b.part_id)||a.parameter_id.localeCompare(b.parameter_id));
    const parts=[...new Set(selected.map(field=>field.part_id))];
    const selection={kind:'stage' as const,parts,review_fields:selected};
    const counts=(values:number)=>({parts:parts.length,values,skipped:selected.length-values});
    await c.query('SET LOCAL jit=off');
    const stageId=d.confirmation?commandId(actor.id,d.confirmation,'stage'):null;
    const publicationId=d.confirmation?commandId(actor.id,d.confirmation,'publish'):null;
    if(stageId && publicationId) {
      await c.query('SELECT pg_advisory_xact_lock(742043,hashtext($1))',[stageId]);
      const prior=(await c.query(`SELECT s.result->'summary'->>'changed' AS changed,
        s.request->'selection'=$4::jsonb AS same FROM specs.actions s JOIN specs.actions p
          ON p.id=$2 AND p.request->'selection'->>'stage_id'=s.id::text AND p.actor_id=s.actor_id
        WHERE s.id=$1 AND s.actor_id=$3 AND s.kind='stage' AND p.kind='publish'`,
        [stageId,publicationId,actor.id,selection])).rows[0];
      if(prior) {
        if(!prior.same) fail(409,'Состав группы изменился. Повторите расчёт.');
        return {published:true,counts:counts(Number(prior.changed)),stage_id:stageId,publication_id:publicationId};
      }
    }
    await lockSpecificationParts(c,parts,fail);
    if((await c.query('SELECT FROM catalog.part_deferrals WHERE part_id=ANY($1::uuid[]) AND deferred_at IS NOT NULL',[parts])).rowCount)
      fail(409,'В выбранной группе есть отложенные запчасти. Обновите список.');
    const plan=await planAction(c,selection,fail);
    if(!d.confirmation) return {plan:{token:plan.token,counts:counts(plan.summary.changed),items:plan.items}};
    if(plan.token!==d.confirmation) fail(409,'Состав или доказательства изменились. Проверьте новый расчёт.');
    if(!plan.summary.changed) fail(409,'В группе нет значений, которые можно согласовать.');
    await applySpecificationAction(c,{selection,command_id:stageId,token:plan.token,
      reason:'Групповая сверка выбранных характеристик по точным источникам'},actor.id,fail,actor.sessionId);
    const publication={kind:'publish' as const,stage_id:stageId!};
    const ready=await planAction(c,publication,fail);
    if(ready.summary.changed!==plan.summary.changed) fail(409,'Доказательства изменились. Повторите расчёт.');
    await applySpecificationAction(c,{selection:publication,command_id:publicationId,token:ready.token,
      reason:'Показ после групповой сверки характеристик'},actor.id,fail,actor.sessionId);
    for(const part of parts) await ensureStandardSpecificationTranslations(c,part,actor.id,
      ready.items.filter(item=>!item.skip && item.part_id===part).map(item=>item.parameter_id));
    return {published:true,counts:counts(ready.summary.changed),stage_id:stageId,publication_id:publicationId};
  });
}
