import { z } from 'zod';
import type pg from 'pg';
import type { Route, Fail, Audit } from '../../catalog/routes.js';
import { secret, type ResearchOptions } from '../../enrichment/queue.js';
import { providerOf } from '../../enrichment/models.js';
import { SearchError } from '../../enrichment/search.js';
import { revision, scope, sourceInput, snapshotPrompt } from './contract.js';
import { activate, closeInterrupted, continueSnapshot, editable, mergedNodes, sections, snapshot, sources } from './store.js';
import { researchSection } from './provider.js';
import { registerRubric } from './rubric.js';
import { registerRubricUpdates } from './rubric-update-routes.js';
import { dailyResearchUsage as daily } from '../../enrichment/quota.js';
import { deletionPlan,deleteSnapshot } from './deletion.js';

const root='/api/taxonomy/snapshots';
const uuid=z.uuid();
const select=z.strictObject({revision,scope,model:z.string().refine(value=>!!providerOf(value)),settings_revision:revision});

async function finishSection(pool:pg.Pool,options:ResearchOptions,job:string,id:string,model:string,url:string,branch:string[],knownPaths:string[][]) {
  let result,error;
  try { result=await researchSection(options,model,url,branch,knownPaths); }
  catch(e) {
    error=e instanceof SearchError?e.message:'Внутренняя ошибка обработки снимка. Код попытки: '+job+'.';
    if(!(e instanceof SearchError)) console.error('Could not process snapshot research',job);
  }
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT FROM taxonomy.snapshots WHERE id=$1 FOR UPDATE',[id]);
    const changed=await c.query(`UPDATE taxonomy.snapshot_sections SET state=$2,finished_at=clock_timestamp(),nodes=$3,
      complete=$4,coverage=$5,error=$6 WHERE id=$1 AND state='running'`,
      [job,result?'completed':'failed',JSON.stringify(result?.nodes??[]),result?.complete??null,result?.coverage??null,error??null]);
    if(changed.rowCount) await c.query('UPDATE taxonomy.snapshots SET revision=revision+1 WHERE id=$1',[id]);
    await c.query('COMMIT');
  } catch(e) {await c.query('ROLLBACK');throw e;}
  finally {c.release();}
}

export function registerSnapshots(route:Route,fail:Fail,audit:Audit,pool:pg.Pool,options:ResearchOptions) {
  function write(method:'post'|'put'|'delete',path:string,action:Parameters<Route>[3]) {
    route(method,root+path,'catalog.manage',async(c,req,res,actor)=>{
      if(!actor.permissions.includes('catalog.read')) fail(403);
      try { return await action(c,req,res,actor); }
      catch(error) {
        if((error as pg.DatabaseError).code==='23505') fail(409,'Источник или исследование этой ветви уже существует.');
        throw error;
      }
    });
  }
  registerRubric(route,fail,audit,root);
  registerRubricUpdates(route,fail,audit,pool,options,root);
  route('get',root,'catalog.read',async c=>({sources:await sources(c)}));
  for(const [target,path] of [['source','/sources/:id'],['snapshot','/:id']] as const) {
    write('post',path+'/delete-preview',async(c,req)=>{
      z.strictObject({}).parse(req.body);
      return deletionPlan(c,target,uuid.parse(req.params.id),fail);
    });
    write('delete',path,async(c,req,_res,actor)=>{
      const id=uuid.parse(req.params.id),{token,confirm_history}=z.strictObject({
        token:z.string().regex(/^[0-9a-f]{64}$/),confirm_history:z.boolean().optional(),
      }).parse(req.body);
      const plan=await deletionPlan(c,target,id,fail);
      if(token!==plan.token) fail(409,'Снимок или зависимости изменились. Проверьте условия удаления заново.');
      if(!plan.allowed) fail(409,plan.blockers.join(' '));
      if(plan.requires_history_confirmation&&!confirm_history)
        fail(409,'Подтвердите отдельно удаление снимка, использованного в исследованиях или согласовании рубрик.');
      await deleteSnapshot(c,plan);
      await audit(c,actor,'taxonomy.snapshot.'+(target==='source'?'source.':'')+'deleted',
        target==='source'?'taxonomy.snapshot_sources':'taxonomy.snapshots',id,'success',
        {source:plan.source.name,url:plan.source.url,versions:String(plan.versions.length),
          sections:String(plan.observations.sections),paths:String(plan.paths),
          history:JSON.stringify(plan.history),history_confirmed:String(plan.requires_history_confirmation&&confirm_history===true),
          active:String(plan.versions.some(version=>version.active))});
      return {ok:true};
    });
  }
  write('post','/sources',async(c,req,_res,actor)=>{
    const data=sourceInput.parse(req.body);
    const {rows:[row]}=await c.query(`INSERT INTO taxonomy.snapshot_sources(name,url,enabled,created_by)
      VALUES($1,$2,$3,$4) RETURNING id`,[data.name,data.url,data.enabled,actor.id]);
    await audit(c,actor,'taxonomy.snapshot.source.created','taxonomy.snapshot_sources',row.id,'success',{url:data.url});
    return row;
  });
  write('put','/sources/:id',async(c,req,_res,actor)=>{
    const id=uuid.parse(req.params.id),d=z.strictObject({revision,enabled:z.boolean()}).parse(req.body);
    const changed=await c.query('UPDATE taxonomy.snapshot_sources SET enabled=$2,revision=revision+1 WHERE id=$1 AND revision=$3',[id,d.enabled,d.revision]);
    if(!changed.rowCount) fail(409,'Источник изменился. Обновите данные.');
    await audit(c,actor,'taxonomy.snapshot.source.updated','taxonomy.snapshot_sources',id,'success',{enabled:String(d.enabled)});
    return {ok:true};
  });
  write('post','/sources/:id/versions',async(c,req,_res,actor)=>{
    const id=uuid.parse(req.params.id);
    if(!(await c.query('SELECT FROM taxonomy.snapshot_sources WHERE id=$1 FOR KEY SHARE',[id])).rowCount) fail(404,'Источник не найден.');
    const {rows:[row]}=await c.query('INSERT INTO taxonomy.snapshots(source_id,created_by) VALUES($1,$2) RETURNING id',[id,actor.id]);
    await audit(c,actor,'taxonomy.snapshot.created','taxonomy.snapshots',row.id);
    return row;
  });
  route('get',root+'/:id','catalog.read',async(c,req)=>{
    const id=uuid.parse(req.params.id),row=await snapshot(c,id,fail),items=await sections(c,id);
    return {snapshot:row,sections:items.map(({nodes,...item})=>({...item,count:nodes.length})),nodes:mergedNodes(items)};
  });
  write('post','/:id/continue',async(c,req,_res,actor)=>{
    const id=uuid.parse(req.params.id);
    z.strictObject({}).parse(req.body);
    const result=await continueSnapshot(c,id,actor.id,fail);
    if(!result.reused) await audit(c,actor,'taxonomy.snapshot.continued','taxonomy.snapshots',result.id,'success',{base:id});
    return result;
  });
  write('post','/:id/activate',async(c,req,_res,actor)=>{
    const id=uuid.parse(req.params.id),d=z.strictObject({revision}).parse(req.body);
    await activate(c,id,d.revision,actor.id,fail);
    await audit(c,actor,'taxonomy.snapshot.activated','taxonomy.snapshots',id);
    return {ok:true};
  });
  write('post','/:id/prompt',async(c,req)=>{
    const id=uuid.parse(req.params.id),d=z.strictObject({scope}).parse(req.body),row=await snapshot(c,id,fail);
    if(row.activated_at) fail(409,'Создайте новую версию снимка.');
    return {prompt: [
      'Создай снимок рубрикатора в локальном MCP partsMarket. '+snapshotPrompt,
      'Сайт: '+row.source_url,'Область: '+JSON.stringify(d.scope),
      'Снимок: '+id,'Запусти при необходимости мост записи только снимка: npm run mcp:bridge -- --snapshot '+id,
      'Прочитай get_taxonomy_snapshot с нужным scope и посмотри уже известные пути. Продолжай по недостающим рубрикам и подветвям; частичное повторное исследование дополняет прежний результат. complete=true ставь только при полном повторном охвате области, включая ранее найденные пути. Перед записью перечитай get_taxonomy_snapshot с status_only=true и проверь writable и revision. Если revision изменилась, перечитай пути. Затем сохраняй исследованные ветви через save_taxonomy_snapshot_section с актуальной revision и scope. Размер блока — до 250 путей. Не утверждай снимок. Закрой только запущенный тобой мост записи.',
    ].join('\n\n')};
  });
  write('post','/:id/research',async(c,req,res,actor)=>{
    const id=uuid.parse(req.params.id),d=select.parse(req.body);
    const config=(await c.query('SELECT enabled,daily_limit,revision FROM enrichment.settings FOR UPDATE')).rows[0];
    if(config.revision!==d.settings_revision||!config.enabled) fail(409,'Проверьте актуальные настройки ИИ.');
    if(!await secret(options,d.model)?.read()) fail(400,'Нет ключа выбранного провайдера.');
    if(Number((await c.query(daily)).rows[0].used)>=Number(config.daily_limit)) fail(429,'Дневной лимит исчерпан.');
    const row=await editable(c,id,d.revision,fail);
    await closeInterrupted(c,id);
    const knownPaths:string[][]=[];
    let budget=9000;
    for(const node of mergedNodes(await sections(c,id))) {
      if(!d.scope.every((name,index)=>name===node.path[index])) continue;
      const size=JSON.stringify(node.path).length+1;
      if(size>budget) continue;
      knownPaths.push(node.path);
      budget-=size;
      if(knownPaths.length===100) break;
    }
    const {rows:[job]}=await c.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,model,state,actor_id)
      VALUES($1,$2,'api',$3,'running',$4) RETURNING id`,[id,d.scope,d.model,actor.id]);
    await c.query('UPDATE taxonomy.snapshots SET revision=revision+1 WHERE id=$1',[id]);
    await audit(c,actor,'taxonomy.snapshot.research.started','taxonomy.snapshots',id,'success',{job:job.id,model:d.model,scope:JSON.stringify(d.scope)});
    res.locals.afterCommit=()=>finishSection(pool,options,job.id,id,d.model,row.source_url,d.scope,knownPaths);
    return {id:job.id};
  });
}
