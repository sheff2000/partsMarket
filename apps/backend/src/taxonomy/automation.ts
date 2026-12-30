import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import type { Fail } from '../catalog/routes.js';
import { isDeferred } from '../catalog/store.js';
import { assessClassification, classificationRule } from './assessment.js';
import { fingerprint } from './tree.js';
import { dictionary } from '../enrichment/drafts.js';
import { acceptGroupRule, type GroupRule } from './group-rule.js';

type Client = pg.PoolClient;
type Assessment = Awaited<ReturnType<typeof assessClassification>>;
type Apply = {command_id:string;parts:string[];token:string;reason:string};
type GroupSelection={parts:string[];rule:GroupRule};
type GroupApply=GroupSelection & Apply;
type Rollback = {command_id:string;action_id:string;reason:string};
type Applied = {action_id:string;applied:number;skipped:number};
type Restored = {action_id:string;restored:number;skipped:number};

export { classificationRule };

// The tree lock comes first in the classification editor. An exclusive lock
// also prevents changes to type names and recommendations during the commit.
async function lock(c:Client, parts:string[], fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock(742001,8)');
  const brands = await c.query<{id:string}>(`SELECT id FROM catalog.brands WHERE id IN
    (SELECT brand_id FROM catalog.parts WHERE id=ANY($1::uuid[])) ORDER BY id FOR SHARE`,[parts]);
  const locked = await c.query<{id:string;brand_id:string}>(
    'SELECT id,brand_id FROM catalog.parts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[parts]);
  const brandIds = new Set(brands.rows.map(row=>row.id));
  if(locked.rowCount!==parts.length || locked.rows.some(row=>!brandIds.has(row.brand_id)))
    fail(409,'Изменились данные деталей. Повторите расчёт.');
  // Dismissing or restoring a completed run is also possible outside the
  // editor's part lock, so lock those records before checking eligibility.
  await c.query(`SELECT id FROM enrichment.runs WHERE part_id=ANY($1::uuid[]) AND block='classification'
    ORDER BY id FOR SHARE`,[parts]);
  await c.query(`SELECT id FROM evidence.part_sources WHERE part_id=ANY($1::uuid[])
    ORDER BY id FOR SHARE`,[parts]);
  await c.query('SET LOCAL jit=off');
}

type State = {
  part_revision:string;brand_revision:string;brand_id:string;number:string;
  assignment: {revision:string;type_id:string|null}|null;
  categories: {category_id:string;is_primary:boolean}[];
};
async function snapshot(c:Client, part:string):Promise<State> {
  const state = (await c.query<State>(`SELECT p.revision AS part_revision,b.revision AS brand_revision,p.brand_id,n.number,
    (SELECT to_jsonb(a)||jsonb_build_object('revision',revision::text)
      FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id) AS assignment,
    coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.category_id)
      FROM taxonomy.part_categories l WHERE l.part_id=p.id),'[]'::jsonb) AS categories
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE p.id=$1`,[part])).rows[0];
  if(!state) throw new Error('Part missing');
  return state;
}

// Both preview and commit call the same assessment. The individual tokens
// cover the selected observations and their dictionary state.
export async function planClassification(c:Client, parts:string[]) {
  const items:Assessment[]=[];
  for(const part of [...new Set(parts)].sort()) items.push(await assessClassification(c,part));
  const summary={parts:items.length,ready:0,review:0,none:0};
  for(const item of items) summary[item.outcome]++;
  const token=fingerprint([classificationRule,items.map(item=>[item.part_id,item.token,item.outcome,
    item.type_id,item.category_ids,item.primary_id,item.reasons])]);
  return {rule:classificationRule,token,summary,items};
}

async function record(c:Client, id:string, actor:string, method:string, request:object, result:Applied|Restored, previous?:string) {
  await c.query(`INSERT INTO taxonomy.actions(id,actor_id,method,rule,request,result,rollback_of)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,actor,method,classificationRule,request,result,previous??null]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success','taxonomy.actions',$3,$4)`,[actor,'taxonomy.'+method,id,result]);
}

async function change(c:Client,id:string,part:string,run:string,before:State,after:State,assessment:object) {
  await c.query(`INSERT INTO taxonomy.changes(action_id,part_id,run_id,revision_after,before_state,after_state,assessment)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,part,run,after.assignment!.revision,before,after,assessment]);
}

async function commit(c:Client,id:string,actor:string,method:string,request:object,items:Assessment[]) {
  const ready=items.filter(item=>item.outcome==='ready');
  const result={action_id:id,applied:ready.length,skipped:items.length-ready.length};
  await record(c,id,actor,method,request,result);
  for(const item of ready) {
    if(!item.run_id || !item.type_id || !item.category_ids.length || !item.actor_id ||
      (item.primary_id && !item.category_ids.includes(item.primary_id)) ||
      new Set(item.category_ids).size!==item.category_ids.length)
      throw new Error('Incomplete classification assessment');
    const before=await snapshot(c,item.part_id);
    if(before.assignment || before.categories.length) throw new Error('Classification changed');
    await c.query(`INSERT INTO taxonomy.part_type_assignments(part_id,type_id,created_by,updated_at)
      VALUES($1,$2,$3,clock_timestamp())`,[item.part_id,item.type_id,actor]);
    await c.query(`INSERT INTO taxonomy.part_categories(part_id,category_id,created_by,is_primary)
      SELECT $1,id,$3,coalesce(id=$4::uuid,false) FROM unnest($2::uuid[]) AS selected(id)`,
      [item.part_id,item.category_ids,actor,item.primary_id]);
    const after=await snapshot(c,item.part_id);
    await change(c,id,item.part_id,item.run_id,before,after,item);
  }
  return result;
}

async function priorResult<T extends Applied|Restored>(c:Client,input:Apply|Rollback|GroupApply,actor:string,method:string,fail:Fail) {
  // Identical retries return the recorded result, including after a rollback.
  await c.query('SELECT pg_advisory_xact_lock(742046,hashtext($1))',[input.command_id]);
  const prior=(await c.query<{result:T;same:boolean}>(`SELECT result,
    actor_id=$2 AND method=$3 AND request=$4::jsonb AS same FROM taxonomy.actions WHERE id=$1`,
    [input.command_id,actor,method,input])).rows[0];
  if(prior && !prior.same) fail(409,'Номер операции уже занят.');
  return prior?.result;
}

export async function applyClassification(c:Client,input:Apply,actor:string,fail:Fail):Promise<Applied> {
  const parts=[...new Set(input.parts)].sort();
  input={...input,parts};
  const prior=await priorResult<Applied>(c,input,actor,'batch',fail);
  if(prior) return prior;
  await lock(c,parts,fail);
  const plan=await planClassification(c,parts);
  if(plan.token!==input.token) fail(409,'Изменились сведения или рубрикатор. Повторите расчёт.');
  if(!plan.summary.ready) fail(409,'Нет однозначных предложений для сохранения.');
  return commit(c,input.command_id,actor,'batch',input,plan.items);
}

async function groupContext(c:Client,input:GroupSelection,fail:Fail) {
  // Match the snapshot/tree lock order of the group-rule editor.
  await c.query('SELECT pg_advisory_xact_lock_shared(742001,12)');
  await lock(c,input.parts,fail);
  const pending=await c.query(`SELECT p.part_id FROM taxonomy.pending p JOIN enrichment.runs r ON r.id=p.run_id
    WHERE p.part_id=ANY($1::uuid[]) AND catalog.strict_key(r.result->>'part_type')=catalog.strict_key($2)
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.part_id AND d.deferred_at IS NOT NULL)`,
    [input.parts,input.rule.proposed_type]);
  if(pending.rowCount!==input.parts.length) fail(409,'Группа предложений изменилась. Обновите список.');
  const before=await planClassification(c,input.parts);
  return fingerprint([before.token,input.rule,await dictionary(c)]);
}

function groupResult(context:string,plan:Awaited<ReturnType<typeof planClassification>>) {
  // Newly created rows receive different IDs in the preview and apply
  // transactions. Compare the concrete paths and individual decisions.
  const token=fingerprint([context,plan.items.map(item=>[item.part_id,item.outcome,item.type_name,
    item.category_paths.map(path=>JSON.stringify(path)).sort(),[...item.reasons].sort()])]);
  return {token,summary:plan.summary,items:plan.items.map(item=>({part_id:item.part_id,brand:item.brand,number:item.number,
    outcome:item.outcome,type_name:item.type_name,category_paths:item.category_paths,reasons:item.reasons,
    review_context:item.review_context}))};
}

export async function previewGroupClassification(c:Client,input:GroupSelection,actor:string,fail:Fail) {
  const context=await groupContext(c,input,fail);
  // Exercise the same rule and per-part assessment without committing any
  // dictionary entries, assignments or history during the preview.
  await c.query('SAVEPOINT taxonomy_group_preview');
  try {
    await acceptGroupRule(c,input.rule,actor,fail,true);
    return groupResult(context,await planClassification(c,input.parts));
  } finally {
    await c.query('ROLLBACK TO SAVEPOINT taxonomy_group_preview');
    await c.query('RELEASE SAVEPOINT taxonomy_group_preview');
  }
}

export async function applyGroupClassification(c:Client,input:GroupApply,actor:string,fail:Fail):Promise<Applied> {
  input={...input,parts:[...new Set(input.parts)].sort()};
  const prior=await priorResult<Applied>(c,input,actor,'batch',fail);
  if(prior) return prior;
  const context=await groupContext(c,input,fail);
  await acceptGroupRule(c,input.rule,actor,fail);
  const plan=await planClassification(c,input.parts);
  if(groupResult(context,plan).token!==input.token)
    fail(409,'Изменились сведения или рубрикатор. Повторите расчёт.');
  return commit(c,input.command_id,actor,'batch',input,plan.items);
}

// Invoked only by the worker, which consumes jobs produced by completed runs.
export async function applyClassificationRun(c:Client,runId:string):Promise<number|null> {
  const query=`SELECT part_id,started_by,origin FROM enrichment.runs WHERE id=$1
    AND block='classification' AND status='completed' AND dismissed_at IS NULL AND origin IN ('api','codex_mcp')`;
  const run=(await c.query<{part_id:string;started_by:string;origin:string}>(query,[runId])).rows[0];
  if(!run) return 0;
  await lock(c,[run.part_id],()=>{throw new Error('Part changed');});
  if(await isDeferred(c,run.part_id)) return null;
  if(!(await c.query(query,[runId])).rowCount) return 0;
  const item=await assessClassification(c,run.part_id);
  if(item.outcome!=='ready' || item.run_id!==runId || item.actor_id!==run.started_by) return 0;
  return (await commit(c,randomUUID(),run.started_by,run.origin,{run_id:runId,token:item.token},[item])).applied;
}

export async function undoClassification(c:Client,input:Rollback,actor:string,fail:Fail):Promise<Restored> {
  const prior=await priorResult<Restored>(c,input,actor,'rollback',fail);
  if(prior) return prior;
  const original=(await c.query<{part_id:string;run_id:string;after_state:State}>(`SELECT c.part_id,c.run_id,c.after_state
    FROM taxonomy.changes c JOIN taxonomy.actions a ON a.id=c.action_id
    WHERE c.action_id=$1 AND a.method<>'rollback' ORDER BY c.part_id`,[input.action_id])).rows;
  if(!original.length) fail(404,'Операция классификации не найдена.');
  await lock(c,original.map(row=>row.part_id),fail);
  const restorable=[];
  for(const item of original) {
    const current=await snapshot(c,item.part_id);
    if(isDeepStrictEqual(current,item.after_state)) restorable.push({item,current});
  }
  const result={action_id:input.command_id,restored:restorable.length,skipped:original.length-restorable.length};
  await record(c,input.command_id,actor,'rollback',input,result,input.action_id);
  for(const {item,current} of restorable) {
    // Keep the empty assignment with a new revision so a future job cannot
    // repeat the reverted decision. A manual edit remains possible.
    const updated=await c.query(`UPDATE taxonomy.part_type_assignments SET type_id=NULL,created_by=$2,
      updated_at=clock_timestamp(),created_at=clock_timestamp(),revision=revision+1
      WHERE part_id=$1 AND revision=$3`,[item.part_id,actor,current.assignment!.revision]);
    if(updated.rowCount!==1) throw new Error('Classification changed');
    await c.query('DELETE FROM taxonomy.part_categories WHERE part_id=$1',[item.part_id]);
    const after=await snapshot(c,item.part_id);
    await change(c,input.command_id,item.part_id,item.run_id,current,after,{rollback_of:input.action_id});
  }
  return result;
}

export async function classificationHistory(c:Client,partId:string) {
  return {items:(await c.query(`SELECT a.id,a.method,a.created_at,a.rollback_of,a.rule,a.result,
    (SELECT count(*)::int FROM taxonomy.changes x WHERE x.action_id=a.id) AS parts
    FROM taxonomy.actions a
    WHERE EXISTS(SELECT FROM taxonomy.changes i WHERE i.part_id=$1
      AND (i.action_id=a.id OR i.action_id=a.rollback_of))
    ORDER BY a.created_at DESC,a.id LIMIT 100`,[partId])).rows};
}
