import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Audit, Fail, Route } from '../catalog/routes.js';
import { termKey } from './vocabulary.js';

const id=z.uuid().transform(value=>value.toLowerCase());
const input=z.strictObject({source_id:id,target_id:id,confirmation:z.string().regex(/^[a-f0-9]{64}$/).optional()})
  .refine(value=>value.source_id!==value.target_id);

type Definition={
  id:string;name:string;kind:string;unit:string;options:string[];common:boolean;
  identification:boolean;revision:string;sort_order:number;merged_into:string|null;deleted_at:string|null;
};
type Value={
  part_id:string;parameter_id:string;revision:string;state:string;value:string|null;
  normalized_value:string|null;reviewed:boolean;stale:boolean;brand:string;number:string;
  part_revision:string;brand_revision:string;sources:unknown[];
};
type TypeLink={type_id:string;parameter_id:string;sort_order:number|null;revision:string};

async function partLocks(c:pg.PoolClient,parameters:string[],fail:Fail) {
  const parts=(await c.query<{id:string;brand_id:string}>(`SELECT p.id,p.brand_id FROM catalog.parts p WHERE EXISTS (
    SELECT FROM specs.part_values v WHERE v.part_id=p.id AND v.parameter_id=ANY($1)) ORDER BY p.id`,[parameters])).rows;
  const brands=[...new Set(parts.map(p=>p.brand_id))];
  await c.query('SELECT id FROM catalog.brands WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[brands]);
  const locked=(await c.query<{id:string;brand_id:string}>(`SELECT id,brand_id FROM catalog.parts
    WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[parts.map(p=>p.id)])).rows;
  const brandSet=new Set(brands);
  if(locked.length!==parts.length || locked.some(p=>!brandSet.has(p.brand_id)))
    fail(409,'Детали изменились. Повторите расчёт объединения.');
  return new Set(locked.map(p=>p.id));
}

// Lock in the same order as the card editor and the approval actions. The
// parameter row locks then serialize new references to an archived definition
// through the database guards. Check for parts/types that appeared meanwhile.
async function lockMerge(c:pg.PoolClient,parameters:string[],fail:Fail) {
  const parts=await partLocks(c,parameters,fail);
  const typeIds=(await c.query<{type_id:string}>(`SELECT DISTINCT type_id FROM specs.type_parameters
    WHERE parameter_id=ANY($1) ORDER BY type_id`,[parameters])).rows.map(row=>row.type_id);
  await c.query('SELECT id FROM taxonomy.part_types WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[typeIds]);
  await c.query('SELECT pg_advisory_xact_lock(742042,0)');
  await c.query('SELECT id FROM specs.parameters WHERE id=ANY($1) ORDER BY id FOR UPDATE',[parameters]);
  return {parts,types:new Set(typeIds)};
}

function sameValue(a:Value,b:Value) {
  return a.state===b.state && a.normalized_value===b.normalized_value;
}

function valueSummary(row:Value) {
  return {state:row.state,value:row.value,reviewed:row.reviewed,stale:row.stale};
}

async function mergePlan(c:pg.PoolClient,sourceId:string,targetId:string,fail:Fail,
  locks?:Awaited<ReturnType<typeof lockMerge>>) {
  const ids=[sourceId,targetId];
  const definitions=(await c.query<Definition>(`SELECT id,name,kind,unit,options,common,identification,revision,sort_order,merged_into,deleted_at
    FROM specs.parameters WHERE id=ANY($1) ORDER BY id`,[ids])).rows;
  const source=definitions.find(row=>row.id===sourceId),target=definitions.find(row=>row.id===targetId);
  if(!source || !target) fail(404,'Характеристика не найдена.');
  if(source.deleted_at || target.deleted_at) fail(409,'Одна из характеристик удалена. Обновите справочник.');
  if(source.merged_into || target.merged_into) fail(409,'Одна из характеристик уже объединена. Обновите справочник.');
  if(source.identification || target.identification)
    fail(400,'Системные поля идентификации имеют отдельные назначения и не объединяются.');
  if(source.kind!==target.kind || source.unit!==target.unit)
    fail(400,'Объединить можно характеристики с одинаковым форматом и единицей измерения.');
  const options=[...new Set([...target.options,...source.options])];
  if(options.length>50 || new Set(options.map(value=>value.toLowerCase())).size!==options.length)
    fail(400,'Наборы вариантов несовместимы. Согласуйте варианты значений перед объединением.');

  const values=(await c.query<Value>(`SELECT v.part_id,v.parameter_id,v.revision,v.state,v.value,
    CASE WHEN v.kind='number' THEN trim_scale(v.numeric_value)::text ELSE v.value END AS normalized_value,
    v.reviewed_at IS NOT NULL AS reviewed,v.stale,b.name AS brand,n.number,
    p.revision AS part_revision,b.revision AS brand_revision,
    ARRAY(SELECT jsonb_build_object('id',l.source_id,'revision',l.source_revision::text,
      'current_revision',s.revision::text,'decision',s.decision)
      FROM specs.value_sources l JOIN evidence.part_sources s ON s.id=l.source_id
      WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id ORDER BY l.source_id) AS sources
    FROM specs.checked_values v JOIN catalog.parts p ON p.id=v.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE v.parameter_id=ANY($1) ORDER BY v.part_id,v.parameter_id`,[ids])).rows;
  const typeLinks=(await c.query<TypeLink>(`SELECT l.type_id,l.parameter_id,l.sort_order,t.revision
    FROM specs.type_parameters l JOIN taxonomy.part_types t ON t.id=l.type_id
    WHERE l.parameter_id=ANY($1) ORDER BY l.type_id,l.parameter_id`,[ids])).rows;
  if(locks && (values.some(row=>!locks.parts.has(row.part_id)) || typeLinks.some(row=>!locks.types.has(row.type_id))))
    fail(409,'Состав деталей или назначений изменился. Повторите расчёт объединения.');
  const aliases=(await c.query(`SELECT term_key,label,parameter_id FROM specs.parameter_aliases
    WHERE parameter_id=ANY($1) OR term_key=$2 ORDER BY term_key`,[ids,termKey(source.name)])).rows;
  if(aliases.some(row=>row.term_key===termKey(source.name) && !ids.includes(row.parameter_id)))
    fail(409,'Название исходной характеристики уже сопоставлено с другой записью.');
  const redirected=(await c.query(`SELECT id,revision FROM specs.parameters WHERE merged_into=$1 ORDER BY id`,[sourceId])).rows;

  const sourceRows=values.filter(row=>row.parameter_id===sourceId);
  const targetRows=values.filter(row=>row.parameter_id===targetId);
  const targetByPart=new Map(targetRows.map(row=>[row.part_id,row]));
  const copies:Value[]=[],matching:{source:Value;target:Value}[]=[],conflicts=[];
  for(const row of sourceRows) {
    const current=targetByPart.get(row.part_id);
    if(!current) copies.push(row);
    else if(sameValue(row,current)) matching.push({source:row,target:current});
    else conflicts.push({part_id:row.part_id,brand:row.brand,number:row.number,
      source:valueSummary(row),target:valueSummary(current)});
  }
  const sourceTypes=typeLinks.filter(row=>row.parameter_id===sourceId);
  const targetTypes=typeLinks.filter(row=>row.parameter_id===targetId);
  const targetTypeIds=new Set(targetTypes.map(row=>row.type_id));
  const counts={source_values:sourceRows.length,target_values:targetRows.length,copy_values:copies.length,
    matching_values:matching.length,conflicts:conflicts.length,source_types:sourceTypes.length,target_types:targetTypes.length,
    added_types:sourceTypes.filter(row=>!targetTypeIds.has(row.type_id)).length,
    source_confirmed_target_unconfirmed:matching.filter(row=>row.source.reviewed && !row.source.stale &&
      (!row.target.reviewed || row.target.stale)).length};
  const token=createHash('sha256').update(JSON.stringify([source,target,values,typeLinks,aliases,redirected])).digest('hex');
  const plan={token,source,target,counts,options,common:source.common||target.common,conflicts:conflicts.slice(0,100)};
  return {plan,copies,matching,sourceTypes};
}

type Merge=Awaited<ReturnType<typeof mergePlan>>;

async function applyMerge(c:pg.PoolClient,merge:Merge,actor:Parameters<Audit>[1],audit:Audit,fail:Fail) {
  const {plan,copies,matching,sourceTypes}=merge;
  const {source,target,counts}=plan;
  const copyIds=copies.map(row=>row.part_id);
  // Extend the allowed choice domain before the new value guard validates
  // copied rows. This never removes an existing target option.
  await c.query('UPDATE specs.parameters SET options=$2,common=$3 WHERE id=$1',[target.id,plan.options,plan.common]);
  // Keep all archived values and their histories. A copied value is a new
  // manager decision under the target ID, preserving review and source pins,
  // but deliberately not inheriting the old job's automatic rollback key.
  const inserted=await c.query<{part_id:string;revision:string}>(`INSERT INTO specs.part_values
    (part_id,parameter_id,kind,state,value,note,brand_id,brand_name,number,updated_by,reviewed_by,reviewed_at)
    SELECT part_id,$2,kind,state,value,note,brand_id,brand_name,number,$3,reviewed_by,reviewed_at
    FROM specs.part_values WHERE parameter_id=$1 AND part_id=ANY($4::uuid[])
    ON CONFLICT DO NOTHING RETURNING part_id,revision`,[source.id,target.id,actor.id,copyIds]);
  if(inserted.rowCount!==copies.length) fail(409,'Состав значений изменился. Повторите расчёт объединения.');
  await c.query(`INSERT INTO specs.value_sources(part_id,parameter_id,source_id,source_revision)
    SELECT part_id,$2,source_id,source_revision FROM specs.value_sources
    WHERE parameter_id=$1 AND part_id=ANY($3::uuid[])`,[source.id,target.id,copyIds]);

  const mergeId=randomUUID();
  await c.query(`INSERT INTO specs.parameter_merges(id,source_id,target_id,actor_id) VALUES($1,$2,$3,$4)`,
    [mergeId,source.id,target.id,actor.id]);
  const copiedRevisions=new Map(inserted.rows.map(row=>[row.part_id,row.revision]));
  const items=[...copies.map(row=>({part_id:row.part_id,source_revision:row.revision,
    target_revision:copiedRevisions.get(row.part_id),copied:true})),
    ...matching.map(row=>({part_id:row.source.part_id,source_revision:row.source.revision,
      target_revision:row.target.revision,copied:false}))];
  await c.query(`INSERT INTO specs.parameter_merge_items(merge_id,part_id,source_id,source_revision,target_id,target_revision,copied)
    SELECT $1,i.part_id,$2,i.source_revision,$3,i.target_revision,i.copied FROM jsonb_to_recordset($4::jsonb)
    AS i(part_id uuid,source_revision bigint,target_revision bigint,copied boolean)`,
    [mergeId,source.id,target.id,JSON.stringify(items)]);

  // Keep existing target assignments and their overrides, transfer only the
  // missing ones, and invalidate older editors of the affected type sets.
  await c.query(`INSERT INTO specs.type_parameters(type_id,parameter_id,created_by,created_at,sort_order)
    SELECT type_id,$2,created_by,created_at,sort_order FROM specs.type_parameters WHERE parameter_id=$1
    ON CONFLICT DO NOTHING`,[source.id,target.id]);
  await c.query('DELETE FROM specs.type_parameters WHERE parameter_id=$1',[source.id]);
  await c.query('UPDATE taxonomy.part_types SET revision=revision+1 WHERE id=ANY($1::uuid[])',
    [sourceTypes.map(row=>row.type_id)]);
  await c.query('UPDATE specs.parameter_aliases SET parameter_id=$2 WHERE parameter_id=$1',[source.id,target.id]);
  await c.query(`INSERT INTO specs.parameter_aliases(label,term_key,parameter_id) VALUES($1,$2,$3)
    ON CONFLICT(term_key) DO NOTHING`,[source.name,termKey(source.name),target.id]);
  await c.query('UPDATE specs.parameters SET merged_into=$2 WHERE merged_into=$1',[source.id,target.id]);
  await c.query('UPDATE specs.parameters SET merged_into=$2 WHERE id=$1',[source.id,target.id]);
  await audit(c,actor,'specs.parameter.merged','specs.parameters',target.id,'success',{
    merge_id:mergeId,source_id:source.id,source_name:source.name,target_name:target.name,counts:JSON.stringify(counts),
  });
  return {merged:true,merge_id:mergeId,source_id:source.id,target_id:target.id,counts};
}

export function registerSpecificationMerge(route:Route,fail:Fail,audit:Audit) {
  route('post','/api/specifications/directory/merge','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const {source_id,target_id,confirmation}=input.parse(req.body);
    await c.query('SET LOCAL jit=off');
    const locks=confirmation?await lockMerge(c,[source_id,target_id],fail):undefined;
    const merge=await mergePlan(c,source_id,target_id,fail,locks);
    if(!confirmation) return {plan:merge.plan};
    if(merge.plan.token!==confirmation) fail(409,'Данные изменились. Сверьте новый расчёт объединения.');
    if(merge.plan.counts.conflicts) fail(409,'Сначала разрешите расхождения в карточках запчастей.');
    return applyMerge(c,merge,actor,audit,fail);
  });
}
