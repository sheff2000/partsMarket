import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { it } from 'node:test';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createApp } from '../src/app.js';
import { applyMigrations } from '../src/db/migrations.js';
import { createClient } from '../src/db/client.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { hashPassword } from '../src/password.js';
import { startBridge } from '../src/mcp/bridge.js';

type Json = Record<string, any>;
const snapshots='/api/taxonomy/snapshots';
const rubric=snapshots+'/rubric';
const endpoint=rubric+'/updates';

const cooling=['Система охлаждения'];
const coolingUk=['Система охолодження'];
const additions=[...cooling,'Тестовые узлы охлаждения','Тестовые корпуса'];
const additionsUk=[...coolingUk,'Тестові вузли охолодження','Тестові корпуси'];
const notSelected=[...cooling,'Тестовые крепления'];
const renamed=[...cooling,'Патрубки охлаждения'];
const moved=['Кузов','Бамперы и их компоненты','Решётки радиатора и их компоненты'];

const suggestion=(kind:string,from_path:string[],path:string[],uk_path:string[],reason:string,references=[1])=>
  ({kind,from_path,path,uk_path,reason,references});

const proposals=[
  suggestion('add',[],additions,additionsUk,'Уточнение группы деталей по внешнему дереву.'),
  suggestion('add',[],notSelected,[...coolingUk,'Тестові кріплення'],'Отдельное предложение для выборочной проверки.'),
  suggestion('rename',[...cooling,'Патрубки и трубки охлаждения'],renamed,[...coolingUk,'Патрубки охолодження'],'Краткое название для поиска.'),
  suggestion('move',['Кузов','Решётки радиатора и их компоненты'],moved,
    ['Кузов','Бампери та їхні компоненти','Решітки радіатора та їхні компоненти'],'Проверка переноса незакреплённой ветви.'),
  suggestion('rename',cooling,['Тепловая система'],['Теплова система'],'Уточнение уже связанной категории.'),
  suggestion('rename',[...cooling,'Термостаты и их компоненты'],[...cooling,'Термостаты охлаждения'],
    [...coolingUk,'Термостати охолодження'],'Уточнение названия для проверки версии.'),
];

const samePath=(a:string[],b:string[])=>JSON.stringify(a)===JSON.stringify(b);

it('researches own rubric updates from recorded active references and approves selected proposals only into the draft', {timeout:120_000},async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,server:Server|undefined,reader:Server|undefined,writer:Server|undefined;
  let dir:string|undefined,client:Client|undefined;
  const sent:{provider:'openai'|'claude';body:Json;input:Json}[]=[];
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    await applyMigrations(db);
    await db.query('BEGIN');
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,3)');
      await provisionRuntimeRole(db,process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch(error) {await db.query('ROLLBACK');throw error;}
    pool=new pg.Pool(runtimeDatabaseConfig(database));
    const password=randomUUID();
    await bootstrapOwner(db,{login:'rubric_update_owner',displayName:'Synthetic manager',password});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='rubric_update_owner'")).rows[0].id;
    const viewer=(await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('rubric_update_viewer','Synthetic reader',$1) RETURNING id`,[await hashPassword(password)])).rows[0].id;
    const group=(await db.query("INSERT INTO staff.groups(code,name) VALUES('rubric_update_readers','Synthetic readers') RETURNING id")).rows[0].id;
    await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES($1,$2)',[viewer,group]);
    await db.query("INSERT INTO staff.group_permissions(group_id,permission_code) VALUES($1,'admin.access'),($1,'catalog.read')",[group]);
    const credentials={read:async()=> 'synthetic-mock-key'};
    server=(await createApp(pool,{research:{credentials,anthropic:credentials,request:async(url,options)=>{
      const body=JSON.parse(String(options?.body));
      const isClaude=String(url).includes('anthropic');
      const input=JSON.parse(isClaude?body.messages[0].content:body.input);
      sent.push({provider:isClaude?'claude':'openai',body,input});
      assert.ok(!body.tools?.length,'A rubric update uses only the saved evidence, without web tools');
      if(input.scope[0]==='Топливная система') return Response.json({error:{message:'Synthetic private provider details'}},{status:503});
      const output=JSON.stringify({note:'Предложения по сохранённым справочникам.',changes:isClaude?[]:proposals});
      return isClaude?Response.json({stop_reason:'end_turn',content:[{type:'text',text:output}],usage:{input_tokens:10,output_tokens:5}}):
        Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:output}]}],usage:{input_tokens:10,output_tokens:5}});
    }}})).listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const origin='http://127.0.0.1:'+address.port;
    function browser() {
      const cookies=new Map<string,string>();
      let csrf='';
      async function request(path:string,method='GET',body?:Json,expected=200,withCsrf=true) {
        const headers:Record<string,string>={cookie:[...cookies].map(([key,value])=>key+'='+value).join('; ')};
        if(method!=='GET') {
          Object.assign(headers,{'content-type':'application/json',origin});
          if(withCsrf) headers['x-csrf-token']=csrf;
        }
        const response=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
        for(const cookie of response.headers.getSetCookie()) {
          const pair=cookie.split(';')[0]!,index=pair.indexOf('=');
          cookies.set(pair.slice(0,index),pair.slice(index+1));
        }
        const raw=await response.text();
        assert.equal(response.status,expected,raw);
        return JSON.parse(raw) as Json;
      }
      return {request,login:async(login:string)=>{
        csrf=(await request('/api/auth/csrf')).csrfToken;
        await request('/api/auth/login','POST',{login,password});
      }};
    }
    await browser().request(endpoint,'GET',undefined,401);
    const owner=browser(),view=browser();
    await owner.login('rubric_update_owner');
    await view.login('rubric_update_viewer');
    const request=owner.request;
    const detail=(id:string)=>request(endpoint+'/'+id);
    const create=(scope:string[]=[])=>request(endpoint,'POST',{scope});
    const code=(data:Json,nodeCode:string)=>{
      const found=data.nodes.find((row:Json)=>row.code===nodeCode);
      assert.ok(found,nodeCode);
      return found as Json;
    };
    const project=async()=>request(rubric);
    const projectRow=(await project()).nodes.length;
    assert.equal(projectRow,218);

    // Only the active and enabled snapshot supplies evidence, despite other stored versions.
    async function snapshot(name:string,host:string,active:boolean,enabled:boolean) {
      const url=`https://${host}.example.org/catalog`;
      const source=(await request(snapshots+'/sources','POST',{name,url,enabled})).id;
      const version=(await request(snapshots+'/sources/'+source+'/versions','POST',{})).id;
      const section=(await db.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,state,actor_id,
        finished_at,nodes,complete,coverage) VALUES($1,'{}','mcp','completed',$2,clock_timestamp(),$3,true,'Synthetic public catalog') RETURNING id`,
        [version,actor,JSON.stringify([{path:['Cooling','Bodies'],ru_path:[...cooling,'Корпуса охлаждения'],source_url:url}])])).rows[0].id;
      if(active) await request(snapshots+'/'+version+'/activate','POST',{revision:'1'});
      return {source,version,section,url};
    }
    const evidence=await snapshot('Active enabled source','rubric-active',true,true);
    const disabled=await snapshot('Active disabled source','rubric-disabled',true,false);
    const draft=await snapshot('Draft source','rubric-draft',false,true);
    const draftVersion=(await request(snapshots+'/sources/'+evidence.source+'/versions','POST',{})).id;
    assert.ok(draftVersion);

    const rootPlan=await request(rubric+'/preview','POST',{codes:['cooling']});
    await request(rubric+'/approve','POST',{codes:['cooling'],token:rootPlan.token});
    const linked=code(await project(),'cooling');
    assert.ok(linked.category_id);
    const type=(await request('/api/taxonomy/types','POST',{name:'Synthetic existing type',category_ids:[linked.category_id]})).type;
    const brand=(await request('/api/catalog/brands','POST',{name:'Synthetic brand'})).brand;
    const part=(await request('/api/catalog/parts','POST',{brand_id:brand.id,name:'Synthetic part',number:'RUB-UP-1',variants:[]})).part;
    await request('/api/taxonomy/parts/'+part.id,'PUT',{revision:'0',part_revision:part.revision,
      type_id:type.id,category_ids:[linked.category_id],primary_id:linked.category_id});
    const liveState=async()=>(await db.query(`SELECT
      (SELECT jsonb_agg(x ORDER BY id) FROM catalog.parts x) AS parts,
      (SELECT jsonb_agg(x ORDER BY id) FROM taxonomy.categories x) AS categories,
      (SELECT jsonb_agg(x ORDER BY id) FROM taxonomy.part_types x) AS types,
      (SELECT jsonb_agg(x ORDER BY part_id) FROM taxonomy.part_type_assignments x) AS assignments,
      (SELECT jsonb_agg(x ORDER BY part_id,category_id) FROM taxonomy.part_categories x) AS part_categories,
      (SELECT jsonb_agg(x ORDER BY type_id,category_id) FROM taxonomy.type_categories x) AS type_categories,
      (SELECT jsonb_agg(x ORDER BY phrase_key) FROM content.card_translations x) AS translations`)).rows[0];
    const before=await liveState();

    // A saved context is immutable, bounded and contains only currently active enabled evidence.
    await view.request(endpoint,'POST',{scope:[]},403);
    await request(endpoint,'POST',{scope:[]},403,false);
    const job=(await create()).id;
    const initial=await detail(job);
    assert.equal(initial.update.state,'draft');
    assert.equal(initial.update.basis.project_count,218);
    assert.equal(initial.update.basis.reference_count,1);
    assert.equal(initial.update.basis.reference_total,1);
    assert.equal(initial.update.basis.source_count,1);
    assert.deepEqual(initial.changes,[]);
    assert.ok((await view.request(endpoint)).updates.some((row:Json)=>row.id===job));
    const prompt=await request(endpoint+'/'+job+'/prompt','POST',{revision:initial.update.revision});
    assert.ok(prompt.prompt.includes(job)&&prompt.prompt.includes('--rubric-update')&&prompt.prompt.includes('save_rubric_update'));
    // A later source-state change must not change the already prepared research context.
    await db.query('UPDATE taxonomy.snapshot_sources SET enabled=false WHERE id=$1',[evidence.source]);
    await db.query("UPDATE enrichment.settings SET enabled=true,daily_limit=2,model='gpt-5.4-mini'");
    const settings=await request('/api/research/settings');
    const launch=(id:string,revision:string,model='gpt-5.4-mini',expected=200)=>
      request(endpoint+'/'+id+'/research','POST',{revision,settings_revision:settings.revision,model},expected);
    const used=async()=> (await request('/api/research/settings')).used;
    const settled=async(id:string)=>{
      for(let i=0;i<100;i++) {
        const current=await detail(id);
        if(current.update.state==='completed'||current.update.state==='failed') return current;
        await delay(50);
      }
      assert.fail('Synthetic research did not settle');
    };
    await view.request(endpoint+'/'+job+'/research','POST',{revision:initial.update.revision,settings_revision:settings.revision,model:'gpt-5.4-mini'},403);
    await launch(job,initial.update.revision);
    const researched=await settled(job);
    assert.equal(researched.update.state,'completed',researched.update.error);
    assert.equal(researched.update.method,'api');
    assert.equal(researched.update.change_count,proposals.length);
    assert.equal(researched.changes.length,proposals.length);
    assert.ok(researched.changes.every((change:Json)=>!change.accepted&&change.sources.length===1));
    assert.ok(researched.changes.every((change:Json)=>change.sources[0].source_url===evidence.url));
    assert.ok(researched.changes.every((change:Json)=>change.sources[0].source_name==='Active enabled source'));
    assert.equal(await used(),1);
    assert.equal(sent.length,1);
    const input=sent[0]!.input;
    assert.ok(input.project.some((item:Json)=>samePath(item.path,cooling)&&item.linked));
    assert.ok(input.catalog.some((path:string[])=>samePath(path,cooling)));
    assert.equal(input.references.length,1);
    assert.equal(input.references[0].source_url,evidence.url);
    assert.equal(input.references[0].ref,1);
    const external=JSON.stringify(input);
    for(const privateId of [job,evidence.source,evidence.version,evidence.section,disabled.version,draft.version,draftVersion,linked.category_id,part.id,type.id,actor])
      assert.ok(!external.includes(privateId),'Provider context leaked an internal identifier');
    assert.ok(!external.includes(disabled.url)&&!external.includes(draft.url));
    assert.ok(input.project.every((item:Json)=>!('code' in item)&&!('revision' in item)));
    await db.query('UPDATE taxonomy.snapshot_sources SET enabled=true WHERE id=$1',[evidence.source]);
    await launch(job,initial.update.revision,'gpt-5.4-mini',409);
    assert.equal(await used(),1);

    // Proposed editing is completely separate from real categories, until the manager approves the actual catalog separately.
    assert.deepEqual(await liveState(),before);
    assert.equal((await project()).nodes.length,projectRow);
    const pick=(path:string[])=>{
      const item=researched.changes.find((change:Json)=>samePath(change.path,path));
      assert.ok(item,path.join(' / '));
      return item as Json;
    };
    const add=pick(additions),rename=pick(renamed),move=pick(moved),blocked=pick(['Тепловая система']);
    const stale=pick([...cooling,'Термостаты охлаждения']);
    const preview=(revision:string,ids:number[],expected=200)=>request(endpoint+'/'+job+'/preview','POST',{revision,ids},expected);
    const approve=(revision:string,ids:number[],token:string,expected=200)=>request(endpoint+'/'+job+'/approve','POST',{revision,ids,token},expected);
    const blockedPlan=await preview(researched.update.revision,[add.id,blocked.id]);
    assert.equal(blockedPlan.items.find((item:Json)=>item.id===blocked.id).status,'blocked');
    assert.ok(blockedPlan.conflicts.length);
    await approve(researched.update.revision,[add.id,blocked.id],blockedPlan.token,409);
    assert.equal((await project()).nodes.length,projectRow);

    const selected=[add.id,rename.id,move.id];
    const review=await preview(researched.update.revision,selected);
    assert.deepEqual(review.conflicts,[]);
    assert.ok(review.items.every((item:Json)=>item.status==='apply'));
    const addOps=review.items.find((item:Json)=>item.id===add.id).operations;
    assert.ok(addOps.some((op:Json)=>op.kind==='add'&&samePath(op.path,additions.slice(0,-1))));
    assert.ok(addOps.some((op:Json)=>op.kind==='add'&&samePath(op.path,additions)));
    await view.request(endpoint+'/'+job+'/approve','POST',{revision:researched.update.revision,ids:selected,token:review.token},403);
    const approved=await approve(researched.update.revision,selected,review.token);
    assert.equal(approved.accepted,3);
    assert.ok(approved.applied>=3);
    const next=await detail(job);
    assert.notEqual(next.update.revision,researched.update.revision);
    assert.equal(next.update.accepted_count,3);
    assert.deepEqual(next.changes.filter((change:Json)=>change.accepted).map((change:Json)=>change.id).sort(),selected.sort());
    const after=await project();
    assert.equal(after.nodes.length,projectRow+2);
    const missingParent=after.nodes.find((row:Json)=>row.ru===additions.at(-2));
    const inserted=after.nodes.find((row:Json)=>row.ru===additions.at(-1));
    assert.ok(missingParent&&inserted);
    assert.equal(missingParent.parent_code,'cooling');
    assert.equal(inserted.parent_code,missingParent.code);
    assert.equal(inserted.uk,additionsUk.at(-1));
    assert.equal(inserted.category_id,null);
    assert.ok(!after.nodes.some((row:Json)=>row.ru===notSelected.at(-1)));
    assert.equal(code(after,'cooling.pipes').ru,renamed.at(-1));
    assert.equal(code(after,'body.grilles').parent_code,'body.bumpers');
    assert.equal(code(after,'body.grilles.mounting').parent_code,'body.grilles');
    const movedCatalogPreview=await request(rubric+'/preview','POST',{codes:['body.grilles.mounting']});
    assert.deepEqual(movedCatalogPreview.conflicts,[]);
    assert.deepEqual(movedCatalogPreview.items.find((item:Json)=>item.code==='body.grilles.mounting').path,
      [...moved,'Крепления решёток радиатора']);
    assert.deepEqual(await liveState(),before);
    await approve(researched.update.revision,selected,review.token,409);

    // A concurrently edited source invalidates a pending plan and cannot overwrite the manual decision.
    const stalePlan=await preview(next.update.revision,[stale.id]);
    assert.deepEqual(stalePlan.conflicts,[]);
    const thermostat=code(after,'cooling.thermostats');
    await request(rubric+'/'+thermostat.code,'PUT',{revision:thermostat.revision,ru:'Термостаты и комплектующие',uk:'Термостати та комплектуючі'});
    await approve(next.update.revision,[stale.id],stalePlan.token,409);
    assert.equal(code(await project(),thermostat.code).ru,'Термостаты и комплектующие');
    const postponed=pick(notSelected);
    const remainingPlan=await preview(next.update.revision,[postponed.id]);
    assert.deepEqual(remainingPlan.conflicts,[]);
    assert.equal((await approve(next.update.revision,[postponed.id],remainingPlan.token)).accepted,4);
    assert.ok((await project()).nodes.some((row:Json)=>row.ru===notSelected.at(-1)));
    assert.deepEqual(await liveState(),before);

    // Claude uses the same non-web provider contract, and the daily limit is shared with all API research.
    const scoped=(await create(cooling)).id;
    const scopedInitial=await detail(scoped);
    assert.deepEqual(scopedInitial.update.scope,cooling);
    await launch(scoped,scopedInitial.update.revision,'claude-haiku-5-5');
    const claude=await settled(scoped);
    assert.equal(claude.update.state,'completed',claude.update.error);
    assert.equal(claude.update.change_count,0);
    assert.equal(sent.length,2);
    assert.equal(sent[1]!.provider,'claude');
    assert.deepEqual(sent[1]!.input.scope,cooling);
    assert.equal(await used(),2);
    const exhausted=(await create()).id;
    const exhaustedDetail=await detail(exhausted);
    await launch(exhausted,exhaustedDetail.update.revision,'gpt-5.4-mini',429);
    assert.equal((await detail(exhausted)).update.state,'draft');
    assert.equal(sent.length,2);
    await db.query('UPDATE enrichment.settings SET daily_limit=3');
    const failedJob=(await create(['Топливная система'])).id;
    const failedInitial=await detail(failedJob);
    await launch(failedJob,failedInitial.update.revision);
    const failed=await settled(failedJob);
    assert.equal(failed.update.state,'failed');
    assert.match(failed.update.error,/HTTP 503/);
    assert.ok(!failed.update.error.includes('Synthetic private provider details'));
    assert.equal(failed.changes.length,0);
    assert.equal(await used(),3);
    assert.equal(sent.length,3);

    // The MCP channel remains read-only until explicitly authorized for one update.
    const mcpJob=(await create(cooling)).id;
    dir=await mkdtemp('/tmp/pm-rubric-update-');
    const socket=dir+'/test.sock';
    reader=await startBridge(pool,socket,[]);
    client=new Client({name:'partsmarket-rubric-update-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:['--import','tsx','apps/backend/src/mcp/stdio.ts',socket]}));
    async function call(name:string,args:Json,error=false) {
      const response=await client!.callTool({name,arguments:args});
      const content=response.content[0];
      assert.ok(content?.type==='text');
      assert.equal(!!response.isError,error,content.text);
      return error ? {error:content.text} : JSON.parse(content.text) as Json;
    }
    const read=(id:string,kind='references',offset=0)=>call('get_rubric_update',{update_id:id,kind,offset});
    const captured=await read(mcpJob);
    assert.equal(captured.writable,false);
    assert.equal(captured.items.length,1);
    assert.equal(captured.items[0].source_url,evidence.url);
    const firstPage=await read(mcpJob,'project');
    assert.ok(firstPage.items.length>0&&firstPage.items.length<=50&&firstPage.next);
    const secondPage=await read(mcpJob,'project',firstPage.next);
    assert.notDeepEqual(secondPage.items,firstPage.items);
    const mcpRevision=(await detail(mcpJob)).update.revision;
    const mcpSuggestion=suggestion('add',[],[...cooling,'Тестовая ветвь MCP'],[...coolingUk,'Тестова гілка MCP'],
      'Предложение подготовлено по сохранённому снимку.');
    const saveMcp=(id:string,revision:string,changes:Json[],error=false)=>call('save_rubric_update',
      {update_id:id,revision,note:'Предложение MCP для менеджера.',changes},error);
    await saveMcp(mcpJob,mcpRevision,[mcpSuggestion],true);
    writer=await startBridge(pool,socket,['--rubric-update',mcpJob]);
    assert.equal((await read(mcpJob)).writable,true);
    assert.equal((await read(exhausted)).writable,false);
    await saveMcp(exhausted,exhaustedDetail.update.revision,[mcpSuggestion],true);
    await saveMcp(mcpJob,mcpRevision,[{...mcpSuggestion,references:[999999]}],true);
    await saveMcp(mcpJob,mcpRevision,[mcpSuggestion]);
    assert.equal((await read(mcpJob)).writable,false);
    await saveMcp(mcpJob,mcpRevision,[mcpSuggestion],true);
    const mcpResult=await detail(mcpJob);
    assert.equal(mcpResult.update.state,'completed');
    assert.equal(mcpResult.update.method,'mcp');
    assert.equal(mcpResult.changes.length,1);
    assert.equal(mcpResult.changes[0].accepted,false);
    assert.equal(mcpResult.changes[0].sources[0].source_url,evidence.url);
    assert.equal(await used(),3);
    assert.ok(!(await project()).nodes.some((row:Json)=>row.ru===mcpSuggestion.path.at(-1)));
    const currentRecommendations=await call('get_taxonomy_references',{query:'Тестовые корпуса'});
    assert.ok(currentRecommendations.recommended_paths.some((item:Json)=>samePath(item.path,additions)&&item.state==='proposed'));
    assert.deepEqual(await liveState(),before);
  } finally {
    if(client) await client.close();
    if(writer) await new Promise<void>(resolve=>writer!.close(()=>resolve()));
    if(reader) await new Promise<void>(resolve=>reader!.close(()=>resolve()));
    if(dir) await rmdir(dir);
    if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
