import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Audit, Fail, Route } from '../catalog/routes.js';
import { assessParts, definitions } from './report.js';
import { deletedNamesForType, deletedParameterNames, deletedTypeTerms, matchParameter, termKey } from './vocabulary.js';

const id=z.uuid().transform(s=>s.toLowerCase());
const label=z.string().trim().min(1).max(120).refine(s=>!s.includes('\0'));
const batch=z.strictObject({parts:z.array(id).min(1).max(100).refine(a=>new Set(a).size===a.length)});
const change=z.strictObject({type_id:id,label,parameter_id:id.nullable()});
const command=change.extend({command_id:id,token:z.string().regex(/^[a-f0-9]{64}$/),
  reason:z.string().trim().min(1).max(500).refine(s=>!s.includes('\0'))});

type Group={
  label:string;spellings:Set<string>;unit:string;type_id:string|null;type:string|null;
  suggested_type:string|null;category:string|null;parameter_id:string|null;parts:Set<string>;
  formats:Set<string>;exceptions:Set<string>;
};

// Only terminology accumulates. A group never carries a value or URL from a
// different article. Rebuild from saved research so early rows participate.
export async function termsForParts(c:pg.PoolClient,ids:string[]) {
  const {rows}=await c.query(`SELECT p.id,t.name AS type,
    CASE WHEN t.id IS NULL THEN r.result->>'part_type' END AS suggested_type,
    cat.name AS category,cat.id AS category_id
    FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
    LEFT JOIN taxonomy.part_categories pc ON pc.part_id=p.id AND pc.is_primary
    LEFT JOIN taxonomy.categories cat ON cat.id=pc.category_id
    LEFT JOIN taxonomy.pending pending ON pending.part_id=p.id
    LEFT JOIN enrichment.runs r ON r.id=pending.run_id WHERE p.id=ANY($1)`,[ids]);
  const contexts=new Map(rows.map(r=>[r.id,r]));
  const groups=new Map<string,Group>();
  for(const a of await assessParts(c,ids)) {
    if(a.status!=='open') continue;
    const context=contexts.get(a.part_id)!;
    for(const item of a.items) for(const claim of item.claims) {
      if(claim.value_mapped) continue;
      const original=claim.original_parameter,unit=claim.original_unit??claim.unit;
      if(item.parameter_id && !original) continue;
      const name=original??claim.parameter;
      const key=JSON.stringify([a.type_id,a.type_id?null:context.category_id,
        termKey(context.suggested_type??''),termKey(name),unit]);
      if(!groups.has(key)) groups.set(key,{label:name,unit,type_id:a.type_id,type:context.type,
        category:a.type_id?null:context.category,suggested_type:context.suggested_type,
        parameter_id:item.parameter_id,spellings:new Set(),parts:new Set(),formats:new Set(),exceptions:new Set()});
      const group=groups.get(key)!;
      group.parts.add(a.part_id);
      group.spellings.add(name);
      group.formats.add(/^-?\d+([.,]\d+)?$/.test(claim.value)?'number':/^(да|нет)$/i.test(claim.value)?'boolean':'text');
      for(const r of item.reasons) if(r!=='unknown_parameter' && r!=='no_draft') group.exceptions.add(r);
    }
  }
  return [...groups.values()].map(g=>({...g,parts:[...g.parts],count:g.parts.size,spellings:[...g.spellings],
    formats:[...g.formats],exceptions:[...g.exceptions]})).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'ru'));
}

export async function planTerm(c:pg.PoolClient,d:z.infer<typeof change>,fail:Fail) {
  const type=(await c.query('SELECT id,name,revision FROM taxonomy.part_types WHERE id=$1 FOR UPDATE',[d.type_id])).rows[0];
  if(!type) fail(404,'Тип не найден.');
  await c.query('SELECT pg_advisory_xact_lock(742042,0)');
  await c.query('SELECT pg_advisory_xact_lock(742042,hashtext($1))',[termKey(d.label)]);
  const key=termKey(d.label);
  const deleted=deletedNamesForType(await deletedParameterNames(c),await deletedTypeTerms(c,[d.type_id]),d.type_id);
  if(deleted.has(key)) fail(409,'Название относится к удалённой характеристике.');
  const parameters=await definitions(c);
  const target=parameters.find(p=>p.id===d.parameter_id);
  if(d.parameter_id && (!target || target.identification)) fail(400,'Выберите технический параметр справочника.');
  if(target && matchParameter(parameters,d.label)) fail(409,'Название уже распознаётся общим справочником.');
  const existing=(await c.query(`SELECT parameter_id,revision FROM specs.current_terms
    WHERE type_id=$1 AND term_key=$2`,[d.type_id,key])).rows[0];
  if((existing?.parameter_id??null)===d.parameter_id) fail(409,'Сопоставление уже действует или снято.');
  // Count all confirmed assignments, including parts outside the selected batch.
  // Missing or ambiguous units are never coerced by accepting a label.
  const {rows}=await c.query(`SELECT a.part_id,a.revision,r.id,r.status,r.result->'attributes' AS attributes,
    r.dismissed_at IS NULL AND r.seen_at IS NULL AND r.brand_id=p.brand_id
      AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key AS active
    FROM taxonomy.part_type_assignments a JOIN catalog.parts p ON p.id=a.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN LATERAL (SELECT id,result,status,dismissed_at,seen_at,brand_id,brand,number FROM enrichment.runs
      WHERE part_id=a.part_id AND block='specifications' ORDER BY started_at DESC,id DESC LIMIT 1) r ON true
    WHERE a.type_id=$1 AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=a.part_id AND d.deferred_at IS NOT NULL) ORDER BY a.part_id`,[d.type_id]);
  const units=new Map<string,number>(),matched=[];
  for(const r of rows) {
    if(!r.active || r.status!=='completed' || !Array.isArray(r.attributes)) continue;
    const seen=new Set<string>();
    for(const a of r.attributes) if(typeof a?.parameter==='string' && termKey(a.parameter)===key && typeof a.unit==='string')
      seen.add(a.unit.trim());
    if(!seen.size) continue;
    matched.push([r.part_id,r.revision,r.id]);
    for(const unit of seen) units.set(unit,(units.get(unit)??0)+1);
  }
  if(target && !matched.length) fail(409,'Такого предложения у деталей подтверждённого типа нет.');
  const summary={type,term:d.label,previous:existing?.parameter_id??null,revision:existing?.revision??'0',
    parameter:target?{id:target.id,name:target.name,kind:target.kind,unit:target.unit}:null,
    parts:rows.length,matching:matched.length,units:[...units].map(([unit,count])=>({unit,count}))};
  return {summary,token:createHash('sha256').update(JSON.stringify([d,summary,matched])).digest('hex')};
}

export async function recordTerm(c:pg.PoolClient,actor:Parameters<Audit>[1],d:z.infer<typeof change>,
  plan:Awaited<ReturnType<typeof planTerm>>,command_id:string,reason:string,input:object,audit:Audit) {
  const revision=String(BigInt(plan.summary.revision)+1n);
  const result={command_id,revision,summary:plan.summary};
  await c.query(`INSERT INTO specs.type_terms(command_id,type_id,label,term_key,parameter_id,revision,actor_id,reason,request,result)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [command_id,d.type_id,d.label,termKey(d.label),d.parameter_id,revision,actor.id,reason,input,result]);
  await audit(c,actor,'specs.term.saved','specs.type_terms',command_id,'success',{type_id:d.type_id,reason,revision});
  return result;
}

export function registerTerms(route:Route,fail:Fail,audit:Audit) {
  const path='/api/specifications/terms';
  route('post',path,'catalog.read',async(c,req)=>{
    const {parts}=batch.parse(req.body);
    await c.query('SET LOCAL jit=off');
    return {groups:await termsForParts(c,parts)};
  });
  for(const mode of ['preview','apply']) route('post',path+'/'+mode,'catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    if(!(await c.query("SELECT to_regclass('specs.type_terms') IS NOT NULL AS ready")).rows[0].ready)
      fail(409,'Словарь типов доступен в отдельной БД v2 с миграцией 0042.');
    if(mode==='preview') return planTerm(c,change.parse(req.body),fail);
    const input=command.parse(req.body);
    const {command_id,reason,token,...d}=input;
    await c.query('SELECT pg_advisory_xact_lock(742042,hashtext($1))',[command_id]);
    const previous=(await c.query(`SELECT result,actor_id=$2 AND request=$3::jsonb AS same
      FROM specs.type_terms WHERE command_id=$1`,[command_id,actor.id,input])).rows[0];
    if(previous) {
      if(!previous.same) fail(409,'Ключ уже использован.');
      return previous.result;
    }
    const plan=await planTerm(c,d,fail);
    if(plan.token!==token) fail(409,'Охват изменился. Сверьте расчёт повторно.');
    return recordTerm(c,actor,d,plan,command_id,reason,input,audit);
  });
}
