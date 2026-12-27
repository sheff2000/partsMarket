import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { definitions } from './report.js';
import { deletedParameterNames, matchParameter, termKey } from './vocabulary.js';

const id=z.uuid().transform(v=>v.toLowerCase());
const text=(max:number)=>z.string().trim().max(max).refine(s=>!s.includes('\0'));
const revision=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(s=>BigInt(s)<=9223372036854775807n);
const sortOrder=z.number().int().nonnegative().max(2147483647);
export const parameterInput=z.strictObject({
  name:text(120).refine(Boolean), kind:z.enum(['text','number','boolean','choice']),
  unit:text(24).default(''), options:z.array(text(100).refine(Boolean)).max(50).default([]),
  common:z.boolean().default(false),
});
const typeLinks=z.array(z.strictObject({type_id:id,sort_order:sortOrder.nullable()}))
  .refine(links=>new Set(links.map(link=>link.type_id)).size===links.length);
const directoryInput=parameterInput.extend({sort_order:sortOrder.default(0),types:typeLinks.default([])});
type Definition=z.infer<typeof parameterInput>;
type Link=z.infer<typeof typeLinks>[number];

export function validateDefinition(d:Definition,fail:Fail) {
  if (d.kind!=='number' && d.unit) fail(400,'Единицу можно указать только для числа.');
  if ((d.kind==='choice' ? d.options.length<2 : d.options.length>0) ||
    new Set(d.options.map(termKey)).size!==d.options.length)
    fail(400,'Для списка задайте минимум два разных варианта.');
}

const directoryLock=(c:pg.PoolClient)=>c.query('SELECT pg_advisory_xact_lock(742042,0)');
async function lockLabels(c:pg.PoolClient,labels:string[]) {
  for(const key of [...new Set(labels.map(termKey))].sort())
    await c.query('SELECT pg_advisory_xact_lock(742042,hashtext($1))',[key]);
}
export async function ensureName(c:pg.PoolClient,name:string,fail:Fail,except?:string) {
  const vocabulary=await definitions(c);
  const key=termKey(name);
  if((await deletedParameterNames(c)).has(key) ||
    (await c.query('SELECT 1 FROM specs.deleted_type_terms WHERE term_key=$1 LIMIT 1',[key])).rowCount)
    fail(409,'Это название сохранено в архиве удалённой характеристики. Повторно создавать её нельзя.');
  const duplicate=vocabulary.find(p=>p.id!==except && [p.name,...(p.global_aliases??[])].some(label=>termKey(label)===key))
    ?? matchParameter(vocabulary,name);
  if (duplicate && duplicate.id!==except)
    fail(409,'Выберите существующий параметр «'+duplicate.name+'» в списке.');
  if ((await c.query(`SELECT 1 FROM specs.parameters WHERE catalog.strict_key(name)=catalog.strict_key($1)
      AND ($2::uuid IS NULL OR id<>$2) LIMIT 1`,[name,except])).rowCount)
    fail(409,'Такой параметр уже есть в общем справочнике.');
  if ((await c.query('SELECT 1 FROM specs.current_terms WHERE term_key=$1 AND parameter_id IS NOT NULL LIMIT 1',[termKey(name)])).rowCount)
    fail(409,'Название уже сопоставлено с параметром типа. Сначала проверьте правило.');
}

export async function addTypeParameters(c:pg.PoolClient,actor:Parameters<Audit>[1],typeId:string,
  parameterIds:string[],audit:Audit) {
  const {rows}=await c.query<{parameter_id:string}>(`INSERT INTO specs.type_parameters(type_id,parameter_id,created_by)
    SELECT $1,unnest($2::uuid[]),$3 ON CONFLICT DO NOTHING RETURNING parameter_id`,[typeId,parameterIds,actor.id]);
  if(rows.length) {
    await c.query('UPDATE taxonomy.part_types SET revision=revision+1 WHERE id=$1',[typeId]);
    for(const row of rows) await audit(c,actor,'specs.type.assigned','specs.type_parameters',typeId,'success',{parameter_id:row.parameter_id});
  }
  return rows.length;
}

export async function createParameter(c:pg.PoolClient,actor:Parameters<Audit>[1],d:Definition,fail:Fail,audit:Audit,sort_order=0) {
  validateDefinition(d,fail);
  await directoryLock(c);
  await lockLabels(c,[d.name]);
  await ensureName(c,d.name,fail);
  const def=(await c.query(`INSERT INTO specs.parameters(name,kind,unit,options,common,created_by,sort_order)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *`,
    [d.name,d.kind,d.unit,d.options,d.common,actor.id,sort_order])).rows[0];
  if (!def) fail(409,'Такой параметр уже есть в общем справочнике.');
  await audit(c,actor,'specs.parameter.created','specs.parameters',def.id,'success',{definition:JSON.stringify(def)});
  return def;
}

async function lockTypes(c:pg.PoolClient,ids:string[],fail:Fail) {
  const unique=[...new Set(ids)].sort();
  const locked=await c.query('SELECT id FROM taxonomy.part_types WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',[unique]);
  if(locked.rowCount!==unique.length) fail(400,'Выбранный тип запчасти не найден.');
}

async function linksFor(c:pg.PoolClient,parameterId:string) {
  return (await c.query<Link>(`SELECT type_id,sort_order FROM specs.type_parameters WHERE parameter_id=$1 ORDER BY type_id`,[parameterId])).rows;
}

async function saveLinks(c:pg.PoolClient,parameterId:string,before:Link[],after:Link[],actor:string) {
  const previous=new Map(before.map(link=>[link.type_id,link.sort_order]));
  const next=new Map(after.map(link=>[link.type_id,link.sort_order]));
  const changed=[...new Set([...previous.keys(),...next.keys()])].filter(type=>previous.get(type)!==next.get(type));
  if(!changed.length) return;
  await c.query('DELETE FROM specs.type_parameters WHERE parameter_id=$1 AND NOT type_id=ANY($2::uuid[])',
    [parameterId,[...next.keys()]]);
  await c.query(`INSERT INTO specs.type_parameters AS tp(type_id,parameter_id,created_by,sort_order)
    SELECT type_id,$1,$2,sort_order FROM jsonb_to_recordset($3::jsonb) AS link(type_id uuid,sort_order integer)
      ORDER BY type_id
    ON CONFLICT(type_id,parameter_id) DO UPDATE SET sort_order=excluded.sort_order
      WHERE tp.sort_order IS DISTINCT FROM excluded.sort_order`,[parameterId,actor,JSON.stringify(after)]);
  await c.query('UPDATE taxonomy.part_types SET revision=revision+1 WHERE id=ANY($1::uuid[])',[changed]);
}

const canChangeFormat=`NOT p.identification AND p.merged_into IS NULL AND p.deleted_at IS NULL
  AND NOT EXISTS(SELECT FROM specs.part_values v WHERE v.parameter_id=p.id)
  AND NOT EXISTS(SELECT FROM specs.type_terms t WHERE t.parameter_id=p.id)
  AND NOT EXISTS(SELECT FROM specs.parameters m WHERE m.merged_into=p.id)`;

async function directory(c:pg.PoolClient) {
  const parameters=await c.query(`WITH data AS MATERIALIZED (
    SELECT v.parameter_id,v.state,v.value,v.stale,v.reviewed_at,a.type_id FROM specs.all_checked_values v
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=v.part_id
  ), usage AS (
    SELECT parameter_id,count(*) FILTER(WHERE state<>'unknown')::int AS usage_count,
      count(*) FILTER(WHERE state<>'unknown' AND reviewed_at IS NOT NULL AND NOT stale)::int AS confirmed_count
    FROM data GROUP BY parameter_id
  ), examples AS (
    SELECT parameter_id,value,count(*)::int AS count,
      row_number() OVER(PARTITION BY parameter_id ORDER BY count(*) DESC,value) AS rank
    FROM data WHERE state='known' AND NOT stale GROUP BY parameter_id,value
  ), type_usage AS (
    SELECT type_id,parameter_id,count(*) FILTER(WHERE state<>'unknown')::int AS usage_count,
      count(*) FILTER(WHERE state<>'unknown' AND reviewed_at IS NOT NULL AND NOT stale)::int AS confirmed_count
    FROM data WHERE type_id IS NOT NULL GROUP BY type_id,parameter_id
  ), type_examples AS (
    SELECT type_id,parameter_id,value,count(*)::int AS count,
      row_number() OVER(PARTITION BY type_id,parameter_id ORDER BY count(*) DESC,value) AS rank
    FROM data WHERE type_id IS NOT NULL AND state='known' AND NOT stale GROUP BY type_id,parameter_id,value
  )
  SELECT p.id,p.name,p.kind,p.unit,p.options,p.common,p.identification,p.revision,p.sort_order,p.merged_into,p.deleted_at,p.deleted_by,
    target.name AS merged_into_name,(${canChangeFormat}) AS can_change_format,
    ARRAY(SELECT a.label FROM specs.parameter_aliases a WHERE a.parameter_id=p.id ORDER BY a.term_key) AS aliases,
    coalesce((SELECT json_agg(json_build_object('id',t.id,'name',t.name,'sort_order',l.sort_order,
      'usage_count',coalesce(tu.usage_count,0),'confirmed_count',coalesce(tu.confirmed_count,0),
      'examples',coalesce((SELECT json_agg(json_build_object('value',te.value,'count',te.count) ORDER BY te.rank)
        FROM type_examples te WHERE te.type_id=t.id AND te.parameter_id=p.id AND te.rank<=10),'[]'))
      ORDER BY lower(t.name),t.id) FROM specs.type_parameters l JOIN taxonomy.part_types t ON t.id=l.type_id
      LEFT JOIN type_usage tu ON tu.type_id=t.id AND tu.parameter_id=p.id
      WHERE l.parameter_id=p.id),'[]') AS types,
    coalesce(u.usage_count,0) AS usage_count,coalesce(u.confirmed_count,0) AS confirmed_count,
    coalesce((SELECT json_agg(json_build_object('value',e.value,'count',e.count) ORDER BY e.rank)
      FROM examples e WHERE e.parameter_id=p.id AND e.rank<=10),'[]') AS examples
  FROM specs.parameters p LEFT JOIN specs.parameters target ON target.id=p.merged_into
  LEFT JOIN usage u ON u.parameter_id=p.id
  ORDER BY (p.merged_into IS NOT NULL OR p.deleted_at IS NOT NULL),p.sort_order,lower(p.name),p.id`);
  const types=await c.query('SELECT id,name,revision FROM taxonomy.part_types ORDER BY lower(name),id');
  return {parameters:parameters.rows,types:types.rows};
}

// Deletion changes the active directory, not the immutable value history.
const deletionInput=z.strictObject({parameter_id:id,confirmation:z.string().regex(/^[a-f0-9]{64}$/).optional()});

async function lockDeletion(c:pg.PoolClient,parameterId:string,fail:Fail) {
  // Same lock order as card edits and parameter merges: brands, parts, types,
  // directory, parameter. New writes wait on the parameter guard in SQL.
  const parts=(await c.query<{id:string;brand_id:string}>(`SELECT p.id,p.brand_id FROM catalog.parts p JOIN specs.part_values v ON v.part_id=p.id
    WHERE v.parameter_id=$1 ORDER BY p.id`,[parameterId])).rows;
  const brands=[...new Set(parts.map(part=>part.brand_id))];
  await c.query('SELECT id FROM catalog.brands WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[brands]);
  const locked=(await c.query<{id:string;brand_id:string}>(`SELECT id,brand_id FROM catalog.parts
    WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[parts.map(part=>part.id)])).rows;
  const brandSet=new Set(brands);
  if(locked.length!==parts.length || locked.some(part=>!brandSet.has(part.brand_id)))
    fail(409,'Детали изменились. Повторите расчёт удаления.');
  const links=await linksFor(c,parameterId);
  const typeIds=links.map(link=>link.type_id);
  await lockTypes(c,typeIds,fail);
  await directoryLock(c);
  await c.query('SELECT id FROM specs.parameters WHERE id=$1 FOR UPDATE',[parameterId]);
  return {parts:new Set(locked.map(part=>part.id)),types:new Set(typeIds)};
}

async function deletionPlan(c:pg.PoolClient,parameterId:string,fail:Fail,locks?:Awaited<ReturnType<typeof lockDeletion>>) {
  const parameter=(await c.query(`SELECT id,name,kind,unit,options,common,identification,revision,sort_order,merged_into,deleted_at
    FROM specs.parameters WHERE id=$1`,[parameterId])).rows[0];
  if(!parameter) fail(404,'Характеристика не найдена.');
  if(parameter.deleted_at) fail(409,'Характеристика уже удалена. Обновите справочник.');
  if(parameter.merged_into) fail(409,'Характеристика уже объединена. Обновите справочник.');
  const values=(await c.query(`SELECT v.part_id,v.revision,v.state,v.reviewed_at,v.stale,p.revision AS part_revision,b.revision AS brand_revision
    FROM specs.checked_values v JOIN catalog.parts p ON p.id=v.part_id JOIN catalog.brands b ON b.id=p.brand_id
    WHERE v.parameter_id=$1 ORDER BY v.part_id`,[parameterId])).rows;
  const types=(await c.query(`SELECT l.type_id,l.sort_order,t.revision FROM specs.type_parameters l
    JOIN taxonomy.part_types t ON t.id=l.type_id WHERE l.parameter_id=$1 ORDER BY l.type_id`,[parameterId])).rows;
  if(locks && (values.some(v=>!locks.parts.has(v.part_id)) || types.some(t=>!locks.types.has(t.type_id))))
    fail(409,'Состав деталей или назначений изменился. Повторите расчёт удаления.');
  const aliases=(await c.query('SELECT term_key,label FROM specs.parameter_aliases WHERE parameter_id=$1 ORDER BY term_key',[parameterId])).rows;
  const terms=(await c.query(`SELECT type_id,label,term_key,revision FROM specs.current_terms
    WHERE parameter_id=$1 ORDER BY type_id,term_key`,[parameterId])).rows;
  const counts={types:types.length,values:values.filter(v=>v.state!=='unknown').length,
    confirmed:values.filter(v=>v.state!=='unknown' && v.reviewed_at && !v.stale).length,
    cleared:values.filter(v=>v.state==='unknown').length,aliases:aliases.length,terms:terms.length};
  const token=createHash('sha256').update(JSON.stringify([parameter,values,types,aliases,terms])).digest('hex');
  return {plan:{token,parameter:{id:parameter.id,name:parameter.name,kind:parameter.kind,unit:parameter.unit,revision:parameter.revision},counts},types};
}

export function registerParameterDirectory(route:Route,fail:Fail,audit:Audit) {
  const path='/api/specifications/directory';
  route('get',path,'catalog.read',async c=>{
    await c.query('SET LOCAL jit=off');
    return directory(c);
  });
  route('post',path,'catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const d=directoryInput.parse(req.body);
    await lockTypes(c,d.types.map(link=>link.type_id),fail);
    const def=await createParameter(c,actor,d,fail,audit,d.sort_order);
    await saveLinks(c,def.id,[],d.types,actor.id);
    if(d.types.length) await audit(c,actor,'specs.parameter.types.updated','specs.parameters',def.id,'success',
      {types:JSON.stringify(d.types)});
    return {parameter:(await c.query('SELECT * FROM specs.parameters WHERE id=$1',[def.id])).rows[0]};
  });
  route('post',path+'/delete','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const {parameter_id,confirmation}=deletionInput.parse(req.body);
    await c.query('SET LOCAL jit=off');
    const locks=confirmation?await lockDeletion(c,parameter_id,fail):undefined;
    const {plan,types}=await deletionPlan(c,parameter_id,fail,locks);
    if(!confirmation) return {plan};
    if(plan.token!==confirmation) fail(409,'Данные изменились. Сверьте новый расчёт удаления.');
    await c.query('DELETE FROM specs.type_parameters WHERE parameter_id=$1',[parameter_id]);
    await c.query('UPDATE taxonomy.part_types SET revision=revision+1 WHERE id=ANY($1::uuid[])',
      [types.map(type=>type.type_id)]);
    await c.query('UPDATE specs.parameters SET deleted_at=clock_timestamp(),deleted_by=$2 WHERE id=$1',
      [parameter_id,actor.id]);
    await audit(c,actor,'specs.parameter.deleted','specs.parameters',parameter_id,'success',
      {name:plan.parameter.name,counts:JSON.stringify(plan.counts),types:JSON.stringify(types)});
    return {deleted:true,parameter_id,counts:plan.counts};
  });
  route('put',path+'/:id','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const parameterId=id.parse(req.params.id),d=directoryInput.extend({revision,types:typeLinks}).parse(req.body);
    validateDefinition(d,fail);
    const nameHint=(await c.query('SELECT name FROM specs.parameters WHERE id=$1',[parameterId])).rows[0]?.name;
    if(!nameHint) fail(404,'Действующая характеристика не найдена.');
    const hint=await linksFor(c,parameterId);
    await lockTypes(c,[...hint,...d.types].map(link=>link.type_id),fail);
    await directoryLock(c);
    await lockLabels(c,[nameHint,d.name]);
    const before=(await c.query('SELECT * FROM specs.parameters WHERE id=$1 FOR UPDATE',[parameterId])).rows[0];
    if(!before || before.merged_into || before.deleted_at) fail(404,'Действующая характеристика не найдена.');
    if(before.revision!==d.revision) fail(409,'Характеристика или наборы типов изменились. Обновите справочник.');
    const {can_change_format}=(await c.query(`SELECT (${canChangeFormat}) AS can_change_format
      FROM specs.parameters p WHERE p.id=$1`,[parameterId])).rows[0];
    if(!can_change_format && (before.kind!==d.kind || before.unit!==d.unit))
      fail(409,'Формат и единицу уже используемой или системной характеристики менять нельзя.');
    if(before.kind==='choice' && d.kind==='choice') {
      const removed=before.options.filter((option:string)=>!d.options.includes(option));
      if(removed.length && (await c.query(`SELECT FROM specs.value_versions
        WHERE parameter_id=$1 AND snapshot->>'value'=ANY($2::text[]) LIMIT 1`,[parameterId,removed])).rowCount)
        fail(409,'Этот вариант уже использован в карточках или истории. Сохраните его в списке.');
    }
    if(before.name!==d.name) {
      await ensureName(c,d.name,fail,parameterId);
      if(termKey(before.name)!==termKey(d.name)) {
        await c.query('DELETE FROM specs.parameter_aliases WHERE term_key=$1 AND parameter_id=$2',[termKey(d.name),parameterId]);
        await c.query(`INSERT INTO specs.parameter_aliases(label,term_key,parameter_id) VALUES($1,$2,$3)
          ON CONFLICT(term_key) DO NOTHING`,[before.name,termKey(before.name),parameterId]);
        const alias=(await c.query('SELECT parameter_id FROM specs.parameter_aliases WHERE term_key=$1',[termKey(before.name)])).rows[0];
        if(alias.parameter_id!==parameterId) fail(409,'Прежнее название уже закреплено за другой характеристикой.');
      }
    }
    const oldLinks=await linksFor(c,parameterId);
    // Changes from another type editor advance the definition's revision.
    // Check the actual links after acquiring all locks to prevent lost edits.
    if(JSON.stringify(oldLinks)!==JSON.stringify(hint))
      fail(409,'Наборы типов изменились. Обновите справочник.');
    await c.query(`UPDATE specs.parameters SET name=$2,kind=$3,unit=$4,options=$5,common=$6,sort_order=$7
      WHERE id=$1`,[parameterId,d.name,d.kind,d.unit,d.options,d.common,d.sort_order]);
    await saveLinks(c,parameterId,oldLinks,d.types,actor.id);
    const row=(await c.query('SELECT * FROM specs.parameters WHERE id=$1',[parameterId])).rows[0];
    await audit(c,actor,'specs.parameter.updated','specs.parameters',parameterId,'success',{
      before:JSON.stringify({...before,types:oldLinks}),after:JSON.stringify({...row,types:d.types}),
    });
    return {parameter:row};
  });
}
