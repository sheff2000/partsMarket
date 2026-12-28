import { rematch, planRematch, saveRematched } from './rematch.js';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Fail, Route } from '../catalog/routes.js';
import { hasOriginalProof, ruleVersion } from './assessment.js';
import { canApproveTogether } from './manual-review.js';
import { ensureStandardSpecificationTranslations } from './standard-translations.js';
import { specConflicts } from './conflicts.js';
import { assessParts, definitions, typeTerms } from './report.js';
import { deletedNamesForType, deletedParameterNames, deletedTypeTerms, withoutDeletedAttributes } from './vocabulary.js';
import { applyProposalRules, noProposalRules, proposalRules } from './proposal-rules.js';

const id=z.uuid().transform(s=>s.toLowerCase());
const revision=z.string().regex(/^[1-9]\d{0,18}$/).refine(s=>BigInt(s)<=9223372036854775807n);
const field={part_id:id,parameter_id:id};
const rollbackScope=z.discriminatedUnion('scope',[
  z.strictObject({scope:z.literal('value'),...field}),
  z.strictObject({scope:z.literal('block'),part_id:id}),
  z.strictObject({scope:z.literal('run'),run_id:id}),
  z.strictObject({scope:z.literal('batch'),batch_id:id}),
  z.strictObject({scope:z.literal('rematch'),rematch_id:id}),
  z.strictObject({scope:z.literal('stage'),stage_id:id}),
]);
export const selection=z.discriminatedUnion('kind',[
  rematch,
  z.strictObject({kind:z.literal('stage'),parts:z.array(id).min(1).max(100)
    .refine(a=>new Set(a).size===a.length).transform(a=>a.sort()),
    exclude:z.array(z.strictObject(field)).max(200).optional(),
    review_fields:z.array(z.strictObject(field)).min(1).max(200).optional()}),
  z.strictObject({kind:z.literal('publish'),stage_id:id}),
  z.strictObject({kind:z.literal('revoke'),...field}),
  z.strictObject({kind:z.literal('restore'),...field,revision}),
  z.strictObject({kind:z.literal('rollback'),target:rollbackScope}),
]);
const command=z.strictObject({selection,command_id:id,token:z.string().regex(/^[a-f0-9]{64}$/),
  reason:z.string().trim().min(1).max(500).refine(s=>!s.includes('\0'))});
type Selection=z.infer<typeof selection>;
type Ref={id:string;revision:string;valid:boolean};
type Version={revision:string;state:string;value:string|null;note:string;reviewed:boolean;stale:boolean;sources:Ref[]};
type Row={
  part_id:string;brand:string;number:string;part_revision:string;brand_revision:string;type_id:string|null;
  parameter_id:string;name:string;unit:string;identification:boolean;global_aliases:string[];
  run_id:string|null;batch_id:string|null;stage_id:string|null;published_by_stage:string|null;
  evidence_level:string|null;stage_automatic:boolean;stage_review:boolean;
  current:Version;target:Version|null;proposal:pg.QueryResultRow[]|null;
};
const stageId=(d:Selection)=>d.kind==='publish'?d.stage_id:
  d.kind==='rollback' && d.target.scope==='stage'?d.target.stage_id:null;

async function partIds(c:pg.PoolClient,d:Selection) {
  if(d.kind==='stage'||d.kind==='rematch') return d.parts;
  if(d.kind==='restore'||d.kind==='revoke') return [d.part_id];
  if(d.kind==='rollback' && 'part_id' in d.target) return [d.target.part_id];
  if(d.kind==='rollback' && d.target.scope==='rematch')
    return (await c.query<{part_id:string}>(`SELECT DISTINCT part_id FROM specs.action_items
      WHERE kind='rematch' AND action_id=$1 ORDER BY part_id`,[d.target.rematch_id])).rows.map(r=>r.part_id);
  const group=stageId(d);
  if(group) return (await c.query<{part_id:string}>(`SELECT DISTINCT part_id FROM specs.action_items
    WHERE kind='stage' AND action_id=$1 ORDER BY part_id`,[group])).rows.map(r=>r.part_id);
  if(d.kind!=='rollback') return [];
  const t=d.target;
  if(t.scope!=='run' && t.scope!=='batch') return [];
  const byRun=t.scope==='run';
  return (await c.query<{part_id:string}>(`SELECT DISTINCT part_id FROM enrichment.runs
    WHERE block='specifications' AND ${byRun?'id':'batch_id'}=$1 ORDER BY part_id`,
    [byRun?t.run_id:t.batch_id])).rows.map(r=>r.part_id);
}

// Compare the original identity and each pinned source revision. A new URL
// or accepted source revision cannot stand in for an earlier observation.
const version=(alias:'h'|'old')=>`CASE WHEN ${alias}.revision IS NOT NULL THEN jsonb_build_object(
  'revision',${alias}.revision::text,'state',${alias}.snapshot->>'state','value',${alias}.snapshot->>'value',
  'note',${alias}.snapshot->>'note','reviewed',${alias}.snapshot->>'reviewed_at' IS NOT NULL,
  'stale',(${alias}.snapshot->>'brand_id')::uuid<>b.id OR catalog.strict_key(${alias}.snapshot->>'brand_name')<>catalog.strict_key(b.name)
    OR catalog.strict_key(${alias}.snapshot->>'number')<>n.strict_key,
  'sources',ARRAY(SELECT jsonb_build_object('id',l.source_id,'revision',l.source_revision::text,
    'valid',s.revision=l.source_revision AND s.decision<>'rejected' AND s.brand_id=b.id
      AND catalog.strict_key(s.brand_name)=catalog.strict_key(b.name) AND catalog.strict_key(s.number)=n.strict_key
      AND EXISTS(SELECT FROM evidence.source_versions sv WHERE sv.part_id=l.part_id
        AND sv.source_id=l.source_id AND sv.revision=l.source_revision))
    FROM specs.version_sources l JOIN evidence.part_sources s ON s.id=l.source_id
    WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id AND l.value_revision=${alias}.revision
    ORDER BY l.source_id)) END`;

async function loadRows(c:pg.PoolClient,ids:string[],d:Selection) {
  const parameter='parameter_id' in d?d.parameter_id:
    d.kind==='rollback' && d.target.scope==='value'?d.target.parameter_id:null;
  const {rows}=await c.query<Row>(`SELECT p.id AS part_id,b.name AS brand,n.number,p.revision AS part_revision,assignment.type_id,
    b.revision AS brand_revision,v.parameter_id,f.name,f.unit,f.identification,f.global_aliases,v.run_id,r.batch_id,
    stage.action_id AS stage_id,stage.evidence_level,
    coalesce(staged.request->>'automatic'='true',false) AS stage_automatic,
    coalesce(staged.request->'selection' ? 'review_fields',false) AS stage_review,
    publication.request->'selection'->>'stage_id' AS published_by_stage,
    ${version('h')} AS current,${version('old')} AS target,
    (SELECT CASE WHEN seen_at IS NULL AND dismissed_at IS NULL THEN result->'attributes' END FROM enrichment.runs
      WHERE part_id=p.id AND block='specifications' AND status='completed' AND brand_id=b.id
        AND catalog.strict_key(brand)=catalog.strict_key(b.name) AND catalog.strict_key(number)=n.strict_key
      ORDER BY started_at DESC,id DESC LIMIT 1) AS proposal
    FROM specs.part_values v JOIN catalog.parts p ON p.id=v.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN taxonomy.part_type_assignments assignment ON assignment.part_id=p.id
    JOIN specs.active_parameters f ON f.id=v.parameter_id
    JOIN specs.value_versions h ON h.part_id=v.part_id AND h.parameter_id=v.parameter_id AND h.revision=v.revision
    LEFT JOIN specs.value_versions old ON old.part_id=v.part_id AND old.parameter_id=v.parameter_id AND old.revision=$3
    LEFT JOIN enrichment.runs r ON r.id=v.run_id
    LEFT JOIN specs.action_items stage ON stage.part_id=v.part_id AND stage.parameter_id=v.parameter_id
      AND stage.kind='stage' AND ($4::uuid IS NULL AND stage.revision_after=v.revision OR stage.action_id=$4)
    LEFT JOIN specs.actions staged ON staged.id=stage.action_id
    LEFT JOIN specs.action_items released ON released.part_id=v.part_id AND released.parameter_id=v.parameter_id
      AND released.kind='publish' AND released.revision_after=v.revision
    LEFT JOIN specs.actions publication ON publication.id=released.action_id
    WHERE v.part_id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR v.parameter_id=$2)
      AND ($4::uuid IS NULL OR stage.action_id IS NOT NULL)
      AND ($5::uuid IS NULL OR EXISTS (SELECT FROM specs.action_items i WHERE i.kind='rematch'
        AND i.action_id=$5 AND i.part_id=v.part_id AND i.parameter_id=v.parameter_id))
    ORDER BY v.part_id,v.parameter_id`,[ids,parameter,
    d.kind==='restore'?d.revision:null,stageId(d),d.kind==='rollback' && d.target.scope==='rematch'?d.target.rematch_id:null]);
  const deleted=await deletedParameterNames(c);
  const idsByType=[...new Set(rows.map(row=>row.type_id))];
  const typeIds=idsByType.filter((id):id is string=>!!id);
  const terms=await deletedTypeTerms(c,typeIds);
  const rules=await proposalRules(c,idsByType);
  const active=[...rules.values()].some(r=>r.ignored.length || r.mappings.length);
  const parameters=active?await definitions(c):[];
  const mappedTerms=active?await typeTerms(c,typeIds,parameters):new Map();
  const proposals=new Map<string,pg.QueryResultRow[]>();
  for(const row of rows) if(Array.isArray(row.proposal)) {
    if(!proposals.has(row.part_id)) proposals.set(row.part_id,applyProposalRules(
      withoutDeletedAttributes(row.proposal,deletedNamesForType(deleted,terms,row.type_id)),
      rules.get(row.type_id)??noProposalRules,parameters,row.type_id?mappedTerms.get(row.type_id):undefined));
    row.proposal=proposals.get(row.part_id)!;
  }
  return rows;
}

function visible(row:Row) {
  const v=row.current;
  return v.reviewed && !v.stale && v.sources.every(s=>s.valid) && v.state!=='na' &&
    !specConflicts([{...v,name:row.name,unit:row.unit,global_aliases:row.global_aliases}],row.proposal??[]).includes(row.name.trim().replace(/\s+/g,' ').toLowerCase());
}

type Decision=Awaited<ReturnType<typeof assessParts>>[number]['items'][number];
function skipReason(d:Selection,row:Row,assessment?:Decision,automatic=false) {
  const v=row.current;
  if(d.kind==='restore') {
    if(!row.target || BigInt(row.target.revision)>=BigInt(v.revision)) return 'not_earlier';
    if(row.target.stale || row.target.sources.some(s=>!s.valid)) return 'stale_version';
    return null;
  }
  if(d.kind==='revoke') return v.reviewed?null:'not_reviewed';
  if(d.kind==='rollback') {
    if(d.target.scope==='rematch') return row.run_id && v.revision==='1' && !v.reviewed?null:'protected';
    if(d.target.scope==='stage' && row.published_by_stage===d.target.stage_id) return null;
    if(d.target.scope!=='stage' && row.published_by_stage) return null;
    return row.run_id && v.revision==='1' && !v.reviewed?null:'protected';
  }
  if(d.kind==='stage' && row.stage_id) return 'already_staged';
  if(v.revision!=='1' || v.reviewed || !row.run_id) return 'protected';
  if(v.stale || !v.sources.length || v.sources.some(s=>!s.valid)) return 'stale_version';
  const explicit=d.kind==='stage' && !!d.review_fields || d.kind==='publish' && row.stage_review;
  const strict=automatic || d.kind==='publish' && row.stage_automatic;
  if(explicit) {
    if(!assessment || !canApproveTogether(assessment)) return assessment?.reasons[0]??'not_eligible';
    if(specConflicts([{...v,name:row.name,unit:row.unit,global_aliases:row.global_aliases}],row.proposal??[])
      .includes(row.name.trim().replace(/\s+/g,' ').toLowerCase())) return 'storefront_conflict';
    if(d.kind==='publish' && row.evidence_level!=='exact') return 'evidence_changed';
    return null;
  }
  if(assessment?.outcome!=='exact' && assessment?.outcome!=='legacy')
    return assessment?.reasons[0]??'not_eligible';
  if(strict && (assessment.outcome!=='exact' || !hasOriginalProof(assessment))) return 'incomplete_evidence';
  if(d.kind==='publish' && row.evidence_level!==assessment.outcome) return 'evidence_changed';
  return null;
}

export async function lockSpecificationParts(c:pg.PoolClient,ids:string[],fail:Fail) {
  if(!ids.length || ids.length>100) fail(404,'Не найдена подходящая группа характеристик.');
  // Same lock order as the editor. Prevent changes to references and review
  // decisions between the second assessment and commit.
  const brands=await c.query(`SELECT id FROM catalog.brands WHERE id IN
    (SELECT brand_id FROM catalog.parts WHERE id=ANY($1)) ORDER BY id FOR SHARE`,[ids]);
  const parts=await c.query('SELECT id,brand_id FROM catalog.parts WHERE id=ANY($1) ORDER BY id FOR UPDATE',[ids]);
  if(parts.rowCount!==ids.length) fail(404,'Деталь недоступна.');
  const lockedBrands=new Set(brands.rows.map(b=>b.id));
  if(parts.rows.some(p=>!lockedBrands.has(p.brand_id))) fail(409,'Бренд изменился. Повторите расчёт.');
  await c.query(`SELECT id FROM enrichment.runs WHERE part_id=ANY($1) AND block='specifications'
    ORDER BY id FOR SHARE`,[ids]);
  await c.query(`SELECT id FROM taxonomy.part_types WHERE id IN
    (SELECT type_id FROM taxonomy.part_type_assignments WHERE part_id=ANY($1)) ORDER BY id FOR SHARE`,[ids]);
  await c.query('SELECT pg_advisory_xact_lock_shared(742042,0)');
}

export async function planAction(c:pg.PoolClient,d:Selection,fail:Fail,automatic=false) {
  const ids=await partIds(c,d);
  await lockSpecificationParts(c,ids,fail);
  if(d.kind==='rematch') return planRematch(c,d,fail);
  const deferred=new Set((await c.query<{part_id:string}>(`SELECT part_id FROM catalog.part_deferrals
    WHERE part_id=ANY($1::uuid[]) AND deferred_at IS NOT NULL`,[ids])).rows.map(row=>row.part_id));
  const skipDeferred=!automatic&&(d.kind==='stage'||d.kind==='publish');
  await c.query(`SELECT id FROM specs.parameters WHERE merged_into IS NULL AND deleted_at IS NULL AND id IN (
    SELECT parameter_id FROM specs.part_values WHERE part_id=ANY($1)) ORDER BY id FOR SHARE`,[ids]);
  const decisions=new Map<string,Decision>();
  const extra=[];
  const excluded=new Set<string>();
  const reviewed=new Set<string>();
  if(d.kind==='stage') {
    for(const f of d.exclude??[]) {
      const key=f.part_id+f.parameter_id;
      if(!ids.includes(f.part_id) || excluded.has(key)) fail(400,'Проверьте исключённые характеристики.');
      excluded.add(key);
    }
    if(d.review_fields) {
      if(automatic || d.exclude?.length) fail(400,'Проверьте выбранные характеристики.');
      for(const f of d.review_fields) {
        const key=f.part_id+f.parameter_id;
        if(!ids.includes(f.part_id) || reviewed.has(key)) fail(400,'Проверьте выбранные характеристики.');
        reviewed.add(key);
      }
    }
  }
  if(d.kind==='stage'||d.kind==='publish') {
    const assessments=await assessParts(c,ids);
    for(const a of assessments) for(const item of a.items)
      if(item.parameter_id) decisions.set(a.part_id+item.parameter_id,item);
    // A conflict can prevent creation of a draft entirely. Keep these
    // proposals visible in the preview but out of the writable selection.
    if(d.kind==='stage') {
      const labels=await c.query(`SELECT p.id AS part_id,b.name AS brand,n.number FROM catalog.parts p
        JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
        WHERE p.id=ANY($1) ORDER BY p.id`,[ids]);
      const byPart=new Map(assessments.map(a=>[a.part_id,a]));
      for(const part of labels.rows) {
        if(skipDeferred&&deferred.has(part.part_id)) {
          extra.push({...part,status:'deferred'});
          continue;
        }
        const assessment=byPart.get(part.part_id);
        if(!assessment?.items.length) extra.push({...part,status:assessment?.status??'no_research'});
        else for(const item of assessment.items) if(!item.current)
          extra.push({...part,name:item.parameter,parameter_id:item.parameter_id,reasons:item.reasons,
            claims:item.claims,sources:item.evidence,outcome:item.outcome});
      }
    }
  }
  const rows=await loadRows(c,ids,d);
  const items=[];
  for(const row of rows) {
    if(d.kind==='rollback' && ((d.target.scope==='run' && row.run_id!==d.target.run_id) ||
      (d.target.scope==='batch' && row.batch_id!==d.target.batch_id))) continue;
    const key=row.part_id+row.parameter_id;
    if(d.kind==='stage' && d.review_fields && !reviewed.has(key)) continue;
    const decision=decisions.get(key);
    const held=deferred.has(row.part_id);
    const skip=skipDeferred&&held?'deferred':skipReason(d,row,decision,automatic)??(excluded.has(key)?'excluded':null);
    const explicit=d.kind==='stage' && !!d.review_fields || d.kind==='publish' && row.stage_review;
    const clear=d.kind==='rollback' && d.target.scope!=='stage';
    const target=d.kind==='restore'?row.target:row.current;
    const before=!held&&visible(row);
    const after=skip || d.kind==='stage'?before:d.kind==='publish'&&!held;
    const {proposal,...info}=row;
    items.push({...info,skip,clear,public_before:before,public_after:after,
      evidence_level:explicit && !skip?'exact':decision?.would_enter_storefront?decision.outcome:row.evidence_level,
      value_after:skip?row.current.value:clear?null:target?.value??null,
      state_after:skip?row.current.state:clear?'unknown':target?.state,
      sources:decision?.evidence,claims:decision?.claims,reasons:decision?.reasons,outcome:decision?.outcome});
  }
  const changed=items.filter(i=>!i.skip);
  const summary={parts:ids.length,changed:changed.length,skipped:items.length-changed.length,
    exact:changed.filter(i=>i.evidence_level==='exact').length,legacy:changed.filter(i=>i.evidence_level==='legacy').length,
    shown:changed.filter(i=>!i.public_before && i.public_after).length,
    hidden:changed.filter(i=>i.public_before && !i.public_after).length};
  const token=createHash('sha256').update(JSON.stringify([ruleVersion,d,items,extra,automatic])).digest('hex');
  return {kind:d.kind,rule:ruleVersion,token,summary,items,extra};
}

type Plan=Awaited<ReturnType<typeof planAction>>;

// Keep the original page revisions when withdrawing a stale confirmation.
// A rollback to a specific version is always a draft, never a new approval.
async function saveItems(c:pg.PoolClient,d:Selection,plan:Plan,actor:string,action:string,fail:Fail) {
  if(plan.kind==='rematch') return saveRematched(c,plan,actor,action,fail);
  const items=plan.items.filter(i=>!i.skip).map(i=>({
    part_id:i.part_id,parameter_id:i.parameter_id,revision:i.current.revision,
    source_revision:i.target?.revision??i.current.revision,clear:i.clear,run_id:i.run_id,level:i.evidence_level,
  }));
  const input=`WITH input AS (SELECT * FROM jsonb_to_recordset($1::jsonb)
    AS i(part_id uuid,parameter_id uuid,revision bigint,source_revision bigint,clear boolean,run_id uuid,level text))`;
  const data=JSON.stringify(items);
  if(d.kind!=='stage') {
    const updated=await c.query(`${input} UPDATE specs.part_values v SET
      state=CASE WHEN i.clear THEN 'unknown' ELSE h.snapshot->>'state' END,
      value=CASE WHEN NOT i.clear THEN h.snapshot->>'value' END,
      note=CASE WHEN i.clear THEN '' ELSE h.snapshot->>'note' END,
      brand_id=(h.snapshot->>'brand_id')::uuid,brand_name=h.snapshot->>'brand_name',number=h.snapshot->>'number',
      updated_by=$2,updated_at=clock_timestamp(),revision=v.revision+1,
      reviewed_by=CASE WHEN $3 THEN $2::uuid END,reviewed_at=CASE WHEN $3 THEN clock_timestamp() END
      FROM input i JOIN specs.value_versions h ON h.part_id=i.part_id AND h.parameter_id=i.parameter_id
        AND h.revision=i.source_revision
      WHERE v.part_id=i.part_id AND v.parameter_id=i.parameter_id AND v.revision=i.revision`,[data,actor,d.kind==='publish']);
    if(updated.rowCount!==items.length) fail(409,'Состав значений изменился. Повторите расчёт.');
    await c.query(`${input} DELETE FROM specs.value_sources l USING input i
      WHERE l.part_id=i.part_id AND l.parameter_id=i.parameter_id`,[data]);
    await c.query(`${input} INSERT INTO specs.value_sources(part_id,parameter_id,source_id,source_revision)
      SELECT i.part_id,i.parameter_id,l.source_id,l.source_revision FROM input i
      JOIN specs.version_sources l ON l.part_id=i.part_id AND l.parameter_id=i.parameter_id
        AND l.value_revision=i.source_revision WHERE NOT i.clear`,[data]);
  }
  await c.query(`${input} INSERT INTO specs.action_items
    (action_id,kind,part_id,parameter_id,revision_before,revision_after,evidence_level,run_id)
    SELECT $2,$3,part_id,parameter_id,revision,revision+CASE WHEN $3='stage' THEN 0 ELSE 1 END,level,run_id
    FROM input`,[data,action,d.kind]);
}

// The HTTP editor and authorized local maintenance use identical decisions,
// revision checks, journal entries and idempotency keys.
export async function applySpecificationAction(c:pg.PoolClient,raw:unknown,actorId:string,fail:Fail,sessionId:string|null=null,automatic=false) {
  const input=command.parse(raw);
  const {selection:d,command_id,token,reason}=input;
  const request={...input,...(automatic?{automatic:true}:{})};
  await c.query('SELECT pg_advisory_xact_lock(742041,hashtext($1))',[command_id]);
  const prior=(await c.query(`SELECT result,actor_id=$2 AND request=$3::jsonb AS same
    FROM specs.actions WHERE id=$1`,[command_id,actorId,request])).rows[0];
  if(prior) {
    if(!prior.same) fail(409,'Этот ключ уже использован для другой операции.');
    return prior.result;
  }
  const plan=await planAction(c,d,fail,automatic);
  if(plan.token!==token) fail(409,'Данные изменились. Сверьте новый расчёт перед подтверждением.');
  if(!plan.summary.changed) fail(409,'Нет подходящих значений для изменения.');
  const result={command_id,kind:d.kind,summary:plan.summary,
    skipped:plan.items.filter(i=>i.skip).map(({part_id,parameter_id,skip})=>({part_id,parameter_id,skip}))};
  await c.query(`INSERT INTO specs.actions(id,actor_id,kind,request,result,reason,rule)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,[command_id,actorId,d.kind,request,result,reason,plan.rule]);
  await saveItems(c,d,plan,actorId,command_id,fail);
  await c.query(`INSERT INTO staff.audit_events(occurred_at,actor_user_id,actor_session_id,event_code,
    outcome,resource_type,resource_id,details) VALUES(clock_timestamp(),$1,$2,$3,'success','specs.actions',$4,$5)`,
    [actorId,sessionId,'specs.action.'+d.kind,command_id,{reason,rule:plan.rule,summary:JSON.stringify(plan.summary),...(automatic?{automatic:true}:{})}]);
  return result;
}


// Both operations are committed together and remain visible to the ordinary
// history/rollback API. The HTTP action schema cannot set automatic=true.
export async function publishExactDrafts(c:pg.PoolClient,part:string,actor:string,fail:Fail) {
  const stage={kind:'stage' as const,parts:[part]};
  const planned=await planAction(c,stage,fail,true);
  if(!planned.summary.changed) return 0;
  const stageId=randomUUID();
  await applySpecificationAction(c,{selection:stage,command_id:stageId,token:planned.token,
    reason:'Автоматическое подтверждение по точному артикулу и сохранённому источнику'},actor,fail,null,true);
  const release={kind:'publish' as const,stage_id:stageId};
  const plan=await planAction(c,release,fail,true);
  if(plan.summary.changed!==planned.summary.changed) fail(409,'Состав автоматического назначения изменился.');
  await applySpecificationAction(c,{selection:release,command_id:randomUUID(),token:plan.token,
    reason:'Автоматическая публикация подтверждённых характеристик'},actor,fail,null,true);
  await ensureStandardSpecificationTranslations(c,part,actor,plan.items.filter(i=>!i.skip).map(i=>i.parameter_id));
  return plan.summary.changed;
}

export function registerActions(route:Route,fail:Fail) {
  route('get','/api/specifications/actions/stages','catalog.read',async(c,req)=>{
    const {page,method}=z.strictObject({page:z.coerce.number().int().min(1).max(1000000).default(1),
      method:z.enum(['auto','manual']).optional()}).parse(req.query);
    if(!(await c.query("SELECT to_regclass('specs.actions') IS NOT NULL AS ready")).rows[0].ready)
      return {available:false,stages:[],more:false};
    const {rows}=await c.query(`WITH stages AS (
      SELECT a.id,a.created_at,u.display_name AS author,a.rule,a.reason,a.result->'summary' AS summary,
        coalesce(a.request->>'automatic'='true',false) AS automatic,
        (a.request->'selection' ? 'review_fields') AS explicit_review
      FROM specs.actions a JOIN staff.users u ON u.id=a.actor_id
      WHERE a.kind='stage' AND ($2::text IS NULL OR coalesce(a.request->>'automatic'='true',false)=($2='auto'))
        ORDER BY a.created_at DESC,a.id DESC LIMIT 21 OFFSET $1
    )
    SELECT s.*,counts.* FROM stages s CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE i.revision_after=v.revision AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=i.part_id AND d.deferred_at IS NOT NULL))::int AS pending,
        count(*) FILTER (WHERE published.request->'selection'->>'stage_id'=s.id::text)::int AS released
      FROM specs.action_items i JOIN specs.part_values v USING(part_id,parameter_id)
      JOIN specs.active_parameters f ON f.id=v.parameter_id
      LEFT JOIN specs.action_items j ON j.part_id=v.part_id AND j.parameter_id=v.parameter_id
        AND j.kind='publish' AND j.revision_after=v.revision
      LEFT JOIN specs.actions published ON published.id=j.action_id WHERE i.action_id=s.id
    ) counts ORDER BY s.created_at DESC,s.id DESC`,[(page-1)*20,method??null]);
    const automation=(await c.query("SELECT to_regclass('specs.jobs') IS NOT NULL AS ready")).rows[0].ready?
      (await c.query(`SELECT count(*) FILTER(WHERE finished_at IS NULL)::int AS pending,
        count(*) FILTER(WHERE finished_at IS NOT NULL AND applied IS NULL)::int AS failed FROM specs.jobs j
        WHERE NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)`)).rows[0]:null;
    const failures=automation?.failed?(await c.query(`SELECT j.part_id,b.name AS brand,n.number,
      'Расчёт не завершён после повторных попыток.' AS error FROM specs.jobs j
      JOIN catalog.parts p ON p.id=j.part_id JOIN catalog.brands b ON b.id=p.brand_id
      JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE j.finished_at IS NOT NULL AND j.applied IS NULL
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)
      ORDER BY j.finished_at DESC,j.part_id LIMIT 20`)).rows:[];
    return {available:true,stages:rows.slice(0,20),more:rows.length>20,automation:automation?{...automation,failures}:null};
  });
  for(const mode of ['preview','apply']) {
    route('post','/api/specifications/actions/'+mode,'catalog.manage',async(c,req,_res,actor)=>{
      if(!actor.permissions.includes('catalog.read')) fail(403);
      if(!(await c.query("SELECT to_regclass('specs.actions') IS NOT NULL AS ready")).rows[0].ready)
        fail(409,'Операции доступны в отдельной БД v2 с миграцией 0041.');
      await c.query('SET LOCAL jit=off');
      if(mode==='preview') {
        const plan=await planAction(c,selection.parse(req.body),fail);
        const {rule,token,summary,items}=plan;
        return {rule,token,summary,items,extra:plan.kind==='stage'?plan.extra:undefined};
      }
      return applySpecificationAction(c,req.body,actor.id,fail,actor.sessionId);
    });
  }
}
