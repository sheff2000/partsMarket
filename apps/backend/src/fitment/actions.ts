import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Fail, Route } from '../catalog/routes.js';
import { reviewedNote, type ReviewedNote } from './guidance.js';
import { fitmentRule } from './assessment.js';
import { isDeferred } from '../catalog/store.js';
import { fitmentSelection, planFitment } from './plan.js';

const uuid=z.uuid().transform(s=>s.toLowerCase());
const command=z.strictObject({command_id:uuid,reason:z.string().trim().min(1).max(500).refine(s=>!s.includes('\0'))});
const apply=command.extend({selection:fitmentSelection,token:z.string().regex(/^[a-f0-9]{64}$/)});
const rollback=command.extend({action_id:uuid});
type Client=pg.PoolClient;
type Candidate=Awaited<ReturnType<typeof planFitment>>['candidates'][number];

export async function link(c:Client,part:string,make:string,model:string,year:number,user:string) {
  const car=(await c.query('SELECT vehicles.register($1,$2,$3,$4) AS id',[make,model,year,user])).rows[0];
  await c.query('INSERT INTO fitment.part_links(part_id,vehicle_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[part,car.id]);
  return car.id as string;
}

async function lock(c:Client,parts:string[]) {
  await c.query(`SELECT id FROM catalog.brands WHERE id IN
    (SELECT brand_id FROM catalog.parts WHERE id=ANY($1::uuid[])) ORDER BY id FOR SHARE`,[parts]);
  await c.query('SELECT id FROM catalog.parts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[parts]);
  await c.query('SELECT pg_advisory_xact_lock(742001,34)');
  await c.query('SET LOCAL jit=off');
}

async function record(c:Client,id:string,actor:string,method:string,request:unknown,result:object,original?:string) {
  await c.query(`INSERT INTO fitment.actions(id,actor_id,method,rule,request,result,rollback_of)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,actor,method,fitmentRule,request,result,original]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success','fitment.actions',$3,$4)`,[actor,'fitment.'+method,id,result]);
}

async function commitLinks(c:Client,id:string,actor:string,method:string,request:unknown,items:Candidate[]) {
  const result={action_id:id,linked:items.length,copy_review:items.filter(i=>i.copy_review).length};
  await record(c,id,actor,method,request,result);
  for(const item of items) {
    const car=await link(c,item.part_id,item.make,item.model,item.model_year,actor);
    if(item.vehicle_id && item.vehicle_id!==car) throw new Error('Vehicle mapping changed');
    const saved=await c.query(`WITH original AS MATERIALIZED (
      SELECT f.*,v.copy FROM fitment.claims f JOIN jsonb_to_recordset($1::jsonb) AS v(id uuid,copy jsonb) ON v.id=f.id
      WHERE f.part_id=$2 AND f.model_year=$3 AND f.decision='pending' AND f.revision=1 AND f.verdict='fits'
        AND NOT f.whole_year AND f.run_id IS NOT NULL FOR UPDATE OF f
    ), changed AS (
      UPDATE fitment.claims f SET decision='confirmed',vehicle_id=$4,updated_by=$5,
        revision=f.revision+1,updated_at=clock_timestamp() FROM original o WHERE o.id=f.id RETURNING f.id,f.revision
    ) INSERT INTO fitment.changes(action_id,claim_id,part_id,vehicle_id,run_id,source_id,source_revision,revision_after,snapshot,public_text)
      SELECT $6,o.id,o.part_id,$4,o.run_id,o.source_id,o.source_revision,u.revision,to_jsonb(o)-'copy',o.copy
      FROM original o JOIN changed u ON u.id=o.id`,
      [JSON.stringify(item.claims),item.part_id,item.model_year,car,actor,id]);
    if(saved.rowCount!==item.claims.length) throw new Error('Claim changed');
  }
  return result;
}

// Local maintenance on an explicitly reviewed set of old Codex observations.
// The caller supplies a transaction and the token from a read-only plan.
// No draft, MCP tool or HTTP request accepts reviewed notes.
export async function applyReviewedNotes(c:Client,ids:string[],notes:ReadonlyMap<string,ReviewedNote>,token:string) {
  const {parts}=fitmentSelection.parse({parts:ids});
  const reviewed=new Map([...notes].map(([id,n])=>[uuid.parse(id),reviewedNote.parse(n)]));
  await lock(c,parts);
  const {preview,candidates}=await planFitment(c,parts,()=>{throw new Error('Review scope changed');},undefined,reviewed);
  if(!candidates.length || token!==preview.token) throw new Error('Reviewed batch changed');
  const claims=candidates.flatMap(item=>item.claims.map(r=>r.id));
  const owners=await c.query(`SELECT r.started_by,count(*)::int AS n FROM fitment.claims f
    JOIN enrichment.runs r ON r.id=f.run_id JOIN staff.users u ON u.id=r.started_by
    WHERE f.id=ANY($1::uuid[]) AND r.origin='codex_mcp' AND u.is_codex AND u.status='disabled'
    GROUP BY r.started_by`,[claims]);
  if(owners.rowCount!==1 || owners.rows[0].n!==claims.length) throw new Error('Unexpected observation origin');
  return commitLinks(c,randomUUID(),owners.rows[0].started_by,'batch',
    {selection:{parts},token,reviewed:Object.fromEntries(reviewed)},candidates);
}

// Invoked only by the local worker after the draft transaction has committed.
export async function applyRun(c:Client,runId:string) {
  const row=(await c.query(`SELECT part_id,started_by,origin FROM enrichment.runs WHERE id=$1
    AND block='fitment' AND status='completed' AND dismissed_at IS NULL`,[runId])).rows[0];
  if(!row) return 0;
  await lock(c,[row.part_id]);
  if(await isDeferred(c,row.part_id)) return null;
  const {candidates}=await planFitment(c,[row.part_id],()=>{throw new Error('Part changed');},runId);
  if(!candidates.length) return 0;
  return (await commitLinks(c,randomUUID(),row.started_by,row.origin,{run_id:runId},candidates)).linked;
}

async function undo(c:Client,input:z.infer<typeof rollback>,actor:string,fail:Fail) {
  const {action_id,command_id}=input;
  const parts=(await c.query(`SELECT DISTINCT part_id FROM fitment.changes
    WHERE action_id=$1 AND public_text IS NOT NULL ORDER BY part_id`,[action_id])).rows.map(p=>p.part_id);
  if(!parts.length) fail(404,'Операция привязки не найдена.');
  await lock(c,parts);
  const current=await c.query(`SELECT i.claim_id,i.part_id,i.vehicle_id,i.revision_after,
    f.revision=i.revision_after AND f.vehicle_id=i.vehicle_id AND f.decision='confirmed' AS unchanged
    FROM fitment.changes i JOIN fitment.claims f ON f.id=i.claim_id WHERE i.action_id=$1 FOR UPDATE OF f`,[action_id]);
  const ids=current.rows.filter(r=>r.unchanged).map(r=>r.claim_id);
  const result={action_id:command_id,restored_claims:ids.length,skipped:current.rows.length-ids.length};
  await record(c,command_id,actor,'rollback',input,result,action_id);
  if(ids.length) {
    const saved=await c.query(`WITH original AS MATERIALIZED (
      SELECT * FROM fitment.claims WHERE id=ANY($1::uuid[])
    ), changed AS (
      UPDATE fitment.claims f SET decision='pending',vehicle_id=NULL,revision=f.revision+1,updated_by=$2,
        updated_at=clock_timestamp() FROM original o WHERE f.id=o.id RETURNING f.id,f.revision
    ) INSERT INTO fitment.changes(action_id,claim_id,part_id,vehicle_id,run_id,source_id,source_revision,revision_after,snapshot)
      SELECT $3,o.id,o.part_id,o.vehicle_id,o.run_id,o.source_id,o.source_revision,u.revision,to_jsonb(o)
      FROM original o JOIN changed u ON u.id=o.id`,[ids,actor,command_id]);
    if(saved.rowCount!==ids.length) throw new Error('Rollback changed');
    await c.query(`DELETE FROM fitment.part_links l USING fitment.changes i WHERE i.action_id=$1 AND
      l.part_id=i.part_id AND l.vehicle_id=i.vehicle_id AND NOT EXISTS (
        SELECT FROM fitment.claims f WHERE f.part_id=l.part_id AND f.vehicle_id=l.vehicle_id)`,[command_id]);
  }
  return result;
}

export function fitmentActions(route:Route,fail:Fail) {
  const path='/api/fitment/actions';
  route('post',path+'/preview','catalog.read',async(c,req)=>{
    const {parts}=fitmentSelection.parse(req.body);
    await c.query('SET LOCAL jit=off');
    return (await planFitment(c,parts,fail)).preview;
  });
  route('get',path,'catalog.read',async(c,req)=>{
    const {part_id}=z.strictObject({part_id:uuid}).parse(req.query);
    return {items:(await c.query(`SELECT a.id,a.method,a.created_at,a.rollback_of,a.rule,a.result,
        count(i.claim_id)::int AS claims FROM fitment.actions a JOIN fitment.changes i ON i.action_id=a.id
        WHERE i.part_id=$1 GROUP BY a.id ORDER BY a.created_at DESC,a.id LIMIT 100`,[part_id])).rows};
  });
  for(const mode of ['apply','rollback'] as const)
    route('post',path+'/'+mode,'catalog.manage',async(c,req,_res,actor)=>{
      if(!actor.permissions.includes('catalog.read')) fail(403);
      const input=mode==='apply'?apply.parse(req.body):rollback.parse(req.body);
      const id=input.command_id;
      await c.query('SELECT pg_advisory_xact_lock(742044,hashtext($1))',[id]);
      const prior=(await c.query('SELECT result,actor_id=$2 AND request=$3::jsonb AS same FROM fitment.actions WHERE id=$1',
        [id,actor.id,input])).rows[0];
      if(prior) {
        if(!prior.same) fail(409,'Номер операции уже занят.');
        return prior.result;
      }
      if('action_id' in input) return undo(c,input,actor.id,fail);
      await lock(c,input.selection.parts);
      const {preview,candidates}=await planFitment(c,input.selection.parts,fail);
      if(preview.token!==input.token) fail(409,'Изменились сведения или справочник. Повторите расчёт.');
      if(!candidates.length) fail(409,'Нет однозначных связей для сохранения.');
      return commitLinks(c,id,actor.id,'batch',input,candidates);
    });
}
