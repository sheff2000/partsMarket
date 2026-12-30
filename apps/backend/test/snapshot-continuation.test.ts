import assert from 'node:assert/strict';
import { randomUUID,createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp,rmdir,readdir,readFile } from 'node:fs/promises';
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
import { startBridge } from '../src/mcp/bridge.js';
import { selectedReferences } from '../src/taxonomy/snapshots/references.js';

type Json=Record<string,any>;
const endpoint='/api/taxonomy/snapshots';
const sourceUrl='https://example.org/catalog';
const cooling={path:['Cooling'],ru_path:['Охлаждение'],source_url:sourceUrl};
const fuel={path:['Fuel'],ru_path:['Топливная система'],source_url:sourceUrl};
const radiator={path:['Cooling','Radiators'],ru_path:['Охлаждение','Радиаторы'],source_url:sourceUrl+'/radiator'};
const fan={path:['Cooling','Fans'],ru_path:['Охлаждение','Вентиляторы'],source_url:sourceUrl+'/fan'};
const correctedFan={...fan,source_url:sourceUrl+'/fans-new'};
const pump={path:['Cooling','Pumps'],ru_path:['Охлаждение','Насосы'],source_url:sourceUrl+'/pumps'};
const thermostat={path:['Cooling','Thermostats'],ru_path:['Охлаждение','Термостаты'],source_url:sourceUrl+'/thermostats'};

function ordered<T extends {path:string[]}>(nodes:T[]) {
  return [...nodes].sort((a,b)=>JSON.stringify(a.path).localeCompare(JSON.stringify(b.path)));
}

it('continues activated snapshots immutably, reuses branch evidence and never charges inherited findings', {timeout:120_000},async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,server:Server|undefined,reader:Server|undefined,baseWriter:Server|undefined,childWriter:Server|undefined,grandchildWriter:Server|undefined;
  let dir:string|undefined,client:Client|undefined;
  const calls:Json[]=[];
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'Synthetic manager',password});
    const credentials={read:async()=> 'synthetic-mock-key'};
    server=(await createApp(pool,{research:{credentials,request:async(url,request)=>{
      assert.equal(String(url),'https://api.openai.com/v1/responses');
      const body=JSON.parse(String(request?.body));
      const input=JSON.parse(body.input);
      calls.push(input);
      const nodes=input.scope.length?[thermostat]:[cooling,fuel];
      const output={scope:input.scope,complete:false,coverage:'Подтверждена часть выбранной области.',nodes};
      return Response.json({status:'completed',output:[
        {type:'web_search_call',status:'completed',action:{sources:nodes.map(n=>({url:n.source_url}))}},
        {type:'message',content:[{type:'output_text',text:JSON.stringify(output)}]},
      ]});
    }}})).listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const origin='http://127.0.0.1:'+address.port;
    const cookies=new Map<string,string>();
    let csrf='';
    const request=async(path:string,method='GET',body?:Json,expected=200,withCsrf=true)=>{
      const headers:Record<string,string>={cookie:[...cookies].map(([k,v])=>k+'='+v).join('; ')};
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
    };
    csrf=(await request('/api/auth/csrf')).csrfToken;
    await request('/api/auth/login','POST',{login:'synthetic',password});

    const brand=(await request('/api/catalog/brands','POST',{name:'Synthetic brand'})).brand;
    const sample=(await request('/api/catalog/parts','POST',{brand_id:brand.id,number:'SNAP-1',name:'Synthetic catalog part',variants:[]})).part;
    const category=(await request('/api/taxonomy/categories','POST',{name:'Synthetic category',parent_id:null})).category;
    const type=(await request('/api/taxonomy/types','POST',{name:'Synthetic type',category_ids:[category.id]})).type;
    await request('/api/taxonomy/parts/'+sample.id,'PUT',{revision:'0',part_revision:sample.revision,
      type_id:type.id,category_ids:[category.id],primary_id:category.id});
    const catalogState=async()=>(await db.query(`SELECT
      (SELECT jsonb_agg(x ORDER BY id) FROM catalog.parts x) AS parts,
      (SELECT jsonb_agg(x ORDER BY id) FROM taxonomy.categories x) AS categories,
      (SELECT jsonb_agg(x ORDER BY id) FROM taxonomy.part_types x) AS types,
      (SELECT jsonb_agg(x ORDER BY part_id) FROM taxonomy.part_type_assignments x) AS assignments,
      (SELECT jsonb_agg(x ORDER BY part_id,category_id) FROM taxonomy.part_categories x) AS part_categories,
      (SELECT jsonb_agg(x ORDER BY type_id,category_id) FROM taxonomy.type_categories x) AS type_categories,
      (SELECT jsonb_agg(x ORDER BY id) FROM enrichment.runs x) AS article_runs`)).rows[0];
    const catalogBefore=await catalogState();

    await db.query("UPDATE enrichment.settings SET enabled=true,daily_limit=2,model='gpt-5.4-mini'");
    const settings=await request('/api/research/settings');
    const source=await request(endpoint+'/sources','POST',{name:'Synthetic navigation',url:sourceUrl});
    const base=await request(endpoint+'/sources/'+source.id+'/versions','POST',{});
    const continuation=(id:string)=>request(endpoint+'/'+id+'/continue','POST',{});
    await request(endpoint+'/'+base.id+'/continue','POST',{},403,false);
    assert.deepEqual(await continuation(base.id),{id:base.id,reused:true});
    const detail=(id:string)=>request(endpoint+'/'+id);
    async function settled(id:string) {
      for(let i=0;i<100;i++) {
        const info=await detail(id);
        if(info.sections.length&&info.sections.every((s:Json)=>s.state!=='running')) return info;
        await delay(60);
      }
      throw Error('Synthetic snapshot research did not settle');
    }
    const research=(id:string,revision:string,scope:string[],expected=200)=>request(endpoint+'/'+id+'/research','POST',
      {revision,scope,model:'gpt-5.4-mini',settings_revision:settings.revision},expected);
    await research(base.id,'1',[]);
    const rootResult=await settled(base.id);
    const originalRoot=rootResult.sections[0];
    assert.equal(originalRoot.method,'api');
    assert.equal(originalRoot.state,'completed');
    assert.equal(originalRoot.complete,false);
    assert.equal(originalRoot.inherited,false);
    assert.equal(originalRoot.effective,true);
    assert.deepEqual(ordered(rootResult.nodes),ordered([cooling,fuel]));
    assert.equal((await request('/api/research/settings')).used,1);

    dir=await mkdtemp('/tmp/pm-cont-');
    const socket=dir+'/test.sock';
    reader=await startBridge(pool,socket,[]);
    client=new Client({name:'partsmarket-continuation-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:['--import','tsx','apps/backend/src/mcp/stdio.ts',socket]}));
    async function call(name:string,args:Json,error=false) {
      const result=await client!.callTool({name,arguments:args});
      const item=result.content[0];
      assert.ok(item?.type==='text');
      assert.equal(!!result.isError,error,item.text);
      return error?{error:item.text}:JSON.parse(item.text) as Json;
    }
    const mcpRead=(id:string)=>call('get_taxonomy_snapshot',{snapshot_id:id});
    async function save(id:string,scope:string[],nodes:{path:string[];ru_path:string[];source_url:string}[],complete:boolean,error=false) {
      const current=await mcpRead(id);
      return call('save_taxonomy_snapshot_section',{snapshot_id:id,revision:current.snapshot.revision,
        scope,complete,coverage:'Synthetic public navigation coverage.',nodes},error);
    }
    baseWriter=await startBridge(pool,socket,['--snapshot',base.id]);
    assert.equal((await mcpRead(base.id)).writable,true);
    const savedOriginal=await save(base.id,['Cooling'],[radiator,fan],false);
    const baseBefore=await detail(base.id);
    assert.deepEqual(ordered(baseBefore.nodes),ordered([cooling,fuel,radiator,fan]));
    await request(endpoint+'/'+base.id+'/activate','POST',{revision:baseBefore.snapshot.revision});
    assert.equal((await mcpRead(base.id)).writable,false);
    await save(base.id,['Cooling'],[pump],false,true);

    // Concurrent requests must reuse just one child and keep inherited research in its original sections.
    const [createdChild,repeated]=await Promise.all([continuation(base.id),continuation(base.id)]);
    assert.equal(createdChild.id,repeated.id);
    assert.deepEqual([createdChild.reused,repeated.reused].sort(),[false,true]);
    const child=createdChild.id;
    assert.deepEqual(await continuation(child),{id:child,reused:true});
    const inherited=await detail(child);
    assert.equal(inherited.snapshot.continued_from,base.id);
    assert.equal(inherited.snapshot.active,false);
    assert.equal(inherited.snapshot.activated_at,null);
    assert.deepEqual(ordered(inherited.nodes),ordered(baseBefore.nodes));
    assert.deepEqual(inherited.sections.map((s:Json)=>s.id).sort(),[originalRoot.id,savedOriginal.id].sort());
    assert.ok(inherited.sections.every((s:Json)=>s.inherited===true&&s.effective===true&&s.origin_snapshot_id===base.id));
    assert.equal((await request('/api/research/settings')).used,1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshot_sections')).rows[0].n,2);
    const useReferences=(query:string)=>call('get_taxonomy_references',{query});
    const before=await useReferences('Радиаторы');
    assert.equal(before.items[0].snapshot_id,base.id);
    assert.equal(before.items[0].section_id,savedOriginal.id);

    childWriter=await startBridge(pool,socket,['--snapshot',child]);
    const partial=await save(child,['Cooling'],[correctedFan,pump],false);
    const extended=await detail(child);
    assert.deepEqual(ordered(extended.nodes),ordered([cooling,fuel,radiator,correctedFan,pump]));
    const status=(data:Json,sectionId:string)=>data.sections.find((s:Json)=>s.id===sectionId) as Json;
    assert.equal(status(extended,partial.id).inherited,false);
    assert.equal(status(extended,partial.id).effective,true);
    assert.equal(status(extended,savedOriginal.id).effective,true);
    assert.equal((await useReferences('Насосы')).items.length,0);
    assert.deepEqual(ordered((await detail(base.id)).nodes),ordered(baseBefore.nodes));

    // The provider gets already-known public branch paths rather than being charged for another full initial copy.
    const apiSecond=await research(child,extended.snapshot.revision,['Cooling']);
    const afterApi=await settled(child);
    assert.deepEqual(ordered(afterApi.nodes),ordered([cooling,fuel,radiator,correctedFan,pump,thermostat]));
    assert.equal(status(afterApi,apiSecond.id).method,'api');
    assert.equal(status(afterApi,apiSecond.id).inherited,false);
    assert.equal(status(afterApi,apiSecond.id).effective,true);
    assert.equal(calls.length,2);
    assert.deepEqual(calls[0]!.url,sourceUrl);
    assert.deepEqual(calls[0]!.scope,[]);
    assert.deepEqual(calls[1]!.url,sourceUrl);
    assert.deepEqual(calls[1]!.scope,['Cooling']);
    assert.deepEqual(calls[1]!.known_tree,[['Cooling',['Fans','Pumps','Radiators']]]);
    assert.ok(!JSON.stringify(calls[1]).includes(child)&&!JSON.stringify(calls[1]).includes(base.id));
    assert.equal((await request('/api/research/settings')).used,2);
    await research(child,afterApi.snapshot.revision,['Fuel'],429);

    // A complete new section supersedes all prior partial results of the same scope.
    const finalSection=await save(child,['Cooling'],[pump],true);
    const draft=await detail(child);
    assert.deepEqual(ordered(draft.nodes),ordered([cooling,fuel,pump]));
    assert.equal(status(draft,originalRoot.id).effective,true);
    assert.equal(status(draft,savedOriginal.id).effective,false);
    assert.equal(status(draft,partial.id).effective,false);
    assert.equal(status(draft,apiSecond.id).effective,false);
    assert.equal(status(draft,finalSection.id).effective,true);
    assert.equal((await useReferences('Насосы')).items.length,0);
    assert.equal((await useReferences('Радиаторы')).items[0].snapshot_id,base.id);
    await request(endpoint+'/'+child+'/activate','POST',{revision:draft.snapshot.revision});
    assert.equal((await mcpRead(child)).writable,false);
    assert.equal((await useReferences('Радиаторы')).items.length,0);
    const activePump=await useReferences('Насосы');
    assert.equal(activePump.items[0].snapshot_id,child);
    assert.equal(activePump.items[0].section_id,finalSection.id);
    const activeFuel=await useReferences('Топливная');
    assert.equal(activeFuel.items[0].snapshot_id,child);
    assert.equal(activeFuel.items[0].section_id,originalRoot.id);
    assert.deepEqual(ordered((await detail(base.id)).nodes),ordered(baseBefore.nodes));

    // Historical references resolve against the exact version used, despite later activation.
    const c=await pool.connect();
    try {
      const historical=await selectedReferences(c,[{snapshot_id:base.id,path:radiator.path},
        {snapshot_id:child,path:fuel.path},{snapshot_id:child,path:radiator.path}]);
      assert.equal(historical.length,2);
      assert.equal(historical.find(item=>item.snapshot_id===base.id)?.section_id,savedOriginal.id);
      assert.equal(historical.find(item=>item.snapshot_id===child)?.section_id,originalRoot.id);
    } finally {c.release();}
    const listing=await request(endpoint);
    const active=listing.sources[0].snapshots.filter((item:Json)=>item.active);
    assert.equal(active.length,1);
    assert.equal(active[0].id,child);
    assert.equal(active[0].node_count,3);
    assert.equal(active[0].inherited_count,2);

    const next=await continuation(child);
    assert.equal(next.reused,false);
    const grandchild=await detail(next.id);
    assert.equal(grandchild.snapshot.continued_from,child);
    assert.deepEqual(ordered(grandchild.nodes),ordered(draft.nodes));
    assert.equal(status(grandchild,originalRoot.id).inherited,true);
    assert.equal(status(grandchild,finalSection.id).inherited,true);
    assert.equal(grandchild.sections.length,2);
    assert.equal(status(grandchild,originalRoot.id).origin_snapshot_id,base.id);
    assert.equal(status(grandchild,finalSection.id).origin_snapshot_id,child);
    assert.equal((await request('/api/research/settings')).used,2);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshot_sections')).rows[0].n,5);
    // Large inherited or added trees can be inspected branch-by-branch via MCP pagination.
    grandchildWriter=await startBridge(pool,socket,['--snapshot',next.id]);
    const large=Array.from({length:120},(_,index)=>({
      path:['Additional','Node '+String(index).padStart(3,'0')],
      ru_path:['Дополнительное','Рубрика '+String(index).padStart(3,'0')],
      source_url:sourceUrl+'/additional/'+index,
    }));
    await save(next.id,['Additional'],large,false);
    const page1=await call('get_taxonomy_snapshot',{snapshot_id:next.id,scope:['Additional']});
    assert.equal(page1.nodes.length,100);
    assert.ok(page1.sections.length>0);
    assert.equal(page1.next,100);
    assert.equal(page1.partial,true);
    const page2=await call('get_taxonomy_snapshot',{snapshot_id:next.id,scope:['Additional'],offset:page1.next});
    assert.equal(page2.nodes.length,20);
    assert.equal(page2.sections,undefined);
    assert.equal(page2.next,null);
    assert.equal(page2.partial,false);
    assert.deepEqual(ordered([...page1.nodes,...page2.nodes]),ordered(large));
    const fullPage2=await call('get_taxonomy_snapshot',{snapshot_id:next.id,scope:['Additional'],offset:page1.next,include_sections:true});
    assert.deepEqual(fullPage2.sections,page1.sections);
    assert.deepEqual(fullPage2.nodes,page2.nodes);
    const statusOnly=await call('get_taxonomy_snapshot',{snapshot_id:next.id,status_only:true});
    assert.equal(statusOnly.writable,true);
    assert.equal(statusOnly.nodes,undefined);
    assert.equal(statusOnly.sections,undefined);
    assert.equal(statusOnly.snapshot.revision,page1.snapshot.revision);
    assert.deepEqual((await call('get_taxonomy_snapshot',{snapshot_id:next.id,scope:['Fuel']})).nodes,[fuel]);
    assert.equal((await request('/api/research/settings')).used,2);
    assert.deepEqual(await catalogState(),catalogBefore);
  } finally {
    if(client) await client.close();
    if(grandchildWriter) await new Promise<void>(resolve=>grandchildWriter!.close(()=>resolve()));
    if(childWriter) await new Promise<void>(resolve=>childWriter!.close(()=>resolve()));
    if(baseWriter) await new Promise<void>(resolve=>baseWriter!.close(()=>resolve()));
    if(reader) await new Promise<void>(resolve=>reader!.close(()=>resolve()));
    if(dir) await rmdir(dir);
    if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});

it('preserves the replacement semantics of partial snapshot revisions captured before migration 0053',async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    const directory=new URL('../migrations/',import.meta.url);
    const files=(await readdir(directory)).filter(file=>/^\d{4}_.*\.sql$/.test(file)&&file<'0053').sort();
    assert.equal(files.length,52);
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'Synthetic manager',password:randomUUID()});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic'")).rows[0].id;
    const source=(await db.query("INSERT INTO taxonomy.snapshot_sources(name,url,created_by) VALUES('Legacy source',$1,$2) RETURNING id",[sourceUrl,actor])).rows[0].id;
    const base=(await db.query(`INSERT INTO taxonomy.snapshots(source_id,created_by,active,activated_at,activated_by)
      VALUES($1,$2,true,clock_timestamp(),$2) RETURNING id`,[source,actor])).rows[0].id;
    async function legacy(nodes:unknown,startedAt:string) {
      return (await db.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,state,actor_id,
        started_at,finished_at,nodes,complete,coverage)
        VALUES($1,ARRAY['Cooling'],'mcp','completed',$2,$3,$3,$4,false,'Legacy partial result') RETURNING id`,
        [base,actor,startedAt,JSON.stringify(nodes)])).rows[0].id;
    }
    const replaced=await legacy([radiator],'2026-11-01T10:00:00Z');
    const effective=await legacy([fan],'2026-11-01T10:01:00Z');
    const old=(await db.query('SELECT id,nodes,started_at,finished_at FROM taxonomy.snapshot_sections ORDER BY started_at')).rows;
    assert.deepEqual(await applyMigrations(db),['0053_snapshot_continuation.sql','0054_rubric_updates.sql','0055_rubric_update_edits.sql','0056_snapshot_deletion.sql','0057_classification_refinement.sql','0058_category_publication.sql','0059_specification_directory.sql','0060_specification_deletion.sql','0061_specification_automation.sql','0062_specification_proposal_ignores.sql','0063_relations_scope.sql','0064_part_deferrals.sql','0065_research_copies.sql','0066_copy_query_plans.sql','0067_relation_replacement_direction.sql','0068_deferred_queue_scope.sql']);
    assert.deepEqual((await db.query('SELECT id,nodes,started_at,finished_at FROM taxonomy.snapshot_sections ORDER BY started_at')).rows,old);
    assert.deepEqual((await db.query('SELECT extend_partial FROM taxonomy.snapshot_sections')).rows,
      [{extend_partial:false},{extend_partial:false}]);
    assert.deepEqual((await db.query('SELECT id,nodes FROM taxonomy.snapshot_effective_sections WHERE version_id=$1',[base])).rows,
      [{id:effective,nodes:[fan]}]);
    const child=(await db.query(`INSERT INTO taxonomy.snapshots(source_id,created_by,continued_from)
      VALUES($1,$2,$3) RETURNING id`,[source,actor,base])).rows[0].id;
    await db.query(`INSERT INTO taxonomy.snapshot_inherited_sections(snapshot_id,section_id)
      SELECT $1,id FROM taxonomy.snapshot_effective_sections WHERE version_id=$2`,[child,base]);
    const appended=(await db.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,state,actor_id,
      finished_at,nodes,complete,coverage)
      VALUES($1,ARRAY['Cooling'],'mcp','completed',$2,clock_timestamp(),$3,false,'New partial result')
      RETURNING id,extend_partial`,[child,actor,JSON.stringify([pump])])).rows[0];
    assert.equal(appended.extend_partial,true);
    const nodes=(await db.query('SELECT id,nodes FROM taxonomy.snapshot_effective_sections WHERE version_id=$1',[child])).rows;
    assert.deepEqual(nodes.map(row=>row.id).sort(),[effective,appended.id].sort());
    assert.ok(!nodes.some(row=>row.id===replaced));
    assert.deepEqual(ordered(nodes.flatMap(row=>row.nodes)),ordered([fan,pump]));
    assert.deepEqual((await db.query('SELECT id,nodes FROM taxonomy.snapshot_effective_sections WHERE version_id=$1',[base])).rows,
      [{id:effective,nodes:[fan]}]);
  } finally {
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
