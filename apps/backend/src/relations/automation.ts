import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Fail } from '../catalog/routes.js';
import { fingerprint } from '../taxonomy/tree.js';
import { assessRelations, relationRule } from './assessment.js';
import { checkDirection } from './graph.js';

type Client = pg.PoolClient;
type Plan = Awaited<ReturnType<typeof assessRelations>>;
type Item = Plan['items'][number];
type Copy = {ru:string;uk:string};
type Apply = {command_id:string;parts:string[];token:string;reason:string};
type Rollback = {command_id:string;action_id:string;reason:string};
type Applied = {action_id:string;applied:number;linked:number;references:number;skipped:number};
type Restored = {action_id:string;restored:number;skipped:number};

export { relationRule };
const matchKinds = ['original','replaces','replaced_by','alternative','pair','same_assembly'];

type Edge = {
  id:string; kind:string; part_id:string; target_id:string|null;
};
function direction(item:Edge) {
  if(!item.target_id || !['original','replaced_by','replaces'].includes(item.kind)) return null;
  const [from,to]=item.kind==='replaces'?[item.target_id,item.part_id]:[item.part_id,item.target_id];
  return {from,to,original:item.kind==='original'};
}

// Consider all new edges together. A cycle made up of several individually
// plausible proposals must be left for review regardless of selection order.
function cycleIds(existing:Edge[],proposed:Edge[]) {
  const graphs = [new Map<string,Set<string>>(),new Map<string,Set<string>>()];
  for(const edge of [...existing,...proposed]) {
    const link=direction(edge);
    if(!link) continue;
    const graph=graphs[Number(link.original)]!;
    if(!graph.has(link.from)) graph.set(link.from,new Set());
    graph.get(link.from)!.add(link.to);
  }
  const blocked=new Set<string>();
  for(const edge of proposed) {
    const link=direction(edge);
    if(!link) continue;
    const graph=graphs[Number(link.original)]!;
    const visited=new Set<string>();
    const pending=[link.to];
    while(pending.length) {
      const at=pending.pop()!;
      if(at===link.from) {blocked.add(edge.id);break;}
      if(visited.has(at)) continue;
      visited.add(at);
      for(const next of graph.get(at)??[]) if(!visited.has(next)) pending.push(next);
    }
  }
  return blocked;
}

async function cyclic(c:Client,proposed:Edge[]) {
  if(!proposed.some(direction)) return new Set<string>();
  const rows=(await c.query<Edge>(`SELECT id,kind,part_id,target_id FROM relations.claims
    WHERE decision='confirmed' AND target_id IS NOT NULL
      AND kind IN ('replaces','replaced_by','original')`)).rows;
  // Keep stale confirmations in the direction graph. They may be restored
  // after correcting an article number or a source.
  return cycleIds(rows,proposed);
}

export async function planRelations(c:Client, parts:string[],runId?:string):Promise<Plan> {
  await c.query('SET LOCAL jit=off');
  const ids=[...new Set(parts)].sort();
  const base=await assessRelations(c,ids,runId);
  const ready=base.items.filter(item=>item.outcome==='ready' && (!runId||item.run_id===runId));
  const blocked=await cyclic(c,ready);
  const items=base.items.map(item=>blocked.has(item.id)?{
    ...item,outcome:'review' as const,reasons:[...new Set([...item.reasons,'cycle'])],
  }:item);
  const accepted=items.filter(item=>item.outcome==='ready');
  const summary={...base.summary,ready:accepted.length,review:base.summary.review+blocked.size,
    linked:accepted.filter(item=>item.target_id!==null).length,
    references:accepted.filter(item=>item.target_id===null).length};
  const token=fingerprint([base.token,items.map(item=>[item.id,item.token,item.outcome,item.reasons])]);
  return {...base,items,summary,token};
}

// All graph writers take the relation lock before acquiring catalogue rows.
// Catalogue operations acquire the brand before the part. Both endpoints
// must be stable while an assessment and its resulting link are committed.
async function lock(c:Client, parts:string[], fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock(742001,19)');
  const endpoints=(await c.query<{id:string}>(`SELECT DISTINCT id FROM (
    SELECT unnest($1::uuid[]) id
    UNION ALL SELECT target_id FROM relations.claims WHERE part_id=ANY($1::uuid[])
    UNION ALL SELECT n.part_id FROM relations.claims f
      JOIN catalog.brands b ON catalog.strict_key(b.name)=catalog.strict_key(f.brand)
      JOIN catalog.part_numbers n ON n.brand_id=b.id AND n.strict_key=catalog.strict_key(f.number)
      WHERE f.part_id=ANY($1::uuid[])
    ) scope WHERE id IS NOT NULL ORDER BY id`,[parts])).rows.map(row=>row.id);
  const brands=await c.query<{id:string}>(`SELECT id FROM catalog.brands WHERE id IN (
    SELECT brand_id FROM catalog.parts WHERE id=ANY($1::uuid[])
    UNION SELECT b.id FROM relations.claims f JOIN catalog.brands b
      ON catalog.strict_key(b.name)=catalog.strict_key(f.brand)
      WHERE f.part_id=ANY($2::uuid[])) ORDER BY id FOR SHARE`,[endpoints,parts]);
  const locked=await c.query<{id:string;brand_id:string}>(`SELECT id,brand_id FROM catalog.parts
    WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[endpoints]);
  const lockedBrands=new Set(brands.rows.map(row=>row.id));
  const ids=new Set(locked.rows.map(row=>row.id));
  if(parts.some(id=>!ids.has(id)) || locked.rows.some(row=>!lockedBrands.has(row.brand_id)))
    fail(409,'Изменились данные деталей. Повторите расчёт.');
  await c.query(`SELECT id FROM enrichment.runs WHERE part_id=ANY($1::uuid[]) AND block='relations'
    ORDER BY id FOR SHARE`,[endpoints]);
  await c.query(`SELECT id FROM evidence.part_sources WHERE part_id=ANY($1::uuid[])
    ORDER BY id FOR SHARE`,[endpoints]);
  return ids;
}

async function checkGraph(c:Client,item:Edge,fail:Fail) {
  const link=direction(item);
  if(link) await checkDirection(c,fail,link.from,link.to,link.original,item.id);
}

async function record(c:Client,id:string,actor:string,method:string,request:object,result:Applied|Restored,previous?:string) {
  await c.query(`INSERT INTO relations.actions(id,actor_id,method,rule,request,result,rollback_of)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,actor,method,relationRule,request,result,previous??null]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success','relations.actions',$3,$4)`,[actor,'relations.'+method,id,result]);
}

type SaveItem = Edge & {
  revision:string;source_revision:string;run_id:string|null;
  target_brand_id:string|null;target_primary:string|null;copy:Copy|null;
};

async function confirm(c:Client, action:string, actor:string, item:SaveItem, mode:'pending'|'confirmed') {
  const {id,part_id,revision,source_revision,target_id,target_brand_id,target_primary,copy,run_id}=item;
  const saved=await c.query(`WITH previous AS MATERIALIZED (
    SELECT f.* FROM relations.claims f WHERE f.id=$1 AND f.part_id=$2
      AND f.revision=$3 AND f.source_revision=$4 AND f.decision=$5
      AND f.run_id IS NOT DISTINCT FROM $6::uuid AND f.target_id IS NULL
      AND ($5='confirmed' OR f.conditions='' OR $7::jsonb IS NOT NULL)
    FOR UPDATE OF f
  ), changed AS (
    UPDATE relations.claims f SET decision='confirmed',target_id=$8,target_brand_id=$9,target_primary=$10,
      updated_by=$11,updated_at=clock_timestamp(),revision=f.revision+1
    FROM previous p WHERE f.id=p.id RETURNING f.id,f.revision
  ) INSERT INTO relations.changes(action_id,claim_id,part_id,run_id,revision_after,snapshot,public_text)
    SELECT $12,p.id,p.part_id,p.run_id,u.revision,
      to_jsonb(p)||jsonb_build_object('revision',p.revision::text,'source_revision',p.source_revision::text),$7::jsonb
    FROM previous p JOIN changed u ON u.id=p.id`,
  [id,part_id,revision,source_revision,mode,run_id,copy,target_id,target_brand_id,target_primary,actor,action]);
  if(saved.rowCount!==1) throw new Error('Relation changed');
}

function resultFor(id:string,ready:SaveItem[],skipped:number):Applied {
  const linked=ready.filter(item=>item.target_id!==null).length;
  return {action_id:id,applied:ready.length,linked,references:ready.length-linked,skipped};
}

function validateTargets(ready:SaveItem[],locked:Set<string>,fail:Fail) {
  if(ready.some(item=>!locked.has(item.part_id) ||
    (item.target_id!==null && !locked.has(item.target_id))))
    fail(409,'Изменилось сопоставление артикула. Повторите расчёт.');
  if(ready.some(item=>!matchKinds.includes(item.kind) || item.part_id===item.target_id ||
    (item.target_id===null)!==(item.target_brand_id===null) ||
    (item.target_id===null)!==(item.target_primary===null)))
    throw new Error('Incomplete relation assessment');
}

async function commit(c:Client,id:string,actor:string,method:string,request:object,items:Item[],locked:Set<string>,fail:Fail) {
  const ready=items.filter(item=>item.outcome==='ready');
  validateTargets(ready,locked,fail);
  const result=resultFor(id,ready,items.length-ready.length);
  await record(c,id,actor,method,request,result);
  for(const item of ready) {
    if(!item.run_id || item.revision!=='1') throw new Error('Incomplete relation assessment');
    await checkGraph(c,item,fail);
    await confirm(c,id,actor,item,'pending');
  }
  return result;
}

async function priorResult<T extends Applied|Restored>(c:Client,input:Apply|Rollback,actor:string,method:string,fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock(742047,hashtext($1))',[input.command_id]);
  const prior=(await c.query<{result:T;same:boolean}>(`SELECT result,
    actor_id=$2 AND method=$3 AND request=$4::jsonb AS same FROM relations.actions WHERE id=$1`,
    [input.command_id,actor,method,input])).rows[0];
  if(prior && !prior.same) fail(409,'Номер операции уже занят.');
  return prior?.result;
}

export async function applyRelations(c:Client,input:Apply,actor:string,fail:Fail):Promise<Applied> {
  const parts=[...new Set(input.parts)].sort();
  input={...input,parts};
  const prior=await priorResult<Applied>(c,input,actor,'batch',fail);
  if(prior) return prior;
  const locked=await lock(c,parts,fail);
  const plan=await planRelations(c,parts);
  if(plan.token!==input.token) fail(409,'Изменились сведения или каталог. Повторите расчёт.');
  if(!plan.summary.ready) fail(409,'Нет однозначных связей для сохранения.');
  return commit(c,input.command_id,actor,'batch',input,plan.items,locked,fail);
}

const abort:Fail=()=>{throw new Error('Relation scope changed');};

export async function applyRelationRun(c:Client,runId:string):Promise<number> {
  const query=`SELECT part_id,started_by,origin FROM enrichment.runs WHERE id=$1
    AND block='relations' AND status='completed' AND dismissed_at IS NULL AND origin IN ('api','codex_mcp')`;
  const run=(await c.query<{part_id:string;started_by:string;origin:string}>(query,[runId])).rows[0];
  if(!run) return 0;
  const locked=await lock(c,[run.part_id],abort);
  if(!(await c.query(query,[runId])).rowCount) return 0;
  const plan=await planRelations(c,[run.part_id],runId);
  const scoped=plan.items.filter(item=>item.run_id===runId);
  if(!scoped.some(item=>item.outcome==='ready')) return 0;
  if(scoped.some(item=>item.outcome==='ready' && item.actor_id!==run.started_by)) throw new Error('Unexpected relation author');
  return (await commit(c,randomUUID(),run.started_by,run.origin,{run_id:runId,token:plan.token},scoped,locked,abort)).applied;
}

type Match = SaveItem & {actor_id:string;conditions:string;previous_method:string|null};

async function matchingReferences(c:Client,targetPartId:string) {
  return (await c.query<Match>(`SELECT f.id,f.part_id,f.run_id,f.updated_by AS actor_id,f.kind,f.revision,f.source_revision,
    f.matched_id AS target_id,f.matched_brand_id AS target_brand_id,f.matched_primary AS target_primary,
    f.conditions,h.public_text AS copy,a.method AS previous_method
    FROM relations.resolved_claims f
    LEFT JOIN relations.changes h ON h.claim_id=f.id AND h.revision_after=f.revision
    LEFT JOIN relations.actions a ON a.id=h.action_id
    WHERE f.decision='confirmed' AND f.target_id IS NULL AND f.matched_id=$1
      AND f.part_id<>$1 AND NOT f.stale AND NOT f.opposed
      AND f.kind=ANY($2::text[]) AND a.method IS DISTINCT FROM 'rollback'
      AND (a.id IS NULL OR f.conditions='' OR h.public_text IS NOT NULL)
      AND NOT EXISTS (
        SELECT FROM relations.resolved_claims x WHERE x.id<>f.id
          AND ((x.owner_key=f.owner_key AND x.other_key=f.other_key) OR
               (x.owner_key=f.other_key AND x.other_key=f.owner_key))
          AND (x.kind=f.kind OR (x.directed_kind=f.directed_kind AND x.directed_kind IS NOT NULL))
          AND (x.decision='rejected' OR (x.decision='pending' AND (x.stale OR x.revision<>1))
            OR (x.decision='confirmed' AND (x.conditions IS DISTINCT FROM f.conditions OR x.quantity IS DISTINCT FROM f.quantity)))
      )
    ORDER BY f.id`,[targetPartId,matchKinds])).rows;
}

// A later exact catalogue entry can receive an already approved reference.
// Do not claim the match-job row before catalogue locks: the catalogue's
// own transaction can change the number and increment that job generation.
export async function attachRelationMatches(c:Client,targetPartId:string,generation?:string):Promise<number|null> {
  await c.query('SELECT pg_advisory_xact_lock(742001,19)');
  // Almost every number write has no approved reference. Probe the indexed
  // identities before loading evidence and checking the entire relation graph.
  const hasReferences=(await c.query(`SELECT FROM catalog.part_numbers n
    JOIN catalog.brands b ON b.id=n.brand_id
    JOIN relations.claims f ON catalog.strict_key(f.brand)=catalog.strict_key(b.name)
      AND catalog.strict_key(f.number)=n.strict_key
    WHERE n.part_id=$1 AND f.decision='confirmed' AND f.target_id IS NULL AND f.part_id<>$1 LIMIT 1`,
  [targetPartId])).rowCount;
  const initial=hasReferences?await matchingReferences(c,targetPartId):[];
  const locked=initial.length?await lock(c,[...new Set([targetPartId,...initial.map(item=>item.part_id)])],abort):null;
  if(generation!==undefined) {
    const job=(await c.query<{generation:string}>(`SELECT generation FROM relations.match_jobs
      WHERE part_id=$1 AND finished_at IS NULL FOR UPDATE`,[targetPartId])).rows[0];
    if(!job || job.generation!==generation) return null;
  }
  if(!locked) return 0;
  const candidates=await matchingReferences(c,targetPartId);
  validateTargets(candidates,locked,abort);
  const blocked=await cyclic(c,candidates);
  const items=candidates.filter(item=>!blocked.has(item.id));
  const groups=new Map<string,Match[]>();
  for(const item of items) {
    const group=groups.get(item.actor_id)??[];
    group.push(item);
    groups.set(item.actor_id,group);
  }
  for(const [actor,ready] of groups) {
    const id=randomUUID();
    await record(c,id,actor,'attach',{target_id:targetPartId},resultFor(id,ready,0));
    for(const item of ready) {
      await checkGraph(c,item,abort);
      await confirm(c,id,actor,item,'confirmed');
    }
  }
  return items.length;
}

type OriginalChange = {
  claim_id:string;part_id:string;run_id:string|null;revision_after:string;
  snapshot:{decision:string;target_id:string|null};public_text:Copy|null;
  method:string;
};

export async function undoRelations(c:Client,input:Rollback,actor:string,fail:Fail):Promise<Restored> {
  const prior=await priorResult<Restored>(c,input,actor,'rollback',fail);
  if(prior) return prior;
  const original=(await c.query<OriginalChange>(`SELECT i.claim_id,i.part_id,i.run_id,i.revision_after,i.snapshot,i.public_text,a.method
    FROM relations.changes i JOIN relations.actions a ON a.id=i.action_id
    WHERE i.action_id=$1 AND a.method<>'rollback' ORDER BY i.claim_id`,[input.action_id])).rows;
  if(!original.length) fail(404,'Операция связывания не найдена.');
  await lock(c,[...new Set(original.map(row=>row.part_id))],fail);
  const unchanged=(await c.query<{id:string}>(`SELECT f.id FROM relations.checked_claims f JOIN relations.changes i
    ON i.claim_id=f.id AND i.revision_after=f.revision
    WHERE i.action_id=$1 AND f.decision='confirmed' AND NOT f.stale`,[input.action_id])).rows;
  const currentIds=new Set(unchanged.map(row=>row.id));
  const restore=original.filter(row=>currentIds.has(row.claim_id));
  const result={action_id:input.command_id,restored:restore.length,skipped:original.length-restore.length};
  await record(c,input.command_id,actor,'rollback',input,result,input.action_id);
  for(const item of restore) {
    const attach=item.method==='attach';
    if(item.snapshot.target_id!==null || item.snapshot.decision!==(attach?'confirmed':'pending'))
      throw new Error('Invalid relation snapshot');
    const copy=attach?item.public_text:null;
    const saved=await c.query(`WITH previous AS MATERIALIZED (
      SELECT f.* FROM relations.claims f WHERE f.id=$1 AND f.revision=$2 AND f.decision='confirmed'
      FOR UPDATE OF f
    ), changed AS (
      UPDATE relations.claims f SET decision=$3,target_id=NULL,target_brand_id=NULL,target_primary=NULL,
        updated_by=$4,updated_at=clock_timestamp(),revision=f.revision+1 FROM previous p
        WHERE f.id=p.id RETURNING f.id,f.revision
    ) INSERT INTO relations.changes(action_id,claim_id,part_id,run_id,revision_after,snapshot,public_text)
      SELECT $5,p.id,p.part_id,p.run_id,u.revision,
        to_jsonb(p)||jsonb_build_object('revision',p.revision::text,'source_revision',p.source_revision::text),$6::jsonb
      FROM previous p JOIN changed u ON p.id=u.id`,
    [item.claim_id,item.revision_after,attach?'confirmed':'pending',actor,input.command_id,copy]);
    if(saved.rowCount!==1) throw new Error('Relation changed');
  }
  return result;
}

export async function relationHistory(c:Client,partId:string) {
  return {items:(await c.query(`SELECT a.id,a.method,a.created_at,a.rollback_of,a.rule,a.result,
    (SELECT count(*)::int FROM relations.changes x WHERE x.action_id=a.id) AS claims
    FROM relations.actions a WHERE EXISTS(
      SELECT FROM relations.changes i JOIN relations.claims f ON f.id=i.claim_id
      WHERE (i.action_id=a.id OR i.action_id=a.rollback_of)
        AND (i.part_id=$1 OR f.target_id=$1 OR i.snapshot->>'target_id'=$1::text))
    ORDER BY a.created_at DESC,a.id LIMIT 100`,[partId])).rows};
}
