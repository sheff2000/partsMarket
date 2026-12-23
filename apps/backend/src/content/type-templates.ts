import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { z } from 'zod';
import type { Fail, Route } from '../catalog/routes.js';
import { fingerprint } from '../taxonomy/tree.js';
import { planGeneratedCopies } from './generated.js';
import { renderTypeTemplate, templateFormatError, typeTemplateDraft, templateRevision, typeRevision,
  type TemplatePayload } from './template-copy.js';

type Client=pg.PoolClient;
type TypeIdentity={id:string;name:string;revision:string};
type Head={
  type_id:string;revision:string;draft:TemplatePayload;draft_type_name:string;
  approved:TemplatePayload|null;approved_revision:string|null;approved_type_name:string|null;
  active_since_revision:string|null;updated_by:string;updated_at:Date;
  approved_by:string|null;approved_at:Date|null;method:string;
};
type Status='missing'|'draft'|'approved'|'draft_with_approved'|'withdrawn'|'type_changed';
const basis=z.strictObject({type_revision:typeRevision,revision:templateRevision});
const reason=z.string().trim().min(1).max(500).refine(value=>!value.includes('\0'));
const approval=basis.extend({token:z.string().regex(/^[0-9a-f]{64}$/),reason});
const withdrawal=basis.extend({reason});
const id=z.uuid().transform(value=>value.toLowerCase());

function status(type:TypeIdentity,head:Head|null):Status {
  if(!head) return 'missing';
  if(head.draft_type_name!==type.name) return 'type_changed';
  if(head.approved && head.approved_type_name!==type.name) return 'draft';
  if(!head.approved) return head.method==='withdraw'?'withdrawn':'draft';
  return isDeepStrictEqual(head.draft,head.approved)?'approved':'draft_with_approved';
}

async function current(c:Client,typeId:string,fail:Fail,lock=false) {
  const type=(await c.query<TypeIdentity>('SELECT id,name,revision FROM taxonomy.part_types WHERE id=$1'+(lock?' FOR SHARE':''),[typeId])).rows[0];
  if(!type) fail(404,'Тип запчасти не найден.');
  const head=(await c.query<Head>(`SELECT h.*,(SELECT method FROM content.type_template_versions v
    WHERE v.type_id=h.type_id AND v.revision=h.revision) AS method
    FROM content.type_templates h WHERE type_id=$1${lock?' FOR UPDATE OF h':''}`,[typeId])).rows[0]??null;
  return {type,head};
}

export async function readTypeTemplate(c:Client,typeId:string,fail:Fail) {
  const {type,head}=await current(c,typeId,fail);
  const history=(await c.query(`SELECT v.revision,v.method,v.created_at,u.display_name AS author,
    v.snapshot->'draft' AS draft,v.snapshot->'approved' AS approved
    FROM content.type_template_versions v JOIN staff.users u ON u.id=v.actor_id
    WHERE v.type_id=$1 ORDER BY v.revision DESC LIMIT 30`,[typeId])).rows;
  const queue=(await c.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE finished_at IS NULL)::int AS pending,
    count(*) FILTER(WHERE finished_at IS NOT NULL)::int AS finished,coalesce(sum(applied),0)::int AS applied,
    count(*) FILTER(WHERE finished_at IS NOT NULL AND applied IS NULL)::int AS failed
    FROM content.generation_jobs WHERE template_type_id=$1 AND template_revision=$2`,
    [typeId,head?.approved_revision??null])).rows[0];
  const coverage=(await c.query(`SELECT count(*)::int AS parts,count(g.part_id)::int AS active,
    count(g.part_id) FILTER(WHERE g.template_revision=$2)::int AS current
    FROM taxonomy.part_type_assignments a LEFT JOIN content.active_generated_copies g USING(part_id)
    WHERE a.type_id=$1`,[typeId,head?.approved_revision??null])).rows[0];
  return {type,revision:head?.revision??'0',draft:head?.draft??null,approved:head?.approved??null,
    approved_revision:head?.approved_revision??null,status:status(type,head),updated_at:head?.updated_at??null,
    approved_at:head?.approved_at??null,history,queue,coverage};
}

export async function listTypeTemplates(c:Client) {
  const rows=(await c.query<Head & {name:string;catalog_revision:string;id:string}>(`SELECT h.*,t.id,t.name,t.revision AS catalog_revision,
    (SELECT method FROM content.type_template_versions v WHERE v.type_id=h.type_id AND v.revision=h.revision) AS method
    FROM taxonomy.part_types t LEFT JOIN content.type_templates h ON h.type_id=t.id
    ORDER BY lower(t.name),t.id`)).rows;
  return {items:rows.map(row=>({type_id:row.id,status:status({id:row.id,name:row.name,revision:row.catalog_revision},row.type_id?row:null),
    revision:row.revision??'0',approved_revision:row.approved_revision??null}))};
}

async function lockTemplate(c:Client,typeId:string,expected:z.infer<typeof basis>,fail:Fail) {
  // Match the generation worker: taxonomy, generation, then the row.
  await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
  await c.query('SELECT pg_advisory_xact_lock(742001,48)');
  const {type,head}=await current(c,typeId,fail,true);
  if(type.revision!==expected.type_revision || (head?.revision??'0')!==expected.revision)
    fail(409,'Тип или шаблон изменился. Откройте актуальную версию.');
  return {type,head};
}

async function journal(c:Client,typeId:string,method:string,actorId:string,explanation?:string) {
  const result=await c.query(`INSERT INTO content.type_template_versions(type_id,revision,method,snapshot,actor_id)
    SELECT type_id,revision,$2,to_jsonb(t)||jsonb_build_object('reason',$4::text),$3
    FROM content.type_templates t WHERE type_id=$1`,[typeId,method,actorId,explanation??null]);
  if(result.rowCount!==1) throw new Error('Template journal was not saved');
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success','content.type_templates',$3,$4)`,
    [actorId,'content.template.'+method,typeId,{reason:explanation??''}]);
}

export async function saveTypeTemplateDraft(c:Client,typeId:string,raw:unknown,actorId:string,fail:Fail,
  method:'draft'|'codex_mcp'='draft') {
  const input=typeTemplateDraft.parse(raw);
  const payload={ru:input.ru,uk:input.uk};
  const invalid=templateFormatError(payload,false);
  if(invalid) fail(400,invalid);
  const {type,head}=await lockTemplate(c,typeId,input,fail);
  if(head && head.draft_type_name===type.name && isDeepStrictEqual(head.draft,payload))
    return readTypeTemplate(c,typeId,fail);
  if(head) {
    await c.query(`UPDATE content.type_templates SET draft=$2,draft_type_name=$3,revision=revision+1,
      updated_by=$4,updated_at=clock_timestamp() WHERE type_id=$1`,[typeId,payload,type.name,actorId]);
  } else {
    await c.query(`INSERT INTO content.type_templates(type_id,draft,draft_type_name,updated_by)
      VALUES($1,$2,$3,$4)`,[typeId,payload,type.name,actorId]);
  }
  await journal(c,typeId,method,actorId);
  return readTypeTemplate(c,typeId,fail);
}

function candidate(type:TypeIdentity,head:Head|null,expected:z.infer<typeof basis>,fail:Fail) {
  if(type.revision!==expected.type_revision || (head?.revision??'0')!==expected.revision)
    fail(409,'Тип или шаблон изменился. Откройте актуальную версию.');
  if(!head || head.draft_type_name!==type.name) fail(400,'Сохраните черновик для текущего названия типа.');
  const invalid=templateFormatError(head.draft,true);
  if(invalid) fail(400,invalid);
  if(head.approved_type_name===type.name && isDeepStrictEqual(head.approved,head.draft))
    fail(400,'Шаблон уже утверждён. Сохраните новую редакцию для обновления.');
  return head;
}

async function plan(c:Client,type:TypeIdentity,head:Head,actorId:string) {
  const parts=(await c.query<{part_id:string}>('SELECT part_id FROM taxonomy.part_type_assignments WHERE type_id=$1 ORDER BY part_id',[type.id])).rows.map(row=>row.part_id);
  const revision=(BigInt(head.revision)+1n).toString();
  const summary={parts:parts.length,ready:0,refresh:0,review:0,protected:0,none:0};
  const tokens=[];
  for(let offset=0;offset<parts.length;offset+=100) {
    const result=await planGeneratedCopies(c,parts.slice(offset,offset+100),{type_id:type.id,revision,payload:head.draft,actor_id:actorId});
    summary.ready+=result.summary.ready;
    summary.refresh+=result.summary.refresh;
    summary.review+=result.summary.review;
    summary.none+=result.summary.none;
    summary.protected+=result.items.filter(item=>item.reasons.includes('protected') || item.reasons.includes('rolled_back')).length;
    tokens.push(result.token);
  }
  const token=fingerprint([type,head.revision,head.draft,head.approved_revision,parts,tokens]);
  return {token,summary,copy:renderTypeTemplate(head.draft)};
}

export async function previewTypeTemplate(c:Client,typeId:string,raw:unknown,actorId:string,fail:Fail) {
  const expected=basis.parse(raw);
  const {type,head}=await current(c,typeId,fail);
  return plan(c,type,candidate(type,head,expected,fail),actorId);
}

export async function approveTypeTemplate(c:Client,typeId:string,raw:unknown,actorId:string,fail:Fail) {
  const input=approval.parse(raw);
  const {type,head:stored}=await lockTemplate(c,typeId,input,fail);
  const head=candidate(type,stored,input,fail);
  const preview=await plan(c,type,head,actorId);
  if(preview.token!==input.token) fail(409,'Состав деталей изменился. Повторите предварительный расчёт.');
  const updated=(await c.query<{revision:string}>(`UPDATE content.type_templates SET
    approved=draft,approved_type_name=draft_type_name,approved_revision=revision+1,
    active_since_revision=CASE WHEN approved_type_name=draft_type_name THEN active_since_revision ELSE revision+1 END,
    approved_by=$2,approved_at=clock_timestamp(),updated_by=$2,updated_at=clock_timestamp(),revision=revision+1
    WHERE type_id=$1 RETURNING revision`,[typeId,actorId])).rows[0]!;
  await journal(c,typeId,'approve',actorId,input.reason);
  const jobs=await c.query(`INSERT INTO content.generation_jobs(part_id,template_type_id,template_revision)
    SELECT part_id,type_id,$2 FROM taxonomy.part_type_assignments WHERE type_id=$1
    ON CONFLICT(part_id) DO UPDATE SET generation=content.generation_jobs.generation+1,attempts=0,
      retry_at=clock_timestamp(),finished_at=NULL,applied=NULL,template_type_id=excluded.template_type_id,
      template_revision=excluded.template_revision`,[typeId,updated.revision]);
  return {...await readTypeTemplate(c,typeId,fail),queued:jobs.rowCount??0};
}

export async function withdrawTypeTemplate(c:Client,typeId:string,raw:unknown,actorId:string,fail:Fail) {
  const input=withdrawal.parse(raw);
  const {head}=await lockTemplate(c,typeId,input,fail);
  if(!head?.approved) fail(409,'Действующий утверждённый шаблон отсутствует.');
  await c.query(`UPDATE content.type_templates SET approved=NULL,approved_type_name=NULL,approved_revision=NULL,
    active_since_revision=NULL,approved_by=NULL,approved_at=NULL,revision=revision+1,
    updated_by=$2,updated_at=clock_timestamp() WHERE type_id=$1`,[typeId,actorId]);
  await journal(c,typeId,'withdraw',actorId,input.reason);
  return readTypeTemplate(c,typeId,fail);
}

export function registerTypeTemplates(route:Route,fail:Fail) {
  const base='/api/content/type-templates';
  route('get',base,'catalog.read',async c=>listTypeTemplates(c));
  route('get',base+'/:id','catalog.read',async(c,req)=>readTypeTemplate(c,id.parse(req.params.id),fail));
  route('put',base+'/:id/draft','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return saveTypeTemplateDraft(c,id.parse(req.params.id),req.body,actor.id,fail);
  });
  route('post',base+'/:id/preview','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return previewTypeTemplate(c,id.parse(req.params.id),req.body,actor.id,fail);
  });
  route('post',base+'/:id/approve','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return approveTypeTemplate(c,id.parse(req.params.id),req.body,actor.id,fail);
  });
  route('post',base+'/:id/withdraw','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return withdrawTypeTemplate(c,id.parse(req.params.id),req.body,actor.id,fail);
  });
}
