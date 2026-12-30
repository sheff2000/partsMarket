import { translationOrder } from '../preview/routes.js';
import { copySafe, copyFormatError } from '../content/copy-quality.js';
import { latestFailures } from './failures.js';
import {diagram} from './location.js';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { randomUUID } from 'node:crypto';
import { models, providerOf } from './models.js';
import { drainResearch, expireResearch, secret, type ResearchOptions } from './queue.js';
import { parkedResearch, resumableResearch } from './status.js';
import { dailyResearchUsage as today } from './quota.js';
import { deletedParameterNamesForPart, termKey, vocabulary, withoutDeletedAttributes } from '../specifications/vocabulary.js';
import { proposalRulesForPart, applyProposalRules } from '../specifications/proposal-rules.js';
export type { ResearchOptions } from './queue.js';
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/);
const modelId = z.string().refine(v => Boolean(providerOf(v)));
const limitChange = z.strictObject({ revision, daily_limit: z.int().positive() });
const settings = z.strictObject({
  ...limitChange.shape, model: modelId, enabled: z.boolean(),
  key: z.string().trim().regex(/^sk-[a-zA-Z0-9_-]{12,500}$/).optional(),
});
const item = z.strictObject({ id: z.uuid(), part_revision: revision, brand_revision: revision });
const block = z.enum(['text','classification','specifications','media','fitment','relations']);
// Each model ID maps to exactly one provider and its server-side credentials.
const selection = { settings_revision: revision, model: modelId.optional() };
const batch = z.strictObject({ parts: z.array(item).min(1).max(100), block:block.optional(),
  blocks:z.array(block).min(1).max(6).optional(), ...selection })
  .refine(d=>!!d.block!==!!d.blocks && (!d.blocks || new Set(d.blocks).size===d.blocks.length));
const launch = z.strictObject({ ...item.omit({ id:true }).shape, ...selection,
  block: z.enum(['text','classification','translation','specifications','media','fitment','relations','locate','localization']),
  phrase_token:z.string().regex(/^[0-9a-f]{64}$/).optional(), diagram_id:z.uuid().optional(), input_revision: revision.optional(),
  target_revision: z.union([revision,z.literal('0')]).optional() })
  .refine(d=>(d.block==='localization')===!!d.phrase_token)
  .refine(d=>d.block==='locate'?!!d.diagram_id && !!d.input_revision:!d.diagram_id);
const authorize = (permissions: string[]) => permissions.includes('catalog.read') && permissions.includes('catalog.manage');
export function registerResearch(route: Route, fail: Fail, audit: Audit, pool: pg.Pool, options: ResearchOptions) {
  async function dispatch(bulk = false) {
    if (options.wake) options.wake();
    else await Promise.all([drainResearch(pool, options), ...(bulk ? [drainResearch(pool, options)] : [])]);
  }
  const base = '/api/research';
  // Administrators can change the quota without access to credentials or provider settings.
  const limitPath = '/api/configuration/research-limit';
  route('get', limitPath, 'configuration.manage', async c => {
    const row = (await c.query('SELECT daily_limit,revision FROM enrichment.settings')).rows[0];
    return { daily_limit:Number(row.daily_limit), revision:row.revision, used:(await c.query(today)).rows[0].used };
  });
  route('put', limitPath, 'configuration.manage', async (c,req,_res,actor) => {
    const d = limitChange.parse(req.body);
    const row = (await c.query('SELECT daily_limit,revision FROM enrichment.settings FOR UPDATE')).rows[0];
    if (row.revision !== d.revision) fail(409,'Настройки ИИ изменились. Обновите страницу.');
    await c.query('UPDATE enrichment.settings SET daily_limit=$1,revision=revision+1',[d.daily_limit]);
    await audit(c,actor,'enrichment.limit.updated','enrichment.settings','default','success',
      { before:String(row.daily_limit), after:String(d.daily_limit) });
    return { ok:true };
  });
  route('get', base + '/settings', 'catalog.read', async (c,_req,_res,actor) => {
    const row = (await c.query('SELECT * FROM enrichment.settings')).rows[0];
    const providers = {
      openai: { configured: Boolean(await options.credentials.read()), editable: Boolean(options.credentials.save) },
      anthropic: { configured: Boolean(await options.anthropic?.read()), editable: Boolean(options.anthropic?.save) },
    };
    return { models,providers,model: row.model, daily_limit: Number(row.daily_limit), enabled: row.enabled, revision: row.revision,
      configured: Boolean(providers[providerOf(row.model) ?? 'openai'].configured),
      used: (await c.query(today)).rows[0].used, admin: actor.superAdmin && authorize(actor.permissions) };
  });
  route('put', base + '/settings', 'catalog.manage', async (c,req,_res,actor) => {
    if (!actor.superAdmin || !authorize(actor.permissions)) fail(403);
    const d = settings.parse(req.body);
    const row = (await c.query('SELECT revision FROM enrichment.settings FOR UPDATE')).rows[0];
    if (row.revision !== d.revision) fail(409, 'Настройки изменились. Обновите страницу.');
    const credentials = secret(options,d.model) ?? fail(400,'Провайдер недоступен.');
    if (d.key && d.key.startsWith('sk-ant-') !== (providerOf(d.model) === 'anthropic')) fail(400,'Ключ не соответствует выбранному провайдеру.');
    if (d.key && !credentials.save) fail(400, 'Ключ задан в окружении сервера.');
    if (d.enabled && !d.key && !await credentials.read()) fail(400, 'Для включения нужен ключ API.');
    await c.query('UPDATE enrichment.settings SET enabled=$1,model=$2,daily_limit=$3,revision=revision+1',
      [d.enabled,d.model,d.daily_limit]);
    await audit(c,actor,'enrichment.settings.updated','enrichment.settings','default','success',
      { model: d.model, daily_limit: String(d.daily_limit), enabled: String(d.enabled), key_changed: String(!!d.key) });
    if (d.key) await credentials.save!(d.key);
    return { ok: true };
  });

  async function order(c:pg.PoolClient,d:{model?:string;settings_revision:string}) {
    const config = (await c.query('SELECT * FROM enrichment.settings FOR UPDATE')).rows[0];
    if (config.revision !== d.settings_revision) fail(409,'Настройки ИИ изменились. Обновите страницу.');
    const model = d.model ?? config.model;
    if (!config.enabled) fail(400,'ИИ выключен в настройках.');
    if (!await secret(options,model)?.read()) fail(400,'Для выбранного провайдера не задан ключ API.');
    await expireResearch(c);
    return {config,model};
  }
  route('post',base+'/vehicles/:id','catalog.manage',async(c,req,res,actor)=>{
    if(!authorize(actor.permissions)) fail(403);
    const id=z.uuid().parse(req.params.id);
    const {config,model}=await order(c,z.strictObject(selection).parse(req.body));
    const car=(await c.query('SELECT * FROM vehicles.directory WHERE id=$1',[id])).rows[0];
    if(!car) fail(404,'Автомобиль не найден.');
    if((await c.query(today)).rows[0].used>=Number(config.daily_limit)) fail(429,'Дневной лимит исчерпан.');
    const run=(await c.query(`INSERT INTO enrichment.runs(car_id,brand,number,block,language,model,started_by,prompt_version)
      VALUES($1,$2,$3,'vehicle_copy','ru',$4,$5,6) ON CONFLICT DO NOTHING RETURNING id`,
      [id,car.make,car.model,model,actor.id])).rows[0];
    if(!run) fail(409,'Описание уже готовится.');
    await audit(c,actor,'enrichment.run.started','enrichment.runs',run.id,'success',{vehicle_id:id,block:'vehicle_copy',model});
    res.locals.afterCommit=()=>dispatch();
    return {id:run.id};
  });
  const path = base + '/parts/:id';
  route('get', path, 'catalog.read', async (c,req,_res,actor) => {
    const id = z.uuid().parse(req.params.id);
    const { page, scope } = z.strictObject({ page: z.coerce.number().int().min(1).max(1000000).default(1),
      scope:z.literal('media').optional() }).parse(req.query);
    const parked=parkedResearch('r'), resumable=resumableResearch('r','$2');
    if(scope==='media') {
      // A media work row needs only live job identifiers and the existing
      // failure report. Do not load results, translations or other history.
      const runs=(await c.query(`SELECT r.id,r.block,r.status,r.model,r.diagram_id,r.input_revision,
        ${parked} AS parked,${resumable} AS resume_allowed FROM enrichment.runs r
        WHERE r.part_id=$1 AND r.block IN ('media','locate') AND r.status='running'
          AND NOT enrichment.run_expired(r.id,r.dispatched_at)`,[id,actor.id])).rows;
      const failures=((await latestFailures(c,[id])).get(id)??[]).filter(f=>['media','locate'].includes(f.block));
      return {runs,failures};
    }
    const history = `SELECT r.*,u.display_name AS author,
      (r.brand_id<>p.brand_id OR catalog.strict_key(r.brand)<>catalog.strict_key(b.name)
       OR catalog.strict_key(r.number)<>n.strict_key OR (r.block='locate' AND NOT EXISTS (
        SELECT FROM media.checked_items i WHERE i.id=r.diagram_id AND i.revision=r.input_revision AND NOT i.stale))) AS stale,
      (r.status='running' AND enrichment.run_expired(r.id,r.dispatched_at)) AS expired,${parked} AS parked,${resumable} AS resume_allowed
      FROM enrichment.runs r JOIN staff.users u ON u.id=r.started_by JOIN catalog.parts p ON p.id=r.part_id
      JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE r.part_id=$1`;
    const order = ' ORDER BY r.started_at DESC,r.id DESC';
    const rows = (await c.query(history + order + ' LIMIT 11 OFFSET $3', [id,actor.id,(page-1)*10])).rows;
    const runs = rows.slice(0,10);
    const parkedRuns=(await c.query(`SELECT r.id,r.block,r.model,r.status,r.diagram_id,r.input_revision,r.target_revision,r.phrase_token,
      true AS parked,${resumable} AS resume_allowed FROM enrichment.runs r
      WHERE r.part_id=$1 AND ${parked} ORDER BY r.started_at,r.id`,[id,actor.id])).rows;
    // Keep the editor's text shortcut on the newest matching attempt even on long histories.
    // Only fetch its position and timestamps. The full result is loaded when its page opens.
    const summary = page !== 1 ? {} : rows.length <= 10 ? { total: runs.length } : (await c.query(`
      WITH ranked AS (
        SELECT r.id,r.language,r.finished_at,r.status,r.dismissed_at,
          row_number() OVER (ORDER BY r.started_at DESC,r.id DESC) AS pos,
          (r.block='text' AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name)
            AND catalog.strict_key(r.number)=n.strict_key) AS matching_text
        FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id
        JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
        WHERE r.part_id=$1
      )
      SELECT count(*)::int AS total, (
        SELECT json_build_object('id',id,'language',language,'finished_at',finished_at,'status',status,
          'dismissed_at',dismissed_at,'page',1+(pos-1)/10)
        FROM ranked WHERE matching_text ORDER BY pos LIMIT 1
      ) AS latest_text FROM ranked`, [id])).rows[0];
    // Keep the most recent matching specification search accessible even after many unrelated jobs.
    const latest = (await c.query(history + ` AND r.block='specifications' AND r.brand_id=p.brand_id
      AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key` +
      order + ' LIMIT 1', [id,actor.id])).rows[0];
    let currentSpec=latest??null;
    if(latest && Array.isArray(latest.result?.attributes)) {
      const deleted=await deletedParameterNamesForPart(c,id);
      const rules=await proposalRulesForPart(c,id);
      const attributes=applyProposalRules(withoutDeletedAttributes(latest.result.attributes,deleted),rules,
        rules.ignored.length || rules.mappings.length?await vocabulary(c,id):[]);
      if(latest.result.attributes.length && !attributes.length) currentSpec=null;
      else currentSpec={...latest,result:{...latest.result,attributes,
        ...(Array.isArray(latest.result.drafted)?{drafted:latest.result.drafted.filter((name:unknown)=>
          typeof name!=='string' || !deleted.has(termKey(name)))}:{})}};
    }
    const draft = (await c.query(history + ' AND r.id=(SELECT run_id FROM taxonomy.pending WHERE part_id=$1)',[id,actor.id])).rows[0];
    return { ...summary, runs, parked_runs:parkedRuns, failures:(await latestFailures(c,[id])).get(id)??[], classification_draft:draft, more: rows.length > 10, latest_spec_id:latest?.id,
      latest_spec:currentSpec,extra_spec:latest && !runs.some(r=>r.id===latest.id) ? latest : undefined };
  });
  for (const bulk of [false, true]) route('post', bulk ? base + '/batch' : path, 'catalog.manage', async (c,req,res,actor) => {
    if (!authorize(actor.permissions)) fail(403);
    const single = bulk ? null : launch.parse(req.body);
    const d = single ? { ...single, parts: [{ ...single, id: z.uuid().parse(req.params.id) }] } : batch.parse(req.body);
    // Respect a deferral saved after the bulk selection was opened. Use
    // the ordinary catalog lock order before reserving a request.
    const selected=d.parts.map(part=>part.id);
    await c.query(`SELECT id FROM catalog.brands WHERE id IN (
      SELECT brand_id FROM catalog.parts WHERE id=ANY($1::uuid[])) ORDER BY id FOR SHARE`,[selected]);
    await c.query('SELECT id FROM catalog.parts WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE',[selected]);
    const {config,model}=await order(c,d);
    const batchId = bulk ? randomUUID() : null;
    const ids: string[] = [];
    let newOrders=0;
    const blocks=single ? [single.block] : ('blocks' in d && d.blocks ? d.blocks : [d.block!]);
    // Choose before dispatch so a paid result can be stored on either schema.
    const fitmentVersion=blocks.includes('fitment') && (await c.query(`SELECT FROM pg_attribute
      WHERE attrelid='fitment.claims'::regclass AND attname='guidance' AND NOT attisdropped`)).rowCount ? 10 : 8;
    const relationVersion=blocks.includes('relations') && (await c.query(`SELECT FROM pg_attribute
      WHERE attrelid='relations.claims'::regclass AND attname='guidance' AND NOT attisdropped`)).rowCount ?
      (await c.query("SELECT to_regclass('relations.latest_pending_runs') IS NOT NULL AS ready")).rows[0].ready?16:12 : 4;
    const skipped: { id:string; block:string; reason:string }[] = [];
    const remaining = Number(config.daily_limit) - (await c.query(today)).rows[0].used;
    for (const part of d.parts) {
      const row = (await c.query(`SELECT p.brand_id,p.revision,b.name AS brand,b.revision AS brand_revision,n.number,
        (SELECT revision FROM catalog.part_deferrals d WHERE d.part_id=p.id AND d.deferred_at IS NOT NULL) AS deferred_revision
        FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
        WHERE p.id=$1`, [part.id])).rows[0];
      for (const target of blocks) {
        if (!row || row.revision !== part.part_revision || row.brand_revision !== part.brand_revision) {
          if (!bulk) fail(row ? 409 : 404,'Данные детали изменились.');
          skipped.push({ id:part.id,block:target, reason:'Данные изменились' }); continue;
        }
        if (bulk && row.deferred_revision) {
          skipped.push({ id:part.id,block:target,reason:'Запчасть отложена менеджером' }); continue;
        }
        if(target==='locate' && !await diagram(c,part.id,single!.diagram_id!,single!.input_revision!))
          fail(409,'Нужна актуальная сохранённая схема с номером позиции. Сверьте её и повторите запрос.');
        if(target==='localization') await translationOrder(c,part.id,single!.phrase_token!,fail);
        if (target === 'translation') {
          const revisions = (await c.query(`SELECT language,revision,name,aliases,short_description,description FROM content.part_texts WHERE part_id=$1`,[part.id])).rows;
          const ru = revisions.find(t => t.language === 'ru'), uk = revisions.find(t => t.language === 'uk');
          if (!ru || ru.revision !== single?.input_revision || (uk?.revision ?? '0') !== single?.target_revision)
            fail(409,'Тексты изменились. Сверьте версии перед переводом.');
          if (!copySafe(ru)) fail(400,copyFormatError);
        }
        if (bulk && (await c.query(`SELECT FROM enrichment.runs WHERE part_id=$1 AND block=$2 AND status='completed'
            AND dismissed_at IS NULL AND brand_id=$3 AND catalog.strict_key(number)=catalog.strict_key($4)
            AND catalog.strict_key(brand)=catalog.strict_key($5)
          UNION ALL SELECT FROM content.part_texts WHERE part_id=$1 AND language='ru' AND $2='text'
          UNION ALL SELECT FROM content.active_generated_copies WHERE part_id=$1 AND $2='text'
          UNION ALL SELECT FROM taxonomy.part_type_assignments WHERE part_id=$1 AND type_id IS NOT NULL AND $2='classification'
          UNION ALL SELECT FROM specs.checked_values WHERE part_id=$1 AND state<>'unknown' AND NOT stale AND $2='specifications'
          UNION ALL SELECT FROM relations.checked_claims WHERE part_id=$1 AND decision<>'rejected' AND NOT stale AND $2='relations'
          UNION ALL SELECT FROM fitment.current_claims WHERE part_id=$1 AND decision<>'rejected' AND NOT stale AND $2='fitment'
          UNION ALL SELECT FROM media.checked_items WHERE part_id=$1 AND decision<>'rejected' AND NOT stale AND $2='media'
          LIMIT 1`, [part.id,target,row.brand_id,row.number,row.brand])).rowCount) {
          skipped.push({ id:part.id,block:target,reason:'Уже заполнено или есть результат' }); continue;
        }
        const deferredRevision=single?row.deferred_revision:null;
        const language=target==='translation'||target==='localization'?'uk':'ru';
        const version=target==='fitment'?fitmentVersion:target==='classification'?15:target==='relations'?relationVersion:
          target==='locate'||target==='specifications'?4:target==='media'?13:target==='text'||target==='translation'?14:2;
        const run = (await c.query(`INSERT INTO enrichment.runs
          (part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,batch_id,input_revision,target_revision,diagram_id,phrase_token,deferred_revision)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING RETURNING id`,
          [part.id,row.brand_id,row.brand,row.number,target,language,model,actor.id,version,batchId,single?.input_revision,single?.target_revision,single?.diagram_id,single?.phrase_token,deferredRevision])).rows[0];
        if (!run) {
          if(single && deferredRevision) {
            const revived=(await c.query(`UPDATE enrichment.runs SET deferred_revision=$3
              WHERE part_id=$1 AND block=$2 AND status='running' AND dispatched_at IS NULL
                AND deferred_revision IS DISTINCT FROM $3::bigint AND origin='api' AND started_by=$4
                AND brand_id=$5 AND catalog.strict_key(brand)=catalog.strict_key($6)
                AND catalog.strict_key(number)=catalog.strict_key($7) AND model=$8 AND prompt_version=$9
                AND input_revision IS NOT DISTINCT FROM $10::bigint AND target_revision IS NOT DISTINCT FROM $11::bigint
                AND diagram_id IS NOT DISTINCT FROM $12::uuid AND phrase_token IS NOT DISTINCT FROM $13::text
              RETURNING id`,[part.id,target,deferredRevision,actor.id,row.brand_id,row.brand,row.number,model,version,
                single.input_revision,single.target_revision,single.diagram_id,single.phrase_token])).rows[0];
            if(revived) {
              ids.push(revived.id);
              await audit(c,actor,'enrichment.run.reauthorized','enrichment.runs',revived.id,'success',
                {part_id:part.id,block:target,deferral_revision:deferredRevision});
              continue;
            }
            fail(409,'Блок уже в очереди с другими условиями. Верните карточку в работу или сверитесь с прежним заданием.');
          }
          if (!bulk) fail(409,'Блок уже в работе.');
          skipped.push({ id:part.id,block:target,reason:'Уже в очереди' }); continue;
        }
        newOrders++;
        ids.push(run.id);
        await audit(c,actor,'enrichment.run.started','enrichment.runs',run.id,'success',{ part_id: part.id, block: target, model });
      }
    }
    if (newOrders > 0 && newOrders > remaining) fail(429,'Недостаточно лимита. Нужно запусков: ' + newOrders + ', осталось: ' + Math.max(remaining,0) + '. Ничего не запущено.');
    if (ids.length) res.locals.afterCommit = () => dispatch(bulk);
    return { id: ids[0], count: ids.length, batch_id: batchId, skipped };
  });
  route('post', path + '/:run/seen', 'catalog.manage', async (c,req,_res,actor) => {
    if (!authorize(actor.permissions)) fail(403);
    const id = z.uuid().parse(req.params.id), run = z.uuid().parse(req.params.run);
    const result = await c.query(`UPDATE enrichment.runs r SET seen_by=$3,seen_at=clock_timestamp()
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE r.id=$1 AND r.part_id=$2 AND p.id=r.part_id AND r.status='completed' AND r.block='specifications'
        AND r.dismissed_at IS NULL AND r.seen_at IS NULL AND r.brand_id=p.brand_id
        AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key`, [run,id,actor.id]);
    if (!result.rowCount) fail(409,'Результат уже просмотрен или недоступен.');
    await audit(c,actor,'enrichment.run.seen','enrichment.runs',run,'success',{part_id:id});
    return { ok:true };
  });
  route('post', path + '/:run/restore', 'catalog.manage', async (c,req,_res,actor) => {
    if (!authorize(actor.permissions)) fail(403);
    const id = z.uuid().parse(req.params.id), run = z.uuid().parse(req.params.run);
    // Restore the historical suggestion only. Never replay draft creation or overwrite edits.
    const result = await c.query(`UPDATE enrichment.runs r SET dismissed_by=NULL,dismissed_at=NULL
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE r.id=$1 AND r.part_id=$2 AND p.id=r.part_id AND r.status='completed' AND r.dismissed_at IS NOT NULL
        AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name)
        AND catalog.strict_key(r.number)=n.strict_key AND (r.block<>'locate' OR EXISTS (
          SELECT FROM media.checked_items i WHERE i.id=r.diagram_id AND i.revision=r.input_revision
            AND i.decision<>'rejected' AND NOT i.stale))`, [run,id]);
    if (!result.rowCount) fail(409,'Предложение уже возвращено или данные изменились. Обновите карточку.');
    await audit(c,actor,'enrichment.run.restored','enrichment.runs',run,'success',{part_id:id});
    return { ok:true };
  });
  route('post', path + '/:run/dismiss', 'catalog.manage', async (c,req,_res,actor) => {
    if (!authorize(actor.permissions)) fail(403);
    const id = z.uuid().parse(req.params.id), run = z.uuid().parse(req.params.run);
    const result = await c.query(`UPDATE enrichment.runs SET dismissed_by=$3,dismissed_at=clock_timestamp()
      WHERE id=$1 AND part_id=$2 AND status='completed' AND dismissed_by IS NULL AND seen_at IS NULL`, [run,id,actor.id]);
    if (!result.rowCount) fail(409, 'Результат недоступен или уже отклонён.');
    await audit(c,actor,'enrichment.run.dismissed','enrichment.runs',run,'success',{ part_id: id });
    return { ok: true };
  });
}
