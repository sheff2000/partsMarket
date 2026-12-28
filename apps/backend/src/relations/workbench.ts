import { createHash,randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { relationKind } from './claims.js';
import { applyRelationDecision, planRelationDecision, planRelationRollback, planRelations,
  relationDecisionAvailability, undoRelations, matchingReferenceFilter, matchKinds } from './automation.js';
import type { RelationAssessment } from './assessment.js';

const uuid=z.uuid().transform(value=>value.toLowerCase());
const ids=z.array(uuid).min(1).max(100).refine(values=>new Set(values).size===values.length);
const token=z.string().regex(/^[0-9a-f]{64}$/);
const text=(max:number)=>z.string().trim().min(1).max(max).refine(s=>!s.includes('\0'));
const copy=z.strictObject({ru:text(1600),uk:text(1600)});
const decision=z.strictObject({ids,action:z.enum(['confirm','reject']),copy:copy.optional(),
  reason:text(500).optional(),confirmation:token.optional()});
const filters=z.strictObject({kind:relationKind.optional(),reason:z.string().max(100).optional()});
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Status='ready'|'review'|'stale';
type Item=RelationAssessment & ReturnType<typeof relationDecisionAvailability> & {
  findings:string;reason:string;status:Status;
};
type Group={
  id:string;kind:string;reasons:string[];status:Status;condition:string;raw_conditions:string;
  scope:RelationAssessment['scope'];scope_origin:RelationAssessment['scope_origin'];
  count:number;parts_count:number;can_confirm:boolean;can_reject:boolean;requires_copy:boolean;items:Item[];
};

function present(item:RelationAssessment):Item|null {
  const reasons=[...item.reasons];
  if(item.decision==='confirmed') {
    if(item.stale && !reasons.includes('stale')) reasons.push('stale');
    if(item.opposed && !reasons.includes('conflict')) reasons.push('conflict');
    if(!reasons.length) return null;
  } else if(item.decision!=='pending') return null;
  const status=item.stale?'stale':item.outcome==='ready'?'ready':'review';
  return {...item,reasons,...relationDecisionAvailability(item),status,
    findings:item.source_findings.slice(0,800),reason:item.raw_reason};
}

async function collect(c:pg.PoolClient,kind?:string,reason?:string) {
  const partIds=(await c.query<{part_id:string}>(`SELECT DISTINCT part_id FROM relations.resolved_claims r
    WHERE ($1::text IS NULL OR kind=$1) AND (decision='pending' OR decision='confirmed' AND (stale OR opposed))
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY part_id`,[kind??null])).rows.map(row=>row.part_id);
  const groups=new Map<string,Group>();
  // Keep actual source text on the corresponding row. Conditions and scopes
  // only share a group when all their exact stored fields agree.
  for(let offset=0;offset<partIds.length;offset+=100) {
    const plan=await planRelations(c,partIds.slice(offset,offset+100));
    for(const assessed of plan.items) {
      const item=present(assessed);
      if(!item || kind && item.kind!==kind || reason && !item.reasons.includes(reason)) continue;
      const reasons=[...item.reasons].sort();
      const id=digest([item.kind,reasons,item.status,item.scope,item.scope_origin,item.conditions,
        item.raw_conditions,item.requires_copy,item.can_reject]);
      if(!groups.has(id)) groups.set(id,{id,kind:item.kind,reasons,status:item.status,condition:item.conditions,
        raw_conditions:item.raw_conditions,scope:item.scope,scope_origin:item.scope_origin,count:0,parts_count:0,
        can_confirm:true,can_reject:true,requires_copy:item.requires_copy,items:[]});
      const group=groups.get(id)!;
      group.items.push(item);
      group.can_confirm&&=item.can_confirm;
      group.can_reject&&=item.can_reject;
    }
  }
  const order:Record<Status,number>={review:0,stale:1,ready:2};
  const items=[...groups.values()].map(group=>({...group,count:group.items.length,
    parts_count:new Set(group.items.map(item=>item.part_id)).size}));
  items.sort((a,b)=>order[a.status]-order[b.status]||Number(b.can_confirm)-Number(a.can_confirm)||
    b.count-a.count||a.kind.localeCompare(b.kind)||a.id.localeCompare(b.id));
  const all=items.flatMap(group=>group.items);
  const summary={parts:new Set(all.map(item=>item.part_id)).size,ready:0,review:0,stale:0,
    can_confirm:all.filter(item=>item.can_confirm).length,total:all.length};
  for(const item of all) summary[item.status]++;
  return {groups:items,summary};
}

async function jobs(c:pg.PoolClient) {
  const counts=(await c.query(`SELECT
    (SELECT count(*)::int FROM relations.jobs j JOIN enrichment.runs r ON r.id=j.run_id
      WHERE j.finished_at IS NULL AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)) AS pending_runs,
    (SELECT count(*)::int FROM relations.jobs j JOIN enrichment.runs r ON r.id=j.run_id
      WHERE j.finished_at IS NOT NULL AND j.applied IS NULL AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)) AS failed_runs,
    (SELECT count(*)::int FROM relations.match_jobs j WHERE finished_at IS NULL
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)) AS pending_matches,
    (SELECT count(*)::int FROM relations.match_jobs j WHERE finished_at IS NOT NULL AND applied IS NULL
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)) AS failed_matches`)).rows[0];
  const failures=counts.failed_runs||counts.failed_matches?(await c.query(`SELECT j.kind,j.id,j.part_id,b.name AS brand,n.number,
    'Локальная обработка не завершилась после повторных попыток.' AS error
    FROM (
      SELECT 'run' AS kind,j.run_id AS id,r.part_id,j.finished_at FROM relations.jobs j JOIN enrichment.runs r ON r.id=j.run_id
      WHERE j.finished_at IS NOT NULL AND j.applied IS NULL
      UNION ALL SELECT 'match',j.part_id,j.part_id,j.finished_at FROM relations.match_jobs j
      WHERE j.finished_at IS NOT NULL AND j.applied IS NULL
    ) j JOIN catalog.parts p ON p.id=j.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY j.finished_at DESC,j.id LIMIT 50`)).rows:[];
  return {...counts,pending:counts.pending_runs+counts.pending_matches,failed:counts.failed_runs+counts.failed_matches,failures};
}

async function history(c:pg.PoolClient,page:number,method?:'auto'|'manual') {
  const {rows}=await c.query(`WITH actions AS (
    SELECT a.id,a.method,a.created_at,a.rollback_of,a.rule,a.result,a.request->>'reason' AS reason,u.display_name AS actor
    FROM relations.actions a JOIN staff.users u ON u.id=a.actor_id
    WHERE ($2::text IS NULL OR (a.method IN ('api','codex_mcp','attach'))=($2='auto'))
    ORDER BY a.created_at DESC,a.id LIMIT 51 OFFSET $1
  ) SELECT a.*,changes.claims,changes.rollback_ready FROM actions a LEFT JOIN LATERAL (
    SELECT count(*)::int AS claims,count(*) FILTER(WHERE i.revision_after=f.revision AND
      (a.method='reject' AND f.decision='rejected' OR a.method<>'rollback' AND a.method<>'reject' AND
       f.decision='confirmed' AND NOT f.stale))::int AS rollback_ready
    FROM relations.changes i JOIN relations.checked_claims f ON f.id=i.claim_id WHERE i.action_id=a.id
  ) changes ON true ORDER BY a.created_at DESC,a.id`,[(page-1)*50,method??null]);
  return {items:rows.slice(0,50),more:rows.length>50};
}

async function retry(c:pg.PoolClient,parts?:string[]) {
  // The relation worker and all graph modifications use this same lock.
  // The queue never fetches new data, only processes saved observations.
  await c.query('SELECT pg_advisory_xact_lock(742001,19)');
  const runs=await c.query(`INSERT INTO relations.jobs(run_id)
    SELECT run_id FROM relations.latest_pending_runs r WHERE ($1::uuid[] IS NULL OR r.part_id=ANY($1))
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY run_id ON CONFLICT(run_id) DO UPDATE SET attempts=0,retry_at=clock_timestamp(),
      finished_at=NULL,applied=NULL WHERE relations.jobs.finished_at IS NOT NULL`,[parts??null]);
  const matches=await c.query(`WITH candidates AS (
    SELECT part_id FROM relations.match_jobs WHERE finished_at IS NOT NULL AND applied IS NULL
      AND ($1::uuid[] IS NULL OR part_id=ANY($1))
    UNION SELECT f.matched_id FROM relations.resolved_claims f
      LEFT JOIN relations.changes h ON h.claim_id=f.id AND h.revision_after=f.revision
      LEFT JOIN relations.actions a ON a.id=h.action_id
      WHERE ${matchingReferenceFilter} AND ($1::uuid[] IS NULL OR f.part_id=ANY($1) OR f.matched_id=ANY($1))
  ) INSERT INTO relations.match_jobs(part_id) SELECT part_id FROM candidates f
    WHERE NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=f.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY part_id
    ON CONFLICT(part_id) DO UPDATE SET generation=relations.match_jobs.generation+1,
      attempts=0,retry_at=clock_timestamp(),finished_at=NULL,applied=NULL
      WHERE relations.match_jobs.finished_at IS NOT NULL`,[parts??null,matchKinds]);
  return {queued_runs:runs.rowCount??0,queued_matches:matches.rowCount??0};
}

function commandId(actor:string,confirmation:string,operation:string,reason:string) {
  const hash=digest([actor,confirmation,operation,reason]);
  return hash.slice(0,8)+'-'+hash.slice(8,12)+'-4'+hash.slice(13,16)+'-8'+hash.slice(17,20)+'-'+hash.slice(20,32);
}

export function registerRelationWorkbench(route:Route,fail:Fail,audit:Audit) {
  const base='/api/relations/workbench';
  route('get',base,'catalog.read',async(c,req)=>{
    const {kind,reason}=filters.parse(req.query);
    const data=await collect(c,kind,reason);
    return {...data,jobs:await jobs(c)};
  });
  route('post',base+'/decision','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const {confirmation,...d}=decision.parse(req.body);
    if(d.action==='reject' && !d.reason) fail(400,'Укажите причину отклонения выбранных связей.');
    const reason=d.reason??'Групповая сверка связей по сохранённым источникам';
    const input={ids:d.ids.sort(),action:d.action,copy:d.copy,reason};
    if(!confirmation) {
      await c.query('SELECT pg_advisory_xact_lock_shared(742001,19)');
      return {plan:await planRelationDecision(c,input,fail)};
    }
    return applyRelationDecision(c,{...input,command_id:commandId(actor.id,confirmation,d.action,reason),
      token:confirmation},actor.id,fail);
  });
  route('get',base+'/history','catalog.read',async(c,req)=>{
    const {page,method}=z.strictObject({page:z.coerce.number().int().min(1).max(1000000).default(1),
      method:z.enum(['auto','manual']).optional()}).parse(req.query);
    return history(c,page,method);
  });
  route('post',base+'/history/:id/rollback','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id);
    const {confirmation,reason='Отмена группового решения по связям'}=z.strictObject({
      confirmation:token.optional(),reason:text(500).optional()}).parse(req.body);
    if(!confirmation) {
      await c.query('SELECT pg_advisory_xact_lock_shared(742001,19)');
      return {plan:(await planRelationRollback(c,id,fail)).plan};
    }
    return undoRelations(c,{action_id:id,command_id:commandId(actor.id,confirmation,'rollback',reason),
      reason,token:confirmation},actor.id,fail);
  });
  route('post',base+'/retry','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const {parts}=z.strictObject({parts:ids.optional()}).parse(req.body);
    const result=await retry(c,parts);
    await audit(c,actor,'relations.queue.retried','relations.queue',randomUUID(),'success',
      {queued_runs:String(result.queued_runs),queued_matches:String(result.queued_matches)});
    return result;
  });
}
