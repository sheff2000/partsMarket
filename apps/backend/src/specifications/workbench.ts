import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Audit, Fail, Route } from '../catalog/routes.js';
import { assessParts, definitions } from './report.js';
import { addTypeParameters, createParameter, ensureName, parameterInput, validateDefinition } from './directory.js';
import { canonicalAttributes, deletedParameterNames, matchParameter, termKey, type Parameter } from './vocabulary.js';
import { hasOriginalProof, specificationDecisionResolved, validParameterValue } from './assessment.js';
import { planTerm, recordTerm } from './terms.js';
import { canApproveTogether } from './manual-review.js';

const uuid=z.uuid().transform(value=>value.toLowerCase());
const token=z.string().regex(/^[a-f0-9]{64}$/);
const query=z.strictObject({type_id:uuid.optional()});
const decision=z.strictObject({
  group_id:token, action:z.enum(['map_global','map_type','map_value','create','add_option','ignore']),
  parameter_id:uuid.optional(), definition:parameterInput.optional(), value:z.string().trim().min(1).max(500).optional(),
  assign_to_type:z.boolean().default(true),confirmation:token.optional(),
});
type Decision=Omit<z.infer<typeof decision>,'confirmation'>;
type Assessment=Awaited<ReturnType<typeof assessParts>>[number];
type Item=Assessment['items'][number];
type Claim=Item['claims'][number];
type Kind='unknown'|'format'|'review';
type Example={
  part_id:string; brand:string; number:string; value:string; unit:string; source_urls:string[];
  reasons:string[]; parameter_id:string|null; can_approve_together:boolean;can_stage:boolean;
};
type Group={
  id:string;kind:Kind;label:string;unit:string;type_id:string|null;type_name:string|null;
  parameter_id:string|null;parameter_name:string|null;parameter_kind:string|null;parameter_options:string[];
  parts_count:number;parts:string[];reasons:string[];values:{value:string;count:number}[];examples:Example[];
  can_approve_together:boolean;review_fields:{part_id:string;parameter_id:string}[];manual_stage_parts:string[];
};
type Context={part_id:string;brand_id:string;brand:string;number:string;type_name:string|null;type_revision:string|null;
  job_pending:boolean;job_failed:boolean};
type InternalGroup={
  group:Group; parts:Set<string>; reasons:Set<string>; counts:Map<string,Set<string>>;
  fingerprints:unknown[]; eligible:Map<string,string>;stage:Set<string>;valueMapped:boolean;
};

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reason='Групповое согласование предложений характеристик';

async function collect(c:pg.PoolClient,typeId?:string) {
  const contexts=(await c.query<Context>(`SELECT p.id AS part_id,p.brand_id,b.name AS brand,n.number,
    t.name AS type_name,t.revision AS type_revision,
    j.part_id IS NOT NULL AND j.finished_at IS NULL AS job_pending,
    j.finished_at IS NOT NULL AND j.applied IS NULL AS job_failed
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
    LEFT JOIN specs.jobs j ON j.part_id=p.id
    WHERE ($1::uuid IS NULL OR a.type_id=$1)
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.id AND d.deferred_at IS NOT NULL) AND EXISTS
      (SELECT FROM enrichment.runs r WHERE r.part_id=p.id AND r.block='specifications' AND r.status='completed')
    ORDER BY p.id`,[typeId??null])).rows;
  const defs=new Map((await definitions(c)).map(parameter=>[parameter.id,parameter]));
  const groups=new Map<string,InternalGroup>();
  function add(kind:Kind,a:Assessment,item:Item,claim:Claim,ctx:Context,field?:Parameter) {
    const label=kind==='unknown'?claim.parameter:item.parameter, type_id=a.type_id;
    const groupId=digest([kind,type_id,item.parameter_id,termKey(label),claim.unit,kind==='format'?claim.value:null]);
    if(!groups.has(groupId)) groups.set(groupId,{
      group:{id:groupId,kind,label,unit:claim.unit,type_id,type_name:ctx.type_name,
        parameter_id:item.parameter_id,parameter_name:field?.name??null,parameter_kind:field?.kind??null,
        parameter_options:field?.options??[],parts_count:0,parts:[],reasons:[],values:[],examples:[],
        can_approve_together:false,review_fields:[],manual_stage_parts:[]},
      parts:new Set(),reasons:new Set(),counts:new Map(),fingerprints:[],eligible:new Map(),stage:new Set(),valueMapped:false,
    });
    const entry=groups.get(groupId)!;
    entry.parts.add(a.part_id);
    item.reasons.forEach(r=>entry.reasons.add(r));
    if(!entry.counts.has(claim.value)) entry.counts.set(claim.value,new Set());
    entry.counts.get(claim.value)!.add(a.part_id);
    const eligible=kind==='review' && !!item.parameter_id && canApproveTogether(item,a);
    if(eligible) entry.eligible.set(a.part_id,item.parameter_id!);
    const canStage=kind==='review' && (item.outcome==='legacy' || item.outcome==='exact' &&
      (!hasOriginalProof(item) || !ctx.job_pending));
    const reasons=[...item.reasons];
    if(canStage) {
      const reason=item.outcome==='legacy'?'legacy_api':'exact_stage';
      entry.reasons.add(reason);reasons.push(reason);entry.stage.add(a.part_id);
    }
    if(ctx.job_failed && item.reasons.includes('no_draft') && hasOriginalProof(item)) {
      entry.reasons.add('automation_failed');reasons.push('automation_failed');
    }
    if(claim.value_mapped) entry.valueMapped=true;
    entry.group.examples.push({part_id:a.part_id,brand:ctx.brand,number:ctx.number,value:claim.value,
      unit:claim.unit,source_urls:claim.source_urls,reasons,parameter_id:item.parameter_id,
      can_approve_together:eligible,can_stage:canStage});
    entry.fingerprints.push([a.part_id,a.part_revision,a.brand_revision,ctx.type_revision,a.run_id,
      claim,item.reasons,item.current,item.evidence]);
  }
  for(let i=0;i<contexts.length;i+=100) {
    const page=contexts.slice(i,i+100);
    const lookup=new Map(page.map(ctx=>[ctx.part_id,ctx]));
    for(const a of await assessParts(c,page.map(ctx=>ctx.part_id))) {
      if(a.status!=='open') continue;
      const ctx=lookup.get(a.part_id)!;
      for(const item of a.items) {
        if(item.outcome==='protected') {
          if(!specificationDecisionResolved(item)) for(const claim of item.claims) add('review',a,item,claim,ctx,
            item.parameter_id?defs.get(item.parameter_id):undefined);
          continue;
        }
        if(item.outcome==='exact' && hasOriginalProof(item) && ctx.job_pending) continue;
        const field=item.parameter_id?defs.get(item.parameter_id):undefined;
        if(!field) {
          for(const claim of item.claims) add('unknown',a,item,claim,ctx);
          continue;
        }
        const invalid=item.claims.filter(claim=>claim.unit!==field.unit || !validParameterValue(field,claim.value));
        if(invalid.length) {
          for(const claim of invalid) add('format',a,item,claim,ctx,field);
          continue;
        }
        // The background processor restores only a draft from exact own
        // evidence and leaves text/identity review to the manager.
        if(ctx.job_pending && !item.current && item.reasons.includes('no_draft') &&
          item.reasons.every(r=>['no_draft','free_text','identification'].includes(r)) && hasOriginalProof(item)) continue;
        for(const claim of item.claims) add('review',a,item,claim,ctx,field);
      }
    }
  }
  for(const entry of groups.values()) {
    entry.group.parts=[...entry.parts];
    entry.group.parts_count=entry.parts.size;
    entry.group.reasons=[...entry.reasons].sort();
    entry.group.values=[...entry.counts.entries()].map(([value,parts])=>({value,count:parts.size}))
      .sort((a,b)=>b.count-a.count || a.value.localeCompare(b.value,'ru'));
    entry.group.review_fields=[...entry.eligible.entries()].map(([part_id,parameter_id])=>({part_id,parameter_id}));
    entry.group.manual_stage_parts=[...entry.stage];
    entry.group.can_approve_together=entry.eligible.size>0;
  }
  return {groups,defs,contexts};
}

function sorted(groups:Iterable<InternalGroup>) {
  return [...groups].map(entry=>entry.group).sort((a,b)=>b.parts_count-a.parts_count ||
    a.label.localeCompare(b.label,'ru') || (a.type_name??'').localeCompare(b.type_name??'','ru') ||
    a.unit.localeCompare(b.unit,'ru') || a.id.localeCompare(b.id));
}

function targetFor(d:Decision,selected:InternalGroup,defs:Map<string,Parameter>,fail:Fail) {
  if(d.action==='map_global' || d.action==='map_type' || d.action==='map_value' || d.action==='add_option') {
    const target=d.parameter_id?defs.get(d.parameter_id):undefined;
    if(!target || target.identification) fail(400,'Выберите действующую техническую характеристику.');
    if(d.definition) fail(400,'Выберите существующую характеристику.');
    if(d.action==='add_option' && target.id!==selected.group.parameter_id)
      fail(400,'Вариант относится к другой характеристике.');
    return target;
  }
  if(d.parameter_id) fail(400,'Не указывайте характеристику для этого действия.');
  return undefined;
}

function affectedGroups(d:Decision,selected:InternalGroup,entries:InternalGroup[]) {
  const g=selected.group;
  const sameLabel=(other:Group)=>other.kind==='unknown' && termKey(other.label)===termKey(g.label);
  if(d.action==='map_global' || d.action==='create' && (!g.type_id || termKey(d.definition!.name)===termKey(g.label)))
    return entries.filter(entry=>sameLabel(entry.group));
  if(d.action==='map_type' || d.action==='create')
    return entries.filter(entry=>sameLabel(entry.group) && entry.group.type_id===g.type_id);
  if(d.action==='add_option')
    return entries.filter(entry=>entry.group.kind==='format' && entry.group.parameter_id===g.parameter_id &&
      entry.group.unit===g.unit && entry.group.values[0]?.value===g.values[0]?.value);
  return [selected];
}

async function checkGlobalName(c:pg.PoolClient,label:string,targetId:string|undefined,fail:Fail) {
  const key=termKey(label);
  if((await deletedParameterNames(c)).has(key) ||
    (await c.query('SELECT 1 FROM specs.deleted_type_terms WHERE term_key=$1 LIMIT 1',[key])).rowCount)
    fail(409,'Название относится к удалённой характеристике.');
  if((await c.query(`SELECT FROM specs.current_terms WHERE term_key=$1 AND parameter_id IS NOT NULL
      AND ($2::uuid IS NULL OR parameter_id<>$2) LIMIT 1`,[key,targetId??null])).rowCount)
    fail(409,'В другом типе это название уже означает другую характеристику. Выберите сопоставление только для текущего типа.');
  if(matchParameter((await definitions(c)),label))
    fail(409,'Название уже распознаётся действующим справочником. Обновите список.');
}

function validateUnits(affected:InternalGroup[],target:Parameter,fail:Fail) {
  for(const {group} of affected) {
    const row=canonicalAttributes([target],[{parameter:target.name,unit:group.unit,value:group.values[0]!.value,source_urls:[]}])[0]!;
    if(row.unit!==target.unit)
      fail(409,'Есть предложения с несовместимыми единицами измерения. Выберите подходящую характеристику или проверьте значения по отдельности.');
  }
}

async function planDecision(c:pg.PoolClient,d:Decision,data:Awaited<ReturnType<typeof collect>>,fail:Fail) {
  const selected=data.groups.get(d.group_id);
  if(!selected) fail(409,'Предложение уже изменилось. Обновите список.');
  const g=selected.group;
  if(g.kind==='review') fail(400,'Это исключение требует сверки значений.');
  if((d.action==='map_global' || d.action==='map_type' || d.action==='create') && g.kind!=='unknown')
    fail(400,'Сопоставление названия доступно для неизвестной характеристики.');
  if(d.action==='map_type' && !g.type_id) fail(400,'Сначала подтвердите тип запчасти.');
  if((d.action==='create')!==!!d.definition) fail(400,'Заполните сведения новой характеристики.');
  const target=targetFor(d,selected,data.defs,fail);
  const affected=affectedGroups(d,selected,[...data.groups.values()]);
  const parts=[...new Set(affected.flatMap(entry=>entry.group.parts))].sort();
  const types=[...new Set(affected.flatMap(entry=>entry.group.type_id?[entry.group.type_id]:[]))].sort();
  if(d.action==='map_global') await checkGlobalName(c,g.label,target!.id,fail);
  if(d.action==='create') {
    validateDefinition(d.definition!,fail);
    await ensureName(c,d.definition!.name,fail);
    if(termKey(d.definition!.name)!==termKey(g.label) && !g.type_id) await checkGlobalName(c,g.label,undefined,fail);
  }
  if(target && (d.action==='map_global' || d.action==='map_type')) validateUnits(affected,target,fail);
  if(d.action==='create') validateUnits(affected,{...d.definition!,id:'',identification:false,recommended:false,related:false,examples:[]},fail);
  if(d.action==='add_option') {
    const value=d.value??g.values[0]?.value;
    if(g.kind!=='format' || target!.kind!=='choice' || !g.reasons.includes('format') || g.unit!==target!.unit ||
      !value || value!==g.values[0]?.value || value.length>100 || target!.options.length>=50 ||
      target!.options.some(option=>termKey(option)===termKey(value)))
      fail(400,'Добавить можно только новое точное значение существующего списочного параметра.');
  }
  if(d.action==='map_value') {
    const value=d.value??g.values[0]?.value;
    const source=data.defs.get(g.parameter_id??'');
    if(g.kind!=='format' || !source || source.identification || source.id===target!.id || !value || value!==g.values[0]?.value)
      fail(400,'Выберите другую характеристику для точного значения.');
    if(selected.valueMapped) fail(409,'У значения уже есть правило переноса. Сначала отмените прежнее правило.');
    const normalized=canonicalAttributes([target!],[{parameter:target!.name,unit:g.unit,value,source_urls:[]}])[0]!;
    if(normalized.unit!==target!.unit || !validParameterValue(target!,normalized.value))
      fail(400,'Значение или единица не подходят выбранной характеристике.');
  }
  if(d.action==='ignore' && d.value && (g.kind!=='format' || d.value!==g.values[0]?.value))
    fail(400,'Значение предложения изменилось.');
  const input={...d,confirmation:undefined};
  const token=digest([input,affected.map(entry=>[entry.group.id,entry.fingerprints]),target?.revision,
    data.defs.get(g.parameter_id??'')?.revision,parts,types]);
  return {plan:{token,group:g,affected_parts:parts.length,affected_types:types.length,
    action:d.action,parameter_name:target?.name??d.definition?.name??g.parameter_name},
    selected,parts,types,target};
}

async function lockPlan(c:pg.PoolClient,plan:Awaited<ReturnType<typeof planDecision>>,
  data:Awaited<ReturnType<typeof collect>>,fail:Fail) {
  const set=new Set(plan.parts);
  const brands=[...new Set(data.contexts.filter(ctx=>set.has(ctx.part_id)).map(ctx=>ctx.brand_id))];
  await c.query('SELECT id FROM catalog.brands WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[brands]);
  const locked=(await c.query<{brand_id:string}>(`SELECT id,brand_id FROM catalog.parts
    WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[plan.parts])).rows;
  if(locked.length!==plan.parts.length || locked.some(row=>!brands.includes(row.brand_id)))
    fail(409,'Состав деталей изменился. Повторите расчёт.');
  const types=await c.query('SELECT id FROM taxonomy.part_types WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[plan.types]);
  if(types.rowCount!==plan.types.length) fail(409,'Состав типов изменился. Повторите расчёт.');
  await c.query('SELECT pg_advisory_xact_lock(742042,0)');
  const parameters=[...new Set([plan.target?.id,plan.selected.group.parameter_id].filter((id):id is string=>!!id))];
  if(parameters.length) await c.query('SELECT id FROM specs.parameters WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[parameters]);
}

async function addAlias(c:pg.PoolClient,actor:Parameters<Audit>[1],label:string,target:string,audit:Audit) {
  await c.query('INSERT INTO specs.parameter_aliases(label,term_key,parameter_id) VALUES($1,$2,$3)',[label,termKey(label),target]);
  // A cached proposal or open directory editor must notice the new name.
  await c.query('UPDATE specs.parameters SET name=name WHERE id=$1',[target]);
  await audit(c,actor,'specs.parameter.alias.added','specs.parameters',target,'success',{label});
}

async function applyDecision(c:pg.PoolClient,d:Decision,result:Awaited<ReturnType<typeof planDecision>>,
  actor:Parameters<Audit>[1],fail:Fail,audit:Audit) {
  const g=result.selected.group;
  let parameterId=result.target?.id;
  if(d.action==='create') parameterId=(await createParameter(c,actor,d.definition!,fail,audit)).id;
  if(d.action==='map_global' || d.action==='create' && !g.type_id && termKey(g.label)!==termKey(d.definition!.name))
    await addAlias(c,actor,g.label,parameterId!,audit);
  if(d.action==='map_type' || d.action==='create' && g.type_id && termKey(g.label)!==termKey(d.definition!.name)) {
    const change={type_id:g.type_id!,label:g.label,parameter_id:parameterId!};
    const plan=await planTerm(c,change,fail);
    await recordTerm(c,actor,change,plan,randomUUID(),reason,{...change,source:'workbench'},audit);
  }
  if(d.action==='add_option') {
    const value=g.values[0]!.value;
    await c.query('UPDATE specs.parameters SET options=array_append(options,$2) WHERE id=$1',[parameterId,value]);
    await audit(c,actor,'specs.parameter.option.added','specs.parameters',parameterId!,'success',{value});
  }
  if(d.action==='map_value') {
    const mappingId=randomUUID(),value=g.values[0]!.value;
    await c.query(`INSERT INTO specs.proposal_value_mappings
      (id,type_id,source_parameter_id,source_unit,source_value,target_parameter_id,actor_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[mappingId,g.type_id,g.parameter_id,g.unit,value,parameterId,actor.id]);
    await audit(c,actor,'specs.proposal.value.mapped','specs.proposal_value_mappings',mappingId,'success',
      {type_id:g.type_id??'',parameter_id:g.parameter_id!,target_parameter_id:parameterId!,value,unit:g.unit});
  }
  if(d.action==='ignore') {
    const ignoreId=randomUUID();
    await c.query(`INSERT INTO specs.proposal_ignores(id,type_id,parameter_id,label,term_key,unit,value,actor_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[ignoreId,g.type_id,g.parameter_id,g.label,termKey(g.label),g.unit,
      g.kind==='format'?g.values[0]!.value:null,actor.id]);
    await audit(c,actor,'specs.proposal.ignored','specs.proposal_ignores',ignoreId,'success',
      {type_id:g.type_id??'',label:g.label,unit:g.unit,value:g.kind==='format'?g.values[0]!.value:''});
  }
  if(parameterId && d.assign_to_type && d.action!=='add_option')
    for(const typeId of result.types) await addTypeParameters(c,actor,typeId,[parameterId],audit);
}

async function listRules(c:pg.PoolClient,ruleId?:string) {
  return (await c.query(`SELECT * FROM (
    SELECT i.id,'ignore' AS kind,i.type_id,t.name AS type_name,i.parameter_id,p.name AS parameter_name,
      NULL::uuid AS target_parameter_id,NULL::text AS target_parameter_name,i.label,i.unit,i.value,
      i.created_at,i.revoked_at
    FROM specs.proposal_ignores i LEFT JOIN taxonomy.part_types t ON t.id=i.type_id
    LEFT JOIN specs.parameters p ON p.id=i.parameter_id
    UNION ALL
    SELECT m.id,'map_value',m.type_id,t.name,m.source_parameter_id,source.name,m.target_parameter_id,target.name,
      source.name,m.source_unit,m.source_value,m.created_at,m.revoked_at
    FROM specs.proposal_value_mappings m LEFT JOIN taxonomy.part_types t ON t.id=m.type_id
    JOIN specs.parameters source ON source.id=m.source_parameter_id JOIN specs.parameters target ON target.id=m.target_parameter_id
  ) r WHERE ($1::uuid IS NULL OR r.id=$1) ORDER BY r.revoked_at IS NOT NULL,r.created_at DESC,r.id`,[ruleId??null])).rows;
}

export function registerWorkbench(route:Route,fail:Fail,audit:Audit) {
  const base='/api/specifications/workbench';
  route('get',base,'catalog.read',async(c,req)=>{
    await c.query('SET LOCAL jit=off');
    const {type_id}=query.parse(req.query);
    const data=await collect(c,type_id);
    const groups=sorted(data.groups.values());
    return {proposals:groups.filter(g=>g.kind!=='review'),review:groups.filter(g=>g.kind==='review'),total_parts:data.contexts.length};
  });
  route('post',base+'/decision','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    await c.query('SET LOCAL jit=off');
    const {confirmation,...d}=decision.parse(req.body);
    const data=await collect(c);
    const initial=await planDecision(c,d,data,fail);
    if(!confirmation) return {plan:initial.plan};
    if(initial.plan.token!==confirmation) fail(409,'Предложение изменилось. Повторите расчёт.');
    await lockPlan(c,initial,data,fail);
    const fresh=await planDecision(c,d,await collect(c),fail);
    if(fresh.plan.token!==confirmation) fail(409,'Предложение изменилось. Повторите расчёт.');
    await applyDecision(c,d,fresh,actor,fail,audit);
    return {applied:true,affected_parts:fresh.parts.length,affected_types:fresh.types.length};
  });
  route('get',base+'/rules','catalog.read',async c=>({rules:await listRules(c)}));
  route('post',base+'/rules/:id/revoke','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const ruleId=uuid.parse(req.params.id);
    const {confirmation}=z.strictObject({confirmation:token.optional()}).parse(req.body);
    if(confirmation) await c.query('SELECT pg_advisory_xact_lock(742042,0)');
    const rule=(await listRules(c,ruleId))[0];
    if(!rule || rule.revoked_at) fail(409,'Правило уже отменено или не найдено. Обновите список.');
    const plan={token:digest(rule),rule};
    if(!confirmation) return {plan};
    if(confirmation!==plan.token) fail(409,'Правило изменилось. Повторите расчёт.');
    const table=rule.kind==='ignore'?'specs.proposal_ignores':'specs.proposal_value_mappings';
    const result=await c.query(`UPDATE ${table} SET revoked_at=clock_timestamp(),revoked_by=$2
      WHERE id=$1 AND revoked_at IS NULL`,[ruleId,actor.id]);
    if(result.rowCount!==1) fail(409,'Правило уже отменено.');
    await audit(c,actor,'specs.proposal.rule.revoked',table,ruleId,'success',{rule:JSON.stringify(rule)});
    return {revoked:true};
  });
}
