import express from 'express';
import { existsSync } from 'node:fs';
import { lstat, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { z } from 'zod';
import { createRuntimePool } from '../db/runtime.js';
import { inputs, partSocket, typeSocket, snapshotSocket, rubricUpdateSocket, Refusal, socketPath } from './contract.js';
import { card, dictionaries, list, reworkList, termGroups, assessment, fitmentNotes } from './read.js';
import { author, save } from './save.js';
import { findNamedPartScope, permitsNamedPart, type NamedPartScope } from './part-scope.js';
import { snapshot,sections,mergedNodes,saveMcpSection } from '../taxonomy/snapshots/store.js';
import { referencePaths } from '../taxonomy/snapshots/references.js';
import { loadRubricHints,rankRubricHints } from '../taxonomy/snapshots/rubric-hints.js';
import { readRubricUpdate,saveRubricMcp,updateMetadata,updateChanges } from '../taxonomy/snapshots/rubric-update-store.js';
import { readTypeTemplate, saveTypeTemplateDraft } from '../content/type-templates.js';
import { compactPathTree } from '../taxonomy/snapshots/compact-paths.js';
import { compactProjectTree, compactUpdateReferences } from '../taxonomy/snapshots/compact-rubric-context.js';

function templateFail(_status:number,message?:string):never {
  throw new Refusal(message || 'Проверьте выбранный тип и ревизию шаблона.');
}

function mcpTypeTemplate(result:Awaited<ReturnType<typeof readTypeTemplate>>,allowedTypes:Map<string,string>) {
  const {type,revision,draft,approved,approved_revision,status}=result;
  return {type,revision,draft,approved,approved_revision,status,writable:allowedTypes.get(type.id)===type.revision};
}

function compactPage<T>(all:T[],offset:number,encode:(rows:T[])=>unknown[]) {
  const rows:T[]=[];
  let items:unknown[]=[];
  for(const row of all.slice(offset,offset+250)) {
    const candidate=encode([...rows,row]);
    if(rows.length&&JSON.stringify(candidate).length>24000) break;
    items=candidate;
    rows.push(row);
  }
  const next=offset+rows.length<all.length?offset+rows.length:null;
  return {items,next,count:rows.length};
}

async function invoke(db:pg.PoolClient, allowed:Map<string,NamedPartScope|null>, allowedTypes:Map<string,string>, allowedSnapshots:Set<string>, allowedRubricUpdates:Set<string>, tool:string, args:unknown) {
  switch(tool) {
    case 'get_rubric_update': {
      const {update_id,kind='project',offset=0,detail=false,status_only=false}=inputs.get_rubric_update.parse(args);
      const row=await readRubricUpdate(db,update_id.toLowerCase(),templateFail);
      const writable=allowedRubricUpdates.has(row.id)&&row.state==='draft';
      if(status_only) return {update:updateMetadata(row),writable};
      const format=detail||kind==='changes'?'rows':kind==='project'?'project_tree':kind==='catalog'?'path_tree':'reference_groups';
      const page=(()=>{
        if(!detail) {
          if(kind==='project') return compactPage(row.context.project,offset,compactProjectTree);
          if(kind==='catalog') return compactPage(row.context.catalog,offset,compactPathTree);
          if(kind==='references') return compactPage(row.context.references,offset,compactUpdateReferences);
        }
        const all=kind==='changes'?updateChanges(row):row.context[kind];
        const items=[];
        let budget=24000;
        for(const item of all.slice(offset,offset+50)) {
          const size=JSON.stringify(item).length;
          if(items.length&&size>budget) break;
          items.push(item);budget-=size;
        }
        return {items,count:items.length,next:offset+items.length<all.length?offset+items.length:null};
      })();
      return {update:updateMetadata(row),
        basis:row.context.basis,kind,format,...page,partial:page.next!==null,
        note:row.note??null,accepted_ids:row.accepted_ids??[],change_count:row.changes?.length??0,
        writable};
    }
    case 'save_rubric_update': {
      const {update_id,revision,...data}=inputs.save_rubric_update.parse(args);
      const id=update_id.toLowerCase();
      if(!allowedRubricUpdates.has(id)) throw new Refusal('Запись этого обновления рубрикатора не разрешена.');
      return saveRubricMcp(db,id,revision,data,await author(db),templateFail);
    }
    case 'get_taxonomy_references': {
      const {query,limit,detail}=inputs.get_taxonomy_references.parse(args);
      const references=await referencePaths(db,query,limit);
      return {items:detail?references:references.map(({coverage,...row})=>row),
        recommended_paths:rankRubricHints(await loadRubricHints(db),query,limit)};
    }
    case 'get_taxonomy_snapshot': {
      const {snapshot_id,offset=0,scope=[],include_sections=offset===0,status_only=false}=inputs.get_taxonomy_snapshot.parse(args);
      const row=await snapshot(db,snapshot_id,templateFail);
      const writable=allowedSnapshots.has(row.id)&&!row.activated_at;
      if(status_only) return {snapshot:row,writable};
      const items=await sections(db,snapshot_id);
      const nodes=mergedNodes(items).filter(node=>scope.every((name,index)=>name===node.path[index]));
      return {snapshot:row,...(include_sections?{sections:items.map(({nodes,...item})=>({...item,count:nodes.length}))}:{}),
        nodes:nodes.slice(offset,offset+100),next:offset+100<nodes.length?offset+100:null,partial:offset+100<nodes.length,writable};
    }
    case 'save_taxonomy_snapshot_section': {
      const {snapshot_id,revision,...data}=inputs.save_taxonomy_snapshot_section.parse(args);
      if(!allowedSnapshots.has(snapshot_id)) throw new Refusal('Запись этого снимка не разрешена.');
      return saveMcpSection(db,snapshot_id,revision,data,await author(db),templateFail);
    }
    case 'get_fitment_notes': return fitmentNotes(db,inputs.get_fitment_notes.parse(args));
    case 'get_specification_terms': return termGroups(db,inputs.get_specification_terms.parse(args));
    case 'get_specification_assessment': return assessment(db,inputs.get_specification_assessment.parse(args));
    case 'get_specification_rework': return reworkList(db,inputs.get_specification_rework.parse(args));
    case 'search_parts': return list(db,inputs.search_parts.parse(args),false);
    case 'get_pending_parts': return list(db,inputs.get_pending_parts.parse(args),true);
    case 'get_catalog_dictionaries': return dictionaries(db,inputs.get_catalog_dictionaries.parse(args));
    case 'get_type_template': {
      const typeId=inputs.get_type_template.parse(args).type_id.toLowerCase();
      return mcpTypeTemplate(await readTypeTemplate(db,typeId,templateFail),allowedTypes);
    }
    case 'save_type_template_draft': {
      const {type_id,...draft}=inputs.save_type_template_draft.parse(args);
      const typeId=type_id.toLowerCase();
      if(allowedTypes.get(typeId)!==draft.type_revision)
        throw new Refusal('Запись шаблона этого типа или его ревизии не разрешена.');
      return mcpTypeTemplate(await saveTypeTemplateDraft(db,typeId,draft,await author(db),templateFail,'codex_mcp'),allowedTypes);
    }
    case 'get_part': {
      const partId=inputs.get_part.parse(args).part_id.toLowerCase();
      const scope=allowed.get(partId);
      const result=await card(db,partId,scope===null);
      if(scope) result.writable=await permitsNamedPart(db,scope,partId);
      return result;
    }
    case 'save_research_draft': {
      const input=inputs.save_research_draft.parse(args);
      const partId=input.part_id.toLowerCase();
      if(!allowed.has(partId)) throw new Refusal('Запись этой детали не разрешена.');
      return save(db,{...input,part_id:partId},allowed.get(partId)??undefined);
    }
    default: throw new Refusal('Неизвестная операция.');
  }
}

async function recoverInactiveSocket(path:string) {
  if(!existsSync(path)) return;
  const before=await lstat(path);
  if(!before.isSocket()||before.uid!==process.getuid?.()) throw new Refusal('Недопустимый файл сокета MCP.');
  const state=await new Promise<string>(resolve=>{
    const connection=createConnection(path);
    connection.setTimeout(1000);
    connection.once('connect',()=>{connection.end();resolve('active');});
    connection.once('error',(error:NodeJS.ErrnoException)=>resolve(error.code??'error'));
    connection.once('timeout',()=>{connection.destroy();resolve('timeout');});
  });
  if(state!=='ECONNREFUSED') throw new Refusal('Сокет MCP занят или его состояние неизвестно.');
  const after=await lstat(path);
  if(!after.isSocket()||before.ino!==after.ino||before.dev!==after.dev) throw new Refusal('Сокет MCP изменился. Повторите запуск.');
  await rename(path,path+'.inactive-'+randomUUID());
}

export async function startBridge(pool:pg.Pool,path:string,ids:string[]) {

  const role=(await pool.query(`SELECT FROM pg_roles WHERE rolname=current_user AND current_user='partsmarket_app'
    AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)`)).rowCount;
  if(!role) throw new Error('Unsafe runtime role');
  const allowed=new Map<string,NamedPartScope|null>();
  const allowedTypes=new Map<string,string>();
  const allowedSnapshots=new Set<string>();
  const allowedRubricUpdates=new Set<string>();
  if(ids[0]==='--part') {
    const [,brand,number]=z.tuple([z.literal('--part'),z.string().trim().min(1).max(200),
      z.string().trim().min(1).max(200)]).parse(ids);
    const scope=await findNamedPartScope(pool,brand,number);
    if(!scope) throw new Refusal('Не найдено точное совпадение бренда и номера.');
    const partId=scope.part_id;
    allowed.set(partId,scope);
    // Leave an existing reader running when a chat opens one card for editing.
    if(existsSync(path)) path=partSocket(path,partId);
  } else if(ids[0]==='--type') {
    const [,name]=z.tuple([z.literal('--type'),z.string().trim().min(1).max(200)]).parse(ids);
    const match=await pool.query(`SELECT id,revision FROM taxonomy.part_types
      WHERE catalog.strict_key(name)=catalog.strict_key($1) LIMIT 2`,[name]);
    if(match.rowCount!==1) throw new Refusal('Не найдено точное название типа детали.');
    const type=match.rows[0];
    allowedTypes.set(type.id,type.revision);
    path=typeSocket(path,type.id);
  } else if(ids[0]==='--snapshot') {
    const [,id]=z.tuple([z.literal('--snapshot'),z.uuid()]).parse(ids);
    const row=(await pool.query('SELECT id FROM taxonomy.snapshots WHERE id=$1 AND activated_at IS NULL',[id])).rows[0];
    if(!row) throw new Refusal('Не найден редактируемый снимок.');
    allowedSnapshots.add(row.id);
    path=snapshotSocket(path,row.id);
  } else if(ids[0]==='--rubric-update') {
    const [,id]=z.tuple([z.literal('--rubric-update'),z.uuid()]).parse(ids);
    const row=(await pool.query("SELECT id FROM taxonomy.rubric_updates WHERE id=$1 AND state='draft'",[id])).rows[0];
    if(!row) throw new Refusal('Не найдено редактируемое обновление рубрикатора.');
    allowedRubricUpdates.add(row.id);
    path=rubricUpdateSocket(path,row.id);
  } else {
    for(const id of z.array(z.uuid()).max(5).parse(ids)) allowed.set(id.toLowerCase(),null);
  }
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const dir=await lstat(dirname(path));
  if(!dir.isDirectory() || dir.uid!==process.getuid?.() || (dir.mode & 0o077)!==0)
    throw new Error('Private socket directory required');
  await recoverInactiveSocket(path);
  const app=express();
  app.post('/:tool',express.json({limit:'256kb'}),async (req,res)=>{
    const db=await pool.connect();
    try {
      await db.query(req.params.tool==='get_fitment_notes'?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
      await db.query("SET LOCAL statement_timeout='8s'; SET LOCAL jit=off");
      const result=await invoke(db,allowed,allowedTypes,allowedSnapshots,allowedRubricUpdates,req.params.tool!,req.body);
      await db.query('COMMIT');
      res.json(result);
    } catch(error) {
      await db.query('ROLLBACK');
      if(error instanceof Refusal) res.status(409).json({error:error.message});
      else if(error instanceof z.ZodError) res.status(400).json({error:'Проверьте поля запроса.'});
      else res.status(500).json({error:'Операция не выполнена. Проверьте БД и миграции.'});
    } finally {db.release();}
  });
  const reject:express.ErrorRequestHandler=(_error,_req,res,_next)=>{
    res.status(400).json({error:'Запрос недоступен или превышен лимит.'});
  };
  app.use(reject);
  const server=app.listen(path);
  await once(server,'listening');
  return server;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const pool=createRuntimePool();
  pool.on('error',()=>console.error('Соединение с БД прервано.'));
  try {
    const server=await startBridge(pool,socketPath,process.argv.slice(2));
    console.error('partsMarket MCP · разрешено деталей для записи:',['--type','--snapshot','--rubric-update'].includes(process.argv[2]??'')?0:process.argv[2]==='--part'?1:process.argv.length-2,
      'типов для черновика шаблона:',process.argv[2]==='--type'?1:0,'снимков для записи:',process.argv[2]==='--snapshot'?1:0,
      'обновлений рубрикатора:',process.argv[2]==='--rubric-update'?1:0);
    const stop=()=>server.close(()=>void pool.end());
    process.once('SIGTERM',stop);
    process.once('SIGINT',stop);
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : 'Проверьте ID, роль приложения, доступ к БД и каталог сокета.');
    await pool.end();
    process.exitCode=1;
  }
}
