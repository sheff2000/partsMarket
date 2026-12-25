import { z } from 'zod';
import type pg from 'pg';
import type { Audit,Fail,Route } from '../../catalog/routes.js';
import { secret,type ResearchOptions } from '../../enrichment/queue.js';
import { providerOf } from '../../enrichment/models.js';
import { dailyResearchUsage } from '../../enrichment/quota.js';
import { SearchError } from '../../enrichment/search.js';
import { revision,scope } from './contract.js';
import { rubricUpdatePrompt,rubricManagerEdit,type RubricUpdateContext,type RubricUpdateResult } from './rubric-update-contract.js';
import { researchRubricUpdate } from './rubric-update-provider.js';
import { prepareRubricUpdate,readRubricUpdate,updateDetails,listRubricUpdates,validateRubricResult,editRubricUpdate,
  planRubricUpdate,approveRubricUpdate } from './rubric-update-store.js';

const uuid=z.uuid();
const selection=z.strictObject({revision,ids:z.array(z.int().min(1)).min(1).max(80).refine(ids=>new Set(ids).size===ids.length)});
const research=z.strictObject({revision,settings_revision:revision,model:z.string().refine(value=>!!providerOf(value))});

async function finish(pool:pg.Pool,options:ResearchOptions,id:string,model:string,context:RubricUpdateContext,actor:string) {
  let result:RubricUpdateResult|undefined,error:string|null=null;
  try {
    const proposed=await researchRubricUpdate(options,model,context);
    validateRubricResult(context,proposed,(_status,message)=>{throw new SearchError(message);});
    result=proposed;
  } catch(e) {error=e instanceof SearchError?e.message:'Внутренняя ошибка обработки обновления. Код попытки: '+id+'.';}
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    const changed=await c.query(`UPDATE taxonomy.rubric_updates SET state=$2,finished_at=clock_timestamp(),
      note=$3,changes=$4,error=$5,revision=revision+1 WHERE id=$1 AND state='running'`,
    [id,result?'completed':'failed',result?.note??null,JSON.stringify(result?.changes??[]),error]);
    if(changed.rowCount) await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
      VALUES($1,'taxonomy.rubric.update.researched',$2,'taxonomy.rubric_updates',$3,$4)`,
    [actor,result?'success':'failure',id,{method:'api',model,changes:result?.changes.length??0}]);
    await c.query('COMMIT');
  } catch(e) {await c.query('ROLLBACK');throw e;}
  finally {c.release();}
}

export function registerRubricUpdates(route:Route,fail:Fail,audit:Audit,pool:pg.Pool,options:ResearchOptions,root:string) {
  const base=root+'/rubric/updates';
  function write(path:string,action:Parameters<Route>[3]) {
    route('post',base+path,'catalog.manage',async(c,req,res,actor)=>{
      if(!actor.permissions.includes('catalog.read')) fail(403);
      return action(c,req,res,actor);
    });
  }
  route('get',base,'catalog.read',async c=>listRubricUpdates(c));
  route('get',base+'/:id','catalog.read',async(c,req)=>{
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    return updateDetails(c,await readRubricUpdate(c,uuid.parse(req.params.id),fail));
  });
  route('put',base+'/:id/changes/:change_id','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id),changeId=z.coerce.number().int().min(1).max(80).parse(req.params.change_id);
    const d=rubricManagerEdit.parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    return editRubricUpdate(c,await readRubricUpdate(c,id,fail,true),changeId,d,actor.id,fail);
  });
  write('',async(c,req,_res,actor)=>{
    const input=z.strictObject({scope}).parse(req.body);
    const result=await prepareRubricUpdate(c,input.scope,actor.id,fail);
    await audit(c,actor,'taxonomy.rubric.update.prepared','taxonomy.rubric_updates',result.id);
    return result;
  });
  write('/:id/prompt',async(c,req)=>{
    const id=uuid.parse(req.params.id),input=z.strictObject({revision}).parse(req.body);
    const row=await readRubricUpdate(c,id,fail);
    if(row.state!=='draft'||row.revision!==input.revision) fail(409,'Обновление уже исследовано или изменено.');
    return {prompt:[rubricUpdatePrompt,'Обновление проекта: '+id,'Область: '+JSON.stringify(row.scope),
      'При необходимости запусти отдельный мост записи только для этого обновления: npm run mcp:bridge -- --rubric-update '+id,
      'Прочитай get_rubric_update с update_id. Прочитай kind=project, catalog и references, продолжая каждую страницу с offset=next до конца. Используй basis для границ полноты. Перед записью перечитай get_rubric_update с status_only=true, проверь writable=true и revision. При изменении revision перечитай контекст. Сохрани предложения через save_rubric_update (update_id, revision, note, changes). Не утверждай изменения. После проверки закрой только запущенный тобой мост записи.'].join('\n\n')};
  });
  write('/:id/research',async(c,req,res,actor)=>{
    const id=uuid.parse(req.params.id),d=research.parse(req.body);
    const config=(await c.query('SELECT enabled,daily_limit,revision FROM enrichment.settings FOR UPDATE')).rows[0];
    if(config.revision!==d.settings_revision||!config.enabled) fail(409,'Проверьте актуальные настройки ИИ.');
    if(!await secret(options,d.model)?.read()) fail(400,'Нет ключа выбранного провайдера.');
    if(Number((await c.query(dailyResearchUsage)).rows[0].used)>=Number(config.daily_limit)) fail(429,'Дневной лимит исчерпан.');
    const row=await readRubricUpdate(c,id,fail,true);
    if(row.state!=='draft'||row.revision!==d.revision) fail(409,'Обновление уже исследовано или изменено.');
    await c.query(`UPDATE taxonomy.rubric_updates SET state='running',method='api',model=$2,started_at=clock_timestamp(),revision=revision+1 WHERE id=$1`,[id,d.model]);
    await audit(c,actor,'taxonomy.rubric.update.research.started','taxonomy.rubric_updates',id,'success',{model:d.model});
    res.locals.afterCommit=()=>finish(pool,options,id,d.model,row.context,actor.id);
    return {id};
  });
  route('post',base+'/:id/preview','catalog.read',async(c,req)=>{
    const id=uuid.parse(req.params.id),d=selection.parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    const row=await readRubricUpdate(c,id,fail);
    if(row.revision!==d.revision) fail(409,'Обновление изменилось. Перечитайте предложения.');
    return planRubricUpdate(c,row,d.ids,fail);
  });
  write('/:id/approve',async(c,req,_res,actor)=>{
    const id=uuid.parse(req.params.id),d=selection.extend({token:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock(742001,8)');
    const row=await readRubricUpdate(c,id,fail,true);
    if(row.revision!==d.revision) fail(409,'Обновление изменилось. Перечитайте предложения.');
    return approveRubricUpdate(c,row,d.ids,d.token,actor.id,fail);
  });
}
