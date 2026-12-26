import { rework, reworkQuery } from './rework.js';
import { registerTerms } from './terms.js';
import { registerActions } from './actions.js';
import { valueHistory } from './history.js';
import { assessPart, definitions } from './report.js';
import { matchParameter, termKey, vocabulary } from './vocabulary.js';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { lockEvidence, readSources } from '../content/routes.js';

const uuid = z.uuid().transform(v => v.toLowerCase());
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/);
const text = (max:number) => z.string().trim().max(max).refine(s => !s.includes('\0'));
const parameter = z.strictObject({
  name:text(120).refine(Boolean), kind:z.enum(['text','number','boolean','choice']),
  unit:text(24).default(''), options:z.array(text(100).refine(Boolean)).max(50).default([]),
  common:z.boolean().default(false),
});
const change = z.strictObject({
  part_revision:revision, brand_revision:revision, revision:z.union([revision,z.literal('0')]),
  parameter_id:uuid.optional(), create:parameter.optional(), recommend_for:uuid.optional(),
  state:z.enum(['known','absent','na','unknown']), value:text(500), note:text(1000).default(''),
  sources:z.array(z.strictObject({id:uuid,revision})).max(100), finish:z.boolean(),
});

async function read(c:pg.PoolClient, id:string, identity:Awaited<ReturnType<typeof lockEvidence>>) {
  const type = (await c.query(`SELECT t.id,t.name FROM taxonomy.part_type_assignments a
    JOIN taxonomy.part_types t ON t.id=a.type_id WHERE a.part_id=$1`,[id])).rows[0] ?? null;
  const parameters=await vocabulary(c,id);
  const values = (await c.query(`SELECT v.*,u.display_name AS author,r.display_name AS reviewer,
    coalesce((SELECT json_agg(json_build_object('id',l.source_id,'revision',l.source_revision::text) ORDER BY l.source_id)
      FROM specs.value_sources l WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id),'[]') AS sources
    FROM specs.checked_values v JOIN staff.users u ON u.id=v.updated_by
    LEFT JOIN staff.users r ON r.id=v.reviewed_by WHERE part_id=$1 ORDER BY v.updated_at DESC`,[id])).rows;
  return { type, parameters, values, sources:await readSources(c,id,identity) };
}

export function registerSpecifications(route:Route, fail:Fail, audit:Audit) {
  async function addTypeParameters(c:pg.PoolClient,actor:Parameters<Audit>[1],typeId:string,parameterIds:string[]) {
    const {rows}=await c.query<{parameter_id:string}>(`INSERT INTO specs.type_parameters(type_id,parameter_id,created_by)
      SELECT $1,unnest($2::uuid[]),$3 ON CONFLICT DO NOTHING RETURNING parameter_id`,[typeId,parameterIds,actor.id]);
    if (rows.length) {
      // Protect an already-open editor of the full type set.
      await c.query('UPDATE taxonomy.part_types SET revision=revision+1 WHERE id=$1',[typeId]);
      for (const row of rows) await audit(c,actor,'specs.type.assigned','specs.type_parameters',typeId,'success',{parameter_id:row.parameter_id});
    }
    return rows.length;
  }
  async function createParameter(c:pg.PoolClient,actor:Parameters<Audit>[1],d:z.infer<typeof parameter>) {
    const {name,kind,unit,options,common}=d;
    if (kind!=='number' && unit) fail(400,'Единицу можно указать только для числа.');
    if ((kind==='choice' ? options.length<2 : options.length>0) ||
      new Set(options.map(s=>s.toLowerCase())).size!==options.length) fail(400,'Для списка задайте минимум два разных варианта.');
    const key=termKey(name);
    await c.query('SELECT pg_advisory_xact_lock(742042,hashtext($1))',[key]);
    const duplicate=matchParameter(await definitions(c),name);
    if (duplicate) fail(409,'Выберите существующий параметр «'+duplicate.name+'» в списке.');
    if ((await c.query("SELECT to_regclass('specs.current_terms') IS NOT NULL AS ready")).rows[0].ready &&
      (await c.query('SELECT 1 FROM specs.current_terms WHERE term_key=$1 AND parameter_id IS NOT NULL LIMIT 1',[key])).rowCount)
      fail(409,'Название уже сопоставлено с параметром типа. Сначала проверьте правило.');
    const def=(await c.query(`INSERT INTO specs.parameters(name,kind,unit,options,common,created_by)
      VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *`,[name,kind,unit,options,common,actor.id])).rows[0];
    if (!def) fail(409,'Такой параметр уже есть в общем справочнике.');
    await audit(c,actor,'specs.parameter.created','specs.parameters',def.id,'success',{definition:JSON.stringify(def)});
    return def;
  }
  route('post','/api/specifications/parameters','catalog.manage',async(c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const {id,name,kind,unit,common,options}=await createParameter(c,actor,parameter.parse(req.body));
    return {parameter:{id,name,kind,unit,common,options}};
  });
  route('get','/api/specifications/rework/types','catalog.read',async c=>{
    await c.query('SET LOCAL jit=off');
    const types=await c.query(`WITH processed AS (
      SELECT a.type_id,a.part_id FROM taxonomy.part_type_assignments a
      WHERE a.type_id IS NOT NULL AND (EXISTS (SELECT FROM specs.part_values WHERE part_id=a.part_id)
        OR EXISTS (SELECT FROM enrichment.runs WHERE part_id=a.part_id AND block='specifications' AND status='completed'))
    ), fields AS (
      SELECT t.type_id,t.parameter_id FROM specs.type_parameters t JOIN specs.parameters f ON f.id=t.parameter_id
      WHERE NOT f.identification
    )
    SELECT t.id,t.name,count(p.part_id)::int AS processed,
      count(p.part_id) FILTER (WHERE EXISTS (SELECT FROM fields f WHERE f.type_id=t.id AND NOT EXISTS
        (SELECT FROM specs.part_values v WHERE v.part_id=p.part_id AND v.parameter_id=f.parameter_id)))::int AS incomplete
    FROM taxonomy.part_types t LEFT JOIN processed p ON p.type_id=t.id GROUP BY t.id
    ORDER BY incomplete DESC,processed DESC,lower(t.name),t.id`);
    return {types:types.rows};
  });
  route('post','/api/specifications/rework','catalog.read',async(c,req)=>{
    await c.query('SET LOCAL jit=off');
    return rework(c,reworkQuery.parse(req.body));
  });
  route('post','/api/specifications/rework/type-parameters','catalog.manage',async(c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const {type_id,parameter_ids}=z.strictObject({type_id:uuid,
      parameter_ids:z.array(uuid).min(1).refine(values=>new Set(values).size===values.length)}).parse(req.body);
    if (!(await c.query('SELECT id FROM taxonomy.part_types WHERE id=$1 FOR UPDATE',[type_id])).rowCount)
      fail(404,'Тип запчасти не найден.');
    const fields=await c.query('SELECT id FROM specs.parameters WHERE id=ANY($1::uuid[]) AND NOT identification',[parameter_ids]);
    if (fields.rowCount!==parameter_ids.length) fail(400,'Выберите существующие технические характеристики.');
    return {added:await addTypeParameters(c,actor,type_id,parameter_ids)};
  });
  registerActions(route,fail);
  registerTerms(route,fail,audit);
  const path='/api/specifications/parts/:id';
  route('get',path,'catalog.read',async (c,req)=>{
    const id=uuid.parse(req.params.id);
    return read(c,id,await lockEvidence(fail,c,id));
  });
  route('get',path+'/assessment','catalog.read',async (c,req)=>{
    const id=uuid.parse(req.params.id);
    await lockEvidence(fail,c,id);
    return {assessment:await assessPart(c,id)};
  });
  route('get',path+'/history/:parameter','catalog.read',async (c,req)=>{
    const id=uuid.parse(req.params.id), parameter=uuid.parse(req.params.parameter);
    const {before}=z.strictObject({before:revision.refine(s=>BigInt(s)<=9223372036854775807n).optional()}).parse(req.query);
    await lockEvidence(fail,c,id);
    return valueHistory(c,id,parameter,before);
  });
  route('put',path,'catalog.manage',async (c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id), d=change.parse(req.body);
    const identity=await lockEvidence(fail,c,id,d);
    const current=await read(c,id,identity);
    if (!!d.parameter_id===!!d.create) fail(400,'Выберите один параметр или создайте новый.');
    if (d.recommend_for && current.type?.id!==d.recommend_for) fail(409,'Тип детали изменился. Проверьте назначение параметра.');
    const old=current.values.find(v=>v.parameter_id===d.parameter_id);
    if ((old?.revision ?? '0')!==d.revision) fail(409,'Значение характеристики уже изменено.');
    if ((d.state==='known')!==!!d.value) fail(400,'Укажите значение только для известной характеристики.');
    if (d.state==='unknown' && (!old || d.finish || d.sources.length || d.recommend_for)) fail(400,'Очистить можно только сохранённое значение.');
    if (d.finish && !d.sources.length) fail(400,'Для подтверждения отметьте источник этого значения.');
    const ids=d.sources.map(s=>s.id);
    if (new Set(ids).size!==ids.length) fail(400,'Источник выбран дважды.');
    for (const ref of d.sources) {
      const s=current.sources.find(source=>source.id===ref.id);
      if (!s || s.stale || s.decision==='rejected') fail(400,'Нужен действующий источник этой детали.');
      if (s.revision!==ref.revision) fail(409,'Сведения источника изменились. Сверьте значение.');
    }
    if (d.recommend_for) await c.query('SELECT id FROM taxonomy.part_types WHERE id=$1 FOR UPDATE',[d.recommend_for]);
    let def=current.parameters.find(p=>p.id===d.parameter_id);
    if (d.create) def=await createParameter(c,actor,d.create);
    if (!def) fail(400,'Параметр не найден.');
    let value:string|null=d.value || null;
    if (value && def.kind==='number') {
      value=value.replace(',','.');
      if (!/^-?[0-9]{1,15}([.][0-9]{1,8})?$/.test(value)) fail(400,'Введите число без единицы измерения, до 8 знаков после запятой.');
    }
    if (value && def.kind==='choice' && !def.options.includes(value)) fail(400,'Выберите вариант из списка.');
    if (value && def.kind==='boolean' && !['Да','Нет'].includes(value)) fail(400,'Выберите «Да» или «Нет».');
    if (d.recommend_for) await addTypeParameters(c,actor,d.recommend_for,[def.id]);
    await c.query(`INSERT INTO specs.part_values AS v
      (part_id,parameter_id,kind,state,value,note,brand_id,brand_name,number,updated_by,reviewed_by,reviewed_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $11 THEN $10::uuid END,CASE WHEN $11 THEN clock_timestamp() END)
      ON CONFLICT(part_id,parameter_id) DO UPDATE SET state=excluded.state,value=excluded.value,note=excluded.note,
        brand_id=excluded.brand_id,brand_name=excluded.brand_name,number=excluded.number,updated_by=excluded.updated_by,
        updated_at=clock_timestamp(),reviewed_by=excluded.reviewed_by,reviewed_at=excluded.reviewed_at,revision=v.revision+1`,
      [id,def.id,def.kind,d.state,value,d.note,identity.brand_id,identity.brand_name,identity.number,actor.id,d.finish]);
    await c.query('DELETE FROM specs.value_sources WHERE part_id=$1 AND parameter_id=$2',[id,def.id]);
    await c.query(`INSERT INTO specs.value_sources(part_id,parameter_id,source_id,source_revision)
      SELECT $1,$2,* FROM unnest($3::uuid[],$4::bigint[])`,[id,def.id,ids,d.sources.map(s=>s.revision)]);
    const after=await read(c,id,identity);
    await audit(c,actor,'specs.value.saved','specs.part_values',id,'success',{
      parameter_id:def.id,before:JSON.stringify(old??null),after:JSON.stringify(after.values.find(v=>v.parameter_id===def.id)),
    });
    return after;
  });
}
