import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rmdir } from 'node:fs/promises';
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
import { readRubricUpdate, updateDetails } from '../src/taxonomy/snapshots/rubric-update-store.js';
import type { CompactPathTree } from '../src/taxonomy/snapshots/compact-paths.js';
import type { RubricUpdateContext } from '../src/taxonomy/snapshots/rubric-update-contract.js';
import { compactProjectTree, compactUpdateReferences } from '../src/taxonomy/snapshots/compact-rubric-context.js';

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
const sortPaths=(paths:string[][])=>[...paths].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
function decodeCatalog(tree:CompactPathTree,parent:string[]=[]):string[][] {
  return tree.flatMap(node=>{
    if(typeof node==='string') return [[...parent,node]];
    const path=[...parent,node[0]];
    return [...(node[2]===false?[]:[path]),...decodeCatalog(node[1],path)];
  });
}
function decodeProject(tree:ReturnType<typeof compactProjectTree>,parent:string[]=[],parentUk:string[]=[]):
Pick<RubricUpdateContext['project'][number],'path'|'uk_path'|'linked'>[] {
  return tree.flatMap(([ru,uk,linked,children])=>{
    const path=[...parent,ru],uk_path=[...parentUk,uk];
    return [...(linked===null?[]:[{path,uk_path,linked}]),...decodeProject(children??[],path,uk_path)];
  });
}
function decodeReferences(groups:ReturnType<typeof compactUpdateReferences>) {
  return groups.flatMap(({source_name,snapshot_date,complete,urls,items})=>items.map(([ref,url,path,ru_path])=>
    ({ref,source_name,snapshot_date,complete,path,ru_path:ru_path??path,source_url:urls[url]}))).sort((a,b)=>a.ref-b.ref);
}

it('retains explicit bilingual project nodes and stable external references in compact context',()=>{
  const project:RubricUpdateContext['project']=[
    {code:'leaf',revision:'1',path:['Родитель','Деталь'],uk_path:['Батьківська','Деталь'],linked:false},
  ];
  const compactProject=compactProjectTree(project);
  assert.deepEqual(compactProject,[['Родитель','Батьківська',null,[['Деталь','Деталь',false]]]]);
  assert.deepEqual(decodeProject(compactProject),project.map(({path,uk_path,linked})=>({path,uk_path,linked})));
  const common={snapshot_id:'local-snapshot',section_id:'local-section',source_name:'Synthetic source',snapshot_date:'2026-01-01',complete:false,coverage:'partial',source_url:'https://example.org/catalog'};
  const references:RubricUpdateContext['references']=[
    {...common,ref:1,path:['Каталог'],ru_path:['Каталог']},
    {...common,ref:2,path:['Каталог','Деталі'],ru_path:['Каталог','Детали']},
    {...common,ref:3,path:['Parts'],ru_path:['Детали'],source_url:'https://example.org/catalog/parts'},
    {...common,ref:4,path:['Body'],ru_path:['Кузов'],complete:true},
  ];
  const compact=compactUpdateReferences(references);
  assert.equal(compact.length,2);
  assert.deepEqual(compact[0]!.urls,[references[0]!.source_url,references[2]!.source_url]);
  assert.deepEqual(compact[0]!.items[0],[1,0,['Каталог']]);
  assert.deepEqual(decodeReferences(compact),references.map(({ref,source_name,snapshot_date,complete,path,ru_path,source_url})=>
    ({ref,source_name,snapshot_date,complete,path,ru_path,source_url})));
});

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
    const savedContext:RubricUpdateContext=(await db.query('SELECT context FROM taxonomy.rubric_updates WHERE id=$1',[job])).rows[0].context;
    const decodedProject=decodeProject(input.project);
    const allProject=savedContext.project.map(({path,uk_path,linked})=>({path,uk_path,linked}));
    assert.ok(decodedProject.some(item=>samePath(item.path,cooling)&&item.linked));
    assert.deepEqual([...decodedProject].sort((a,b)=>JSON.stringify(a.path).localeCompare(JSON.stringify(b.path))),
      [...allProject].sort((a,b)=>JSON.stringify(a.path).localeCompare(JSON.stringify(b.path))));
    assert.deepEqual(sortPaths(decodeCatalog(input.catalog)),sortPaths(savedContext.catalog));
    assert.deepEqual(decodeReferences(input.references),savedContext.references.map(({ref,source_name,snapshot_date,complete,path,ru_path,source_url})=>
      ({ref,source_name,snapshot_date,complete,path,ru_path,source_url})));
    const external=JSON.stringify(input);
    for(const privateId of [job,evidence.source,evidence.version,evidence.section,disabled.version,draft.version,draftVersion,linked.category_id,part.id,type.id,actor])
      assert.ok(!external.includes(privateId),'Provider context leaked an internal identifier');
    assert.ok(!external.includes(disabled.url)&&!external.includes(draft.url));
    assert.ok(!external.includes('"code"')&&!external.includes('"revision"'));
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
    const read=(id:string,kind='references',offset=0,detail=false)=>call('get_rubric_update',{update_id:id,kind,offset,detail});
    const captured=await read(mcpJob);
    assert.equal(captured.writable,false);
    assert.equal(captured.format,'reference_groups');
    assert.equal(captured.count,1);
    assert.equal(decodeReferences(captured.items)[0]?.source_url,evidence.url);
    const fullReferences=await read(mcpJob,'references',0,true);
    assert.equal(fullReferences.items[0].source_url,evidence.url);
    assert.equal(fullReferences.items[0].snapshot_id,evidence.version);
    assert.equal(fullReferences.items[0].coverage,'Synthetic public catalog');
    const projectPages=[];
    let pageOffset=0;
    do {
      const page=await read(mcpJob,'project',pageOffset);
      assert.equal(page.format,'project_tree');
      const rows=decodeProject(page.items);
      assert.equal(rows.length,page.count);
      projectPages.push(...rows);
      pageOffset=page.next??0;
    } while(pageOffset);
    const mcpContext:RubricUpdateContext=(await db.query('SELECT context FROM taxonomy.rubric_updates WHERE id=$1',[mcpJob])).rows[0].context;
    const expected=mcpContext.project.map(({path,uk_path,linked})=>({path,uk_path,linked}));
    assert.deepEqual([...projectPages].sort((a,b)=>JSON.stringify(a.path).localeCompare(JSON.stringify(b.path))),
      [...expected].sort((a,b)=>JSON.stringify(a.path).localeCompare(JSON.stringify(b.path))));
    const firstPage=await read(mcpJob,'project',0,true);
    assert.ok(firstPage.items.length>0&&firstPage.items.length<=50&&firstPage.next);
    const secondPage=await read(mcpJob,'project',firstPage.next,true);
    assert.notDeepEqual(secondPage.items,firstPage.items);
    const mcpRevision=(await detail(mcpJob)).update.revision;
    const mcpSuggestion=suggestion('add',[],[...cooling,'Тестовая ветвь MCP'],[...coolingUk,'Тестова гілка MCP'],
      'Предложение подготовлено по сохранённому снимку.');
    const saveMcp=(id:string,revision:string,changes:Json[],error=false)=>call('save_rubric_update',
      {update_id:id,revision,note:'Предложение MCP для менеджера.',changes},error);
    await saveMcp(mcpJob,mcpRevision,[mcpSuggestion],true);
    writer=await startBridge(pool,socket,['--rubric-update',mcpJob]);
    assert.equal((await read(mcpJob)).writable,true);
    const statusOnly=await call('get_rubric_update',{update_id:mcpJob,status_only:true});
    assert.equal(statusOnly.writable,true);
    assert.equal(statusOnly.update.revision,mcpRevision);
    assert.equal(statusOnly.items,undefined);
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

    // Manager edits remain separate from the received proposals and require no new AI run.
    // This job was prepared before the manager created the actual categories used below.
    await new Promise<void>(resolve=>writer!.close(()=>resolve()));
    writer=undefined;
    writer=await startBridge(pool,socket,['--rubric-update',exhausted]);
    const originalAdditions=[
      suggestion('add',[],[...cooling,'Предложенная группа термостатов','Предложенные детали термостатов'],
        [...coolingUk,'Запропонована група термостатів','Запропоновані деталі термостатів'],'Исходное предложение о трёхуровневом пути.'),
      suggestion('add',[],[...cooling,'Предложенная группа контуров','Предложенные детали контуров'],
        [...coolingUk,'Запропонована група контурів','Запропоновані деталі контурів'],'Исходное предложение для существующей ветви проекта.'),
      suggestion('add',[],[...cooling,'Предложенная группа креплений','Предложенные детали креплений'],
        [...coolingUk,'Запропонована група кріплень','Запропоновані деталі кріплень'],'Исходное предложение для проверки смены родителя.'),
      suggestion('rename',renamed,[...cooling,'Предложенные патрубки контура'],
        [...coolingUk,'Запропоновані патрубки контуру'],'Исходное предложение о переименовании существующей проектной позиции.'),
    ];
    await saveMcp(exhausted,exhaustedDetail.update.revision,originalAdditions);
    const rawProposals=async()=> (await db.query('SELECT changes FROM taxonomy.rubric_updates WHERE id=$1',[exhausted])).rows[0].changes;
    assert.deepEqual(await rawProposals(),originalAdditions);
    const unedited=await detail(exhausted);
    assert.equal(unedited.update.state,'completed');
    assert.equal(unedited.changes.length,4);
    assert.ok(unedited.changes.every((change:Json)=>!change.edited&&!change.accepted));

    const actualParent=(await request('/api/taxonomy/categories','POST',{
      name:'Тестовый раздел для родителей',parent_id:null,sort_order:32,
    })).category;
    const otherActualParent=(await request('/api/taxonomy/categories','POST',{
      name:'Тестовая временная родительская рубрика',parent_id:null,sort_order:33,
    })).category;
    const choices=await detail(exhausted);
    const catalogChoice=choices.parents.catalog.find((item:Json)=>item.id===actualParent.id);
    assert.ok(catalogChoice);
    assert.deepEqual(catalogChoice.path,[actualParent.name]);
    assert.deepEqual(catalogChoice.uk_path,[null]);
    const projectChoice=choices.parents.project.find((item:Json)=>item.id==='cooling');
    assert.ok(projectChoice);
    assert.deepEqual(projectChoice.path,cooling);
    assert.deepEqual(projectChoice.uk_path,coolingUk);
    assert.ok(!choices.parents.project.some((item:Json)=>samePath(item.path,catalogChoice.path)));
    const unchangedProposal=choices.changes[0];
    const editEndpoint=(id:number)=>endpoint+'/'+exhausted+'/changes/'+id;
    const edit=(id:number,revision:string,fields:Json,expected=200)=>request(editEndpoint(id),'PUT',{revision,...fields},expected);
    const editPreview=(revision:string,ids:number[],expected=200)=>request(endpoint+'/'+exhausted+'/preview','POST',{revision,ids},expected);
    const editApprove=(revision:string,ids:number[],token:string,expected=200)=>request(endpoint+'/'+exhausted+'/approve','POST',{revision,ids,token},expected);

    const beforeEditReview=await editPreview(choices.update.revision,[1]);
    assert.deepEqual(beforeEditReview.conflicts,[]);
    const chosenPath=[actualParent.name,'Узлы термостатов независимые'];
    const chosenUk=['Тестовий розділ для батьківських рубрик','Вузли термостатів незалежні'];
    const chosenEdit={path:chosenPath,uk_path:chosenUk,parent:{kind:'catalog',id:actualParent.id}};
    await view.request(editEndpoint(1),'PUT',{revision:choices.update.revision,...chosenEdit},403);
    await request(editEndpoint(1),'PUT',{revision:choices.update.revision,...chosenEdit},403,false);
    const editedRevision=(await edit(1,choices.update.revision,chosenEdit)).revision;
    assert.notEqual(editedRevision,choices.update.revision);
    await edit(1,choices.update.revision,chosenEdit,409);
    await editApprove(editedRevision,[1],beforeEditReview.token,409);
    const edited=await detail(exhausted);
    const changed=edited.changes[0];
    assert.equal(changed.edited,true);
    assert.deepEqual(changed.path,chosenPath);
    assert.deepEqual(changed.uk_path,chosenUk);
    assert.deepEqual(changed.parent,chosenEdit.parent);
    assert.deepEqual(changed.original.path,originalAdditions[0]!.path);
    assert.deepEqual(changed.original.uk_path,originalAdditions[0]!.uk_path);
    assert.equal(changed.reason,unchangedProposal.reason);
    assert.deepEqual(changed.sources,unchangedProposal.sources);
    assert.deepEqual(await rawProposals(),originalAdditions);
    const resetRevision=(await edit(1,editedRevision,{reset:true})).revision;
    const reset=(await detail(exhausted)).changes[0];
    assert.equal(reset.edited,false);
    assert.deepEqual(reset.path,originalAdditions[0]!.path);
    assert.deepEqual(reset.uk_path,originalAdditions[0]!.uk_path);
    assert.equal(reset.parent,null);

    // Select only one intermediate level of the original proposal and rename it under an actual-only parent.
    const restoredEdit=(await edit(1,resetRevision,chosenEdit)).revision;
    // Select only the leaf of a separate three-level proposal and reuse an already linked project parent.
    const leafPath=[...cooling,'Детали контуров испытательные'];
    const leafUk=[...coolingUk,'Деталі контурів випробувальні'];
    const projectEdit={path:leafPath,uk_path:leafUk,parent:{kind:'project',id:'cooling'}};
    const projectRevision=(await edit(2,restoredEdit,projectEdit)).revision;
    const pendingPath=[otherActualParent.name,'Испытательные крепления'];
    const pendingUk=['Тестова тимчасова батьківська рубрика','Випробувальні кріплення'];
    const pendingEdit={path:pendingPath,uk_path:pendingUk,parent:{kind:'catalog',id:otherActualParent.id}};
    const managerRevision=(await edit(3,projectRevision,pendingEdit)).revision;
    const pendingReview=await editPreview(managerRevision,[3]);
    assert.deepEqual(pendingReview.conflicts,[]);

    // An explicitly chosen parent must not silently be recreated under its old name after the actual tree changes.
    await request('/api/taxonomy/categories/'+otherActualParent.id,'PUT',{
      revision:otherActualParent.revision,parent_id:null,name:'Измененная тестовая родительская рубрика',
      expected_path:[otherActualParent.name],expected_parent:[],
    });
    await editApprove(managerRevision,[3],pendingReview.token,409);
    const staleParentReview=await editPreview(managerRevision,[3]);
    assert.equal(staleParentReview.items[0].status,'blocked');
    assert.ok(staleParentReview.conflicts.length);
    await editApprove(managerRevision,[3],staleParentReview.token,409);

    const beforeManagerApproval=await liveState();
    const managerReview=await editPreview(managerRevision,[1,2]);
    assert.deepEqual(managerReview.conflicts,[]);
    assert.deepEqual(managerReview.items.map((item:Json)=>item.path),[chosenPath,leafPath]);
    const actualParentOps=managerReview.items[0].operations;
    assert.deepEqual(actualParentOps.map((op:Json)=>op.path),[[actualParent.name],chosenPath]);
    assert.deepEqual(managerReview.items[1].operations.map((op:Json)=>op.path),[leafPath]);
    const managerApproved=await editApprove(managerRevision,[1,2],managerReview.token);
    assert.equal(managerApproved.accepted,2);
    assert.deepEqual(await liveState(),beforeManagerApproval,'manager approval only updates the project');
    assert.deepEqual(await rawProposals(),originalAdditions);
    const managerResult=await detail(exhausted);
    assert.ok(managerResult.changes[0].accepted&&managerResult.changes[0].edited&&managerResult.changes[1].accepted);
    assert.equal(managerResult.changes[2].accepted,false);
    await edit(1,managerResult.update.revision,{reset:true},409);
    await edit(1,managerResult.update.revision,chosenEdit,409);
    assert.equal(await used(),3);

    // The resulting project-only representation can subsequently be approved into real categories.
    const editedProject=await project();
    const actualParentDraft=editedProject.nodes.find((row:Json)=>row.ru===actualParent.name);
    const intermediate=editedProject.nodes.find((row:Json)=>row.ru===chosenPath.at(-1));
    const leaf=editedProject.nodes.find((row:Json)=>row.ru===leafPath.at(-1));
    assert.ok(actualParentDraft&&intermediate&&leaf);
    assert.equal(intermediate.parent_code,actualParentDraft.code);
    assert.equal(intermediate.uk,chosenUk.at(-1));
    assert.equal(leaf.parent_code,'cooling');
    assert.equal(leaf.uk,leafUk.at(-1));
    assert.ok(!editedProject.nodes.some((row:Json)=>originalAdditions.some(change=>change.path.slice(1).includes(row.ru))));
    const actualApproval=await request(rubric+'/preview','POST',{codes:[intermediate.code]});
    assert.deepEqual(actualApproval.conflicts,[]);
    assert.equal(actualApproval.summary.existing,1);
    assert.equal(actualApproval.summary.create,1);
    const parentItem=actualApproval.items.find((item:Json)=>item.code===actualParentDraft.code);
    assert.equal(parentItem.category_id,actualParent.id);
    assert.equal(parentItem.status,'existing');
    await request(rubric+'/approve','POST',{codes:[intermediate.code],token:actualApproval.token});
    const finalParent=code(await project(),actualParentDraft.code);
    const finalChild=code(await project(),intermediate.code);
    assert.equal(finalParent.category_id,actualParent.id);
    assert.ok(finalChild.category_id);
    assert.equal((await db.query('SELECT parent_id FROM taxonomy.categories WHERE id=$1',[finalChild.category_id])).rows[0].parent_id,actualParent.id);

    // A linked ancestor can be renamed in the real catalog independently of the project.
    // A real child under that ancestor still projects to the existing unlinked project path.
    const liveCooling=(await db.query('SELECT revision,name FROM taxonomy.categories WHERE id=$1',[linked.category_id])).rows[0];
    const renamedCooling='Испытательная система охлаждения';
    await request('/api/taxonomy/categories/'+linked.category_id,'PUT',{
      revision:liveCooling.revision,parent_id:null,name:renamedCooling,expected_path:[liveCooling.name],expected_parent:[],
    });
    const projectedParent=(await request('/api/taxonomy/categories','POST',{
      name:leafPath.at(-1),parent_id:linked.category_id,sort_order:43,
    })).category;
    const conflictingRoot=(await request('/api/taxonomy/categories','POST',{
      name:cooling[0],parent_id:null,sort_order:44,
    })).category;
    const projected=await detail(exhausted);
    const actualChildChoice=projected.parents.catalog.find((item:Json)=>item.id===projectedParent.id);
    assert.ok(actualChildChoice);
    assert.deepEqual(actualChildChoice.path,leafPath);
    assert.deepEqual(actualChildChoice.catalog_path,[renamedCooling,leafPath.at(-1)]);
    assert.deepEqual(actualChildChoice.uk_path,leafUk);

    // A separate real category sharing the former raw project path must not accidentally attach to the renamed linked category.
    const collisionPath=[...cooling,'Испытательные крепления'];
    const collisionUk=[...coolingUk,'Випробувальні кріплення'];
    const collisionEdit=await edit(3,projected.update.revision,{path:collisionPath,uk_path:collisionUk,parent:{kind:'catalog',id:conflictingRoot.id}});
    const collisionReview=await editPreview(collisionEdit.revision,[3]);
    assert.equal(collisionReview.items[0].status,'blocked');
    assert.ok(collisionReview.conflicts.length);
    await editApprove(collisionEdit.revision,[3],collisionReview.token,409);

    // Selecting the actual child under the renamed linked ancestor reuses its project counterpart and creates only the new leaf.
    const projectedPath=[...leafPath,'Испытательные крепления'];
    const projectedUk=[...leafUk,'Випробувальні кріплення'];
    const projectedEdit=await edit(3,collisionEdit.revision,{path:projectedPath,uk_path:projectedUk,parent:{kind:'catalog',id:projectedParent.id}});
    const projectionReview=await editPreview(projectedEdit.revision,[3]);
    assert.deepEqual(projectionReview.conflicts,[]);
    assert.deepEqual(projectionReview.items[0].operations.map((op:Json)=>op.path),[projectedPath]);
    const liveBeforeProjection=await liveState();
    assert.equal((await editApprove(projectedEdit.revision,[3],projectionReview.token)).accepted,3);
    assert.deepEqual(await liveState(),liveBeforeProjection);
    const projectedProject=await project();
    const projectedLeaf=projectedProject.nodes.find((row:Json)=>row.ru===projectedPath.at(-1));
    assert.ok(projectedLeaf);
    assert.equal(projectedLeaf.parent_code,leaf.code);
    const projectedCatalogPlan=await request(rubric+'/preview','POST',{codes:[projectedLeaf.code]});
    assert.deepEqual(projectedCatalogPlan.conflicts,[]);
    assert.equal(projectedCatalogPlan.items.find((item:Json)=>item.code===leaf.code).category_id,projectedParent.id);
    await request(rubric+'/approve','POST',{codes:[projectedLeaf.code],token:projectedCatalogPlan.token});
    const projectedFinal=code(await project(),projectedLeaf.code);
    assert.equal((await db.query('SELECT parent_id FROM taxonomy.categories WHERE id=$1',[projectedFinal.category_id])).rows[0].parent_id,projectedParent.id);

    // The manager can also change an AI rename into a move; the original source and AI decision stay recorded.
    const beforeMove=await detail(exhausted);
    const bodyChoice=beforeMove.parents.project.find((item:Json)=>item.id==='body');
    assert.ok(bodyChoice);
    const movePath=[...bodyChoice.path,'Тестовые кузовные патрубки'];
    const moveUk=[...bodyChoice.uk_path,'Тестові кузовні патрубки'];
    const moveEdit=await edit(4,beforeMove.update.revision,{path:movePath,uk_path:moveUk,parent:{kind:'project',id:'body'}});
    const editedMove=(await detail(exhausted)).changes[3];
    assert.equal(editedMove.kind,'move');
    assert.equal(editedMove.original.kind,'rename');
    assert.deepEqual(editedMove.from_path,renamed);
    assert.deepEqual(editedMove.original.path,originalAdditions[3]!.path);
    const moveReview=await editPreview(moveEdit.revision,[4]);
    assert.deepEqual(moveReview.conflicts,[]);
    assert.deepEqual(moveReview.items[0].operations.map((op:Json)=>op.kind),['move']);
    const liveBeforeMove=await liveState();
    assert.equal((await editApprove(moveEdit.revision,[4],moveReview.token)).accepted,4);
    const movedNode=code(await project(),'cooling.pipes');
    assert.equal(movedNode.parent_code,'body');
    assert.equal(movedNode.ru,movePath.at(-1));
    assert.equal(movedNode.uk,moveUk.at(-1));
    assert.deepEqual(await rawProposals(),originalAdditions);
    assert.deepEqual(await liveState(),liveBeforeMove);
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

it('preserves stored AI suggestions and accepted selections from before manager edits were introduced',async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,connection:pg.PoolClient|undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    const directory=new URL('../migrations/',import.meta.url);
    const files=(await readdir(directory)).filter(file=>/^\d{4}_.*\.sql$/.test(file)&&file<'0055').sort();
    assert.equal(files.length,54);
    await db.query('CREATE TABLE public.partsmarket_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    for(const name of files) {
      const sql=await readFile(new URL(name,directory),'utf8');
      await db.query('BEGIN');
      try {
        await db.query(sql);
        await db.query('INSERT INTO public.partsmarket_migrations(name,checksum) VALUES($1,$2)',
          [name,createHash('sha256').update(sql).digest('hex')]);
        await db.query('COMMIT');
      } catch(error) {await db.query('ROLLBACK');throw error;}
    }
    await bootstrapOwner(db,{login:'synthetic_editor',displayName:'Synthetic manager',password:randomUUID()});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic_editor'")).rows[0].id;
    const context={scope:[],project:[],catalog:[],references:[],basis:{project_count:0,catalog_count:0,reference_count:0,
      reference_total:0,source_count:0,project_partial:false,catalog_partial:false,reference_partial:false}};
    const changes=[suggestion('add',[],['Новая первая рубрика'],['Нова перша рубрика'],'Давнее предложение.',[]),
      suggestion('add',[],['Новая вторая рубрика'],['Нова друга рубрика'],'Ещё одно давнее предложение.',[])];
    const {rows:[before]}=await db.query(`INSERT INTO taxonomy.rubric_updates(scope,context,state,method,note,changes,
      accepted_ids,revision,created_by,started_at,finished_at) VALUES('{}',$1,'completed','mcp','Историческая проверка',$2,
      ARRAY[1],3,$3,clock_timestamp(),clock_timestamp()) RETURNING *`,[context,JSON.stringify(changes),actor]);
    const oldCategory=(await db.query("INSERT INTO taxonomy.categories(name,created_by) VALUES('Previously edited category',$1) RETURNING id",[actor])).rows[0].id;
    await db.query("UPDATE taxonomy.categories SET description='First edit' WHERE id=$1",[oldCategory]);
    await db.query("UPDATE taxonomy.categories SET sort_order=7 WHERE id=$1",[oldCategory]);
    const preservedCategory='id,name,description,sort_order,revision,created_at::text,updated_at::text';
    const {rows:[categoryBefore]}=await db.query(`SELECT ${preservedCategory} FROM taxonomy.categories WHERE id=$1`,[oldCategory]);
    assert.deepEqual(await applyMigrations(db),['0055_rubric_update_edits.sql','0056_snapshot_deletion.sql','0057_classification_refinement.sql','0058_category_publication.sql','0059_specification_directory.sql','0060_specification_deletion.sql','0061_specification_automation.sql','0062_specification_proposal_ignores.sql','0063_relations_scope.sql','0064_part_deferrals.sql','0065_research_copies.sql','0066_copy_query_plans.sql','0067_relation_replacement_direction.sql','0068_deferred_queue_scope.sql']);
    const {rows:[categoryAfter]}=await db.query(`SELECT ${preservedCategory},classification_revision,unpublished
      FROM taxonomy.categories WHERE id=$1`,[oldCategory]);
    assert.equal(categoryBefore.revision,'3');
    assert.deepEqual(categoryAfter,{...categoryBefore,classification_revision:'3',unpublished:false});
    const {rows:[after]}=await db.query('SELECT * FROM taxonomy.rubric_updates WHERE id=$1',[before.id]);
    const {manager_edits,...unchanged}=after;
    assert.deepEqual(manager_edits,{});
    assert.deepEqual(unchanged,before);
    await db.query('BEGIN');
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,3)');
      await provisionRuntimeRole(db,process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch(error) {await db.query('ROLLBACK');throw error;}
    pool=new pg.Pool(runtimeDatabaseConfig(database));
    connection=await pool.connect();
    const row=await readRubricUpdate(connection,before.id,(_status,message)=>{throw Error(message);});
    const result=await updateDetails(connection,row);
    assert.equal(result.update.revision,'3');
    assert.equal(result.update.accepted_count,1);
    assert.deepEqual(result.changes.map(item=>({path:item.path,accepted:item.accepted,edited:item.edited,parent:item.parent})),[
      {path:changes[0]!.path,accepted:true,edited:false,parent:null},
      {path:changes[1]!.path,accepted:false,edited:false,parent:null},
    ]);
    assert.deepEqual(result.changes[1]!.original.path,changes[1]!.path);
  } finally {
    connection?.release();
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
