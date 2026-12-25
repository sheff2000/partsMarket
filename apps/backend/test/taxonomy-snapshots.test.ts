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
import { startBridge } from '../src/mcp/bridge.js';
import { assessClassification } from '../src/taxonomy/assessment.js';

type Json = Record<string, any>;
const endpoint='/api/taxonomy/snapshots';
const sourceUrl='https://example.org/catalog';
const radiator={path:['Cooling','Radiators'],ru_path:['Охлаждение','Радиаторы'],source_url:'https://example.org/catalog/radiators'};
const fan={path:['Cooling','Fans'],ru_path:['Охлаждение','Вентиляторы'],source_url:'https://example.org/catalog/fans'};
const pump={path:['Cooling','Pumps'],ru_path:['Охлаждение','Насосы'],source_url:'https://example.org/catalog/pumps'};

it('keeps external snapshots isolated, validates provider evidence and applies only approved category sets', {timeout:120_000},async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,server:Server|undefined,reader:Server|undefined,writer:Server|undefined,partWriter:Server|undefined;
  let dir:string|undefined,client:Client|undefined;
  const calls:{model:string;input:unknown}[]=[];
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'Synthetic operator',password});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic'")).rows[0].id;
    const credentials={read:async()=> 'synthetic-mock-key'};
    server=(await createApp(pool,{research:{credentials,anthropic:credentials,request:async(url,options)=>{
      const body=JSON.parse(String(options?.body));
      const claude=String(url).includes('anthropic');
      const input=JSON.parse(claude?body.messages[0].content:body.input);
      calls.push({model:body.model,input});
      if(input.scope[0]==='Failed branch') throw new TypeError('synthetic private transport details',{
        cause:Object.assign(new Error('synthetic private details'),{code:'ECONNRESET'}),
      });
      const output={scope:input.scope,complete:true,coverage:'Все позиции ветви просмотрены.',
        nodes:claude?[pump]:[fan,{...radiator,source_url:'https://other.example/unverified'}]};
      return claude?Response.json({stop_reason:'end_turn',content:[
        {type:'web_search_tool_result',content:[{type:'web_search_result',url:pump.source_url}]},
        {type:'text',text:JSON.stringify(output)},
      ]}):Response.json({status:'completed',output:[
        {type:'web_search_call',status:'completed',action:{sources:[{url:fan.source_url},{url:'https://other.example/unverified'}]}},
        {type:'message',content:[{type:'output_text',text:JSON.stringify(output)}]},
      ]});
    }}})).listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const origin='http://127.0.0.1:'+address.port;
    const cookies=new Map<string,string>();
    let csrf='';
    const request=async(path:string,method='GET',body?:Json,expected=200)=>{
      const headers:Record<string,string>={cookie:[...cookies].map(([k,v])=>k+'='+v).join('; ')};
      if(method!=='GET') Object.assign(headers,{'content-type':'application/json',origin,'x-csrf-token':csrf});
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
    await request(endpoint+'/sources','POST',{name:'Synthetic navigation',url:'http://127.0.0.1:8080'},400);
    const source=await request(endpoint+'/sources','POST',{name:'Synthetic navigation',url:sourceUrl});
    const first=await request(endpoint+'/sources/'+source.id+'/versions','POST',{});
    const second=await request(endpoint+'/sources/'+source.id+'/versions','POST',{});
    await request(endpoint+'/'+first.id+'/activate','POST',{revision:'1'},400);
    const prompt=await request(endpoint+'/'+first.id+'/prompt','POST',{scope:['Cooling']});
    assert.ok(prompt.prompt.includes(first.id)&&prompt.prompt.includes(sourceUrl));
    dir=await mkdtemp('/tmp/pm-snap-');
    const socket=dir+'/test.sock';
    reader=await startBridge(pool,socket,[]);
    client=new Client({name:'partsmarket-snapshot-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:['--import','tsx','apps/backend/src/mcp/stdio.ts',socket]}));
    const tools=(await client.listTools()).tools;
    assert.equal(tools.find(t=>t.name==='get_taxonomy_snapshot')?.annotations?.readOnlyHint,true);
    assert.equal(tools.find(t=>t.name==='get_taxonomy_references')?.annotations?.readOnlyHint,true);
    assert.equal(tools.find(t=>t.name==='save_taxonomy_snapshot_section')?.annotations?.readOnlyHint,false);
    async function call(name:string,args:Json,error=false) {
      const result=await client!.callTool({name,arguments:args});
      const item=result.content[0];
      assert.ok(item?.type==='text');
      assert.equal(!!result.isError,error,item.text);
      return error?{error:item.text}:JSON.parse(item.text) as Json;
    }
    const write={snapshot_id:first.id,revision:'1',scope:['Cooling'],complete:true,
      coverage:'Изучена выбранная ветвь.',nodes:[radiator]};
    const save=(payload:Json,error=false)=>call('save_taxonomy_snapshot_section',payload,error);
    assert.equal((await call('get_taxonomy_snapshot',{snapshot_id:first.id})).writable,false);
    await save(write,true);
    writer=await startBridge(pool,socket,['--snapshot',first.id]);
    assert.equal((await call('get_taxonomy_snapshot',{snapshot_id:first.id})).writable,true);
    assert.equal((await call('get_taxonomy_snapshot',{snapshot_id:second.id})).writable,false);
    await save({...write,snapshot_id:second.id},true);
    await save({...write,nodes:[radiator,radiator]},true);
    await save({...write,nodes:[{...radiator,source_url:'https://other.example/radiators'}]},true);
    await save({...write,scope:['Body']},true);
    assert.equal((await save(write)).revision,'2');
    await save(write,true);
    assert.equal((await call('get_taxonomy_references',{query:'Радиатор'})).items.length,0);
    assert.equal((await request(endpoint+'/'+first.id)).nodes.length,1);
    await request(endpoint+'/'+first.id+'/activate','POST',{revision:'2'});
    assert.equal((await call('get_taxonomy_snapshot',{snapshot_id:first.id})).writable,false);
    await save({...write,revision:'3'},true);
    const references=await call('get_taxonomy_references',{query:'Радиатор'});
    assert.equal(references.items.length,1);
    assert.equal(references.items[0].snapshot_id,first.id);
    assert.deepEqual(references.items[0].ru_path,radiator.ru_path);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.categories')).rows[0].n,0);
    const listing=await request(endpoint);
    const active=listing.sources[0].snapshots.filter((s:Json)=>s.active);
    assert.equal(active.length,1);
    assert.equal(active[0].node_count,1);
    assert.equal(active[0].max_depth,2);
    assert.equal(active[0].coverage_complete,false);
    assert.ok(active[0].captured_at);
    await request(endpoint+'/sources/'+source.id,'PUT',{revision:listing.sources[0].revision,enabled:false});
    assert.equal((await call('get_taxonomy_references',{query:'Радиатор'})).items.length,0);
    await request(endpoint+'/sources/'+source.id,'PUT',{revision:'2',enabled:true});

    // Both providers receive only the public URL, branch and already observed public paths when available.
    await db.query("UPDATE enrichment.settings SET enabled=true,daily_limit=2,model='gpt-5.4-mini'");
    const config=await request('/api/research/settings');
    const launch={scope:['Cooling'],revision:'1',settings_revision:config.revision,model:'gpt-5.4-mini'};
    await request(endpoint+'/'+second.id+'/research','POST',launch);
    async function completed(id:string) {
      for(let i=0;i<80;i++) {
        const info=await request(endpoint+'/'+id);
        if(info.sections.length&&info.sections.every((s:Json)=>s.state!=='running')) return info;
        await delay(60);
      }
      throw new Error('Synthetic research did not complete');
    }
    const openai=await completed(second.id);
    assert.deepEqual(openai.nodes,[fan]);
    assert.equal(openai.sections[0].complete,false);
    assert.equal(openai.sections[0].state,'completed');
    await request(endpoint+'/'+second.id+'/research','POST',{...launch,revision:openai.snapshot.revision,model:'claude-haiku-5-5'});
    const claude=await completed(second.id);
    assert.deepEqual(claude.nodes,[pump]);
    assert.equal(claude.sections.length,2);
    assert.equal(claude.sections.at(-1).state,'completed');
    assert.deepEqual(calls,[
      {model:'gpt-5.4-mini',input:{url:sourceUrl,scope:['Cooling']}},
      {model:'claude-haiku-5-5',input:{url:sourceUrl,scope:['Cooling'],known_tree:[['Cooling',['Fans'],false]]}},
    ]);
    assert.equal((await request('/api/research/settings')).used,2);
    await request(endpoint+'/'+second.id+'/research','POST',{...launch,revision:claude.snapshot.revision},429);

    // The manager can group confirmed part-specific evidence and explicitly choose several own paths.
    const brand=(await request('/api/catalog/brands','POST',{name:'Synthetic brand'})).brand;
    const part=(await request('/api/catalog/parts','POST',{brand_id:brand.id,number:'SYN-001',name:'Radiator',variants:[]})).part;
    const category=(await request('/api/taxonomy/categories','POST',{name:'Cooling',parent_id:null})).category;
    const page={url:'https://example.org/part/SYN-001',brand:brand.name,number:'SYN-001',origin:'catalog',
      source_name:'Synthetic catalog',original_name:'Radiator',findings:'Identifies the radiator for SYN-001.'};
    const run=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version)
      VALUES($1,$2,$3,'SYN-001','classification','ru','test',$4,11) RETURNING id`,[part.id,brand.id,brand.name,actor])).rows[0].id;
    const pin=(await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,
      original_name,findings,recorded_by,run_id) VALUES($1,$2,$3,'SYN-001',$4,$5,$6,$7,$8,$9) RETURNING id,revision`,
      [part.id,brand.id,brand.name,page.url,page.source_name,page.original_name,page.findings,actor,run])).rows[0];
    const result={part_type:'Radiator',category_paths:[['Cooling','Radiators']],certainty:'confirmed',basis:'The catalog identifies this numbered radiator.',
      source_url:page.url,sources:[page],source_revisions:[{...pin,url:page.url}],changes:[]};
    await db.query("UPDATE enrichment.runs SET result=$2,status='completed',finished_at=clock_timestamp() WHERE id=$1",[run,result]);
    const grouped=await pool.connect();
    try {
      const before=await assessClassification(grouped,part.id);
      assert.equal(before.outcome,'review');
      assert.ok(before.reasons.includes('missing_type'));
    } finally {grouped.release();}
    const report=await request('/api/taxonomy/actions/groups');
    const group=report.groups.find((g:Json)=>g.proposed_type==='Radiator');
    assert.equal(group.references[0].snapshot_id,first.id);
    const rule=await request('/api/taxonomy/actions/group-rule','POST',{
      proposed_type:'Radiator',type_id:null,type_name:'Radiator',
      categories:[{category_id:category.id},{category_id:null,category_path:['Cooling','Radiators']}],
    });
    assert.equal(rule.category_ids.length,2);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.part_categories')).rows[0].n,0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.type_category_rules')).rows[0].n,1);
    const assessed=await pool.connect();
    try {
      const current=await assessClassification(assessed,part.id);
      assert.equal(current.outcome,'ready');
      assert.deepEqual([...current.category_ids].sort(),[...rule.category_ids].sort());
      assert.equal(current.primary_id,null);
      await db.query('UPDATE evidence.part_sources SET revision=revision+1 WHERE id=$1',[pin.id]);
      const stale=await assessClassification(assessed,part.id);
      assert.equal(stale.outcome,'review');
      assert.ok(stale.reasons.includes('evidence'));
    } finally {assessed.release();}
    await request(endpoint+'/'+second.id+'/activate','POST',{revision:claude.snapshot.revision});
    const final=await request(endpoint);
    assert.equal(final.sources[0].snapshots.filter((s:Json)=>s.active).length,1);
    assert.equal(final.sources[0].snapshots.find((s:Json)=>s.active).id,second.id);
    assert.equal((await call('get_taxonomy_references',{query:'Радиатор'})).items.length,0);
    assert.equal((await call('get_taxonomy_references',{query:'Насос'})).items[0].snapshot_id,second.id);
    assert.deepEqual((await request(endpoint+'/'+first.id)).nodes,[radiator]);

    // Explicit references from MCP are pinned to a stored snapshot section; historical citations remain resolvable.
    const nextPart=(await request('/api/catalog/parts','POST',{brand_id:brand.id,number:'SYN-002',name:'Radiator',variants:[]})).part;
    partWriter=await startBridge(pool,socket,['--part',brand.name,'SYN-002']);
    const card=await call('get_part',{part_id:nextPart.id});
    assert.equal(card.writable,true);
    const articleUrl='https://example.org/part/SYN-002';
    const classification={part_type:'Radiator',category_paths:[['Cooling','Radiators']],certainty:'confirmed',
      basis:'The catalog identifies this numbered radiator.',source_url:articleUrl};
    const payload={part_id:card.part_id,brand:card.brand,number:card.number,part_revision:card.part_revision,
      brand_revision:card.brand_revision,snapshot:card.snapshot,block:'classification',unknown:[],
      sources:[{...page,url:articleUrl,number:'SYN-002',findings:'Identifies SYN-002 as a radiator.',accessed_on:'2025-01-01'}]};
    await call('save_research_draft',{...payload,classification:{...classification,
      snapshot_references:[{snapshot_id:first.id,path:['Cooling','Invented']}]}},true);
    const saved=await call('save_research_draft',{...payload,classification:{...classification,
      snapshot_references:[{snapshot_id:first.id,path:radiator.path}]}});
    const evidence=(await db.query('SELECT result FROM enrichment.runs WHERE id=$1',[saved.run_id])).rows[0].result;
    assert.equal(evidence.snapshot_context[0].snapshot_id,first.id);
    assert.equal(evidence.snapshot_context[0].section_id,references.items[0].section_id);
    assert.equal(evidence.sources[0].url,articleUrl);

    // An asynchronous API failure records its safe cause without discarding previously observed paths.
    await db.query('UPDATE enrichment.settings SET daily_limit=10');
    const retryConfig=await request('/api/research/settings');
    const draft=await request(endpoint+'/'+second.id+'/continue','POST',{});
    const beforeFailure=await request(endpoint+'/'+draft.id);
    await request(endpoint+'/'+draft.id+'/research','POST',{...launch,revision:beforeFailure.snapshot.revision,
      scope:['Failed branch'],settings_revision:retryConfig.revision});
    const failure=await completed(draft.id);
    const failedSection=failure.sections.find((s:Json)=>s.state==='failed');
    assert.ok(failedSection);
    assert.match(failedSection.error,/Не удалось соединиться.*ECONNRESET/);
    assert.ok(!failedSection.error.includes('synthetic private'));
    assert.deepEqual(failure.nodes,beforeFailure.nodes);

    // Used versions require a separate confirmation; their self-contained evidence survives deletion.
    const prepared=await request(endpoint+'/rubric/updates','POST',{scope:[]});
    const history=(await db.query('SELECT context FROM taxonomy.rubric_updates WHERE id=$1',[prepared.id])).rows[0].context;
    const groupAudit=(await db.query("SELECT details FROM staff.audit_events WHERE event_code='taxonomy.group_rule.accepted' AND resource_id=$1",[rule.type_id])).rows[0].details;
    const beforeUsedQuota=(await request('/api/research/settings')).used;
    const used=await request(endpoint+'/'+first.id+'/delete-preview','POST',{});
    assert.equal(used.allowed,true);
    assert.equal(used.requires_history_confirmation,true);
    assert.equal(used.history.classifications,1);
    assert.equal(used.history.group_rules,1);
    await request(endpoint+'/'+first.id,'DELETE',{token:used.token},409);
    await request(endpoint+'/'+first.id,'DELETE',{token:used.token,confirm_history:false},409);
    await request(endpoint+'/'+first.id,'DELETE',{token:used.token,confirm_history:true});
    await request(endpoint+'/'+first.id,'GET',undefined,404);
    await call('get_taxonomy_snapshot',{snapshot_id:first.id},true);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshot_sections WHERE snapshot_id=$1',[first.id])).rows[0].n,0);
    assert.equal((await request(endpoint+'/'+second.id)).snapshot.active,true);
    const usedSource=await request(endpoint+'/sources/'+source.id+'/delete-preview','POST',{});
    assert.equal(usedSource.allowed,true);
    assert.equal(usedSource.requires_history_confirmation,true);
    assert.equal(usedSource.history.rubric_updates,1);
    await request(endpoint+'/sources/'+source.id,'DELETE',{token:usedSource.token},409);
    await request(endpoint+'/sources/'+source.id,'DELETE',{token:usedSource.token,confirm_history:true});
    assert.equal((await request(endpoint)).sources.some((item:Json)=>item.id===source.id),false);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshots WHERE source_id=$1',[source.id])).rows[0].n,0);
    assert.equal((await call('get_taxonomy_references',{query:'Насос'})).items.length,0);
    assert.deepEqual((await db.query('SELECT result FROM enrichment.runs WHERE id=$1',[saved.run_id])).rows[0].result,evidence);
    assert.deepEqual((await db.query('SELECT context FROM taxonomy.rubric_updates WHERE id=$1',[prepared.id])).rows[0].context,history);
    assert.deepEqual((await call('get_rubric_update',{update_id:prepared.id,kind:'references',detail:true})).items,history.references);
    assert.deepEqual((await db.query("SELECT details FROM staff.audit_events WHERE event_code='taxonomy.group_rule.accepted' AND resource_id=$1",[rule.type_id])).rows[0].details,groupAudit);
    assert.equal((await request('/api/research/settings')).used,beforeUsedQuota);
    assert.deepEqual((await db.query('SELECT category_id FROM taxonomy.type_categories WHERE type_id=$1 ORDER BY category_id',[rule.type_id])).rows.map(r=>r.category_id),[...rule.category_ids].sort());
    assert.equal((await db.query("SELECT details->>'history_confirmed' AS confirmed FROM staff.audit_events WHERE event_code='taxonomy.snapshot.source.deleted' AND resource_id=$1",[source.id])).rows[0].confirmed,'true');

    // An independent unused source can be deleted, including all continuations,
    // while API accounting and ordinary catalog records survive.
    const removable=await request(endpoint+'/sources','POST',{name:'Removable source',url:'https://example.net/catalog'});
    const victim=await request(endpoint+'/sources/'+removable.id+'/versions','POST',{});
    const victimEndpoint=endpoint+'/'+victim.id;
    const emptyPlan=await request(victimEndpoint+'/delete-preview','POST',{});
    assert.equal(emptyPlan.allowed,true);
    assert.equal(emptyPlan.requires_history_confirmation,false);
    const section=(await db.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,model,state,actor_id)
      VALUES($1,'{}','api','gpt-5.4-mini','running',$2) RETURNING id`,[victim.id,actor])).rows[0].id;
    await request(victimEndpoint,'DELETE',{token:emptyPlan.token},409);
    const runningPlan=await request(victimEndpoint+'/delete-preview','POST',{});
    assert.equal(runningPlan.observations.running,1);
    assert.equal(runningPlan.allowed,false);
    await request(victimEndpoint,'DELETE',{token:runningPlan.token},409);
    const unrelatedNode={path:['Electricity'],ru_path:['Электрика'],source_url:'https://example.net/catalog/electricity'};
    await db.query(`UPDATE taxonomy.snapshot_sections SET state='completed',finished_at=clock_timestamp(),nodes=$2,
      complete=true,coverage='Test coverage' WHERE id=$1`,[section,JSON.stringify([unrelatedNode])]);
    await request(victimEndpoint+'/activate','POST',{revision:'1'});
    const inflight=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,dispatched_at)
      VALUES($1,$2,$3,'SYN-001','classification','ru','test',$4,11,clock_timestamp()) RETURNING id`,
    [part.id,brand.id,brand.name,actor])).rows[0].id;
    const inflightPlan=await request(victimEndpoint+'/delete-preview','POST',{});
    assert.equal(inflightPlan.classification_running,1);
    assert.equal(inflightPlan.allowed,false);
    await db.query("UPDATE enrichment.runs SET status='failed',finished_at=clock_timestamp(),error='Test' WHERE id=$1",[inflight]);
    const child=await request(victimEndpoint+'/continue','POST',{});
    const ancestorPlan=await request(victimEndpoint+'/delete-preview','POST',{});
    assert.equal(ancestorPlan.dependencies,1);
    assert.equal(ancestorPlan.allowed,false);
    await request(victimEndpoint,'DELETE',{token:ancestorPlan.token},409);
    const childEndpoint=endpoint+'/'+child.id;
    assert.deepEqual((await request(childEndpoint)).nodes,[unrelatedNode]);
    await request(childEndpoint+'/activate','POST',{revision:'1'});
    const childPlan=await request(childEndpoint+'/delete-preview','POST',{});
    assert.equal(childPlan.allowed,true);
    assert.equal(childPlan.versions[0].active,true);
    const beforeQuota=(await request('/api/research/settings')).used;
    await request(childEndpoint,'DELETE',{token:childPlan.token});
    await request(childEndpoint,'GET',undefined,404);
    assert.deepEqual((await request(victimEndpoint)).nodes,[unrelatedNode]);
    assert.equal((await request(victimEndpoint)).snapshot.active,false);
    await request(victimEndpoint+'/continue','POST',{});
    const removableSourceEndpoint=endpoint+'/sources/'+removable.id;
    const sourcePlan=await request(removableSourceEndpoint+'/delete-preview','POST',{});
    assert.equal(sourcePlan.allowed,true);
    assert.equal(sourcePlan.versions.length,2);
    assert.equal(sourcePlan.paths,2);
    assert.equal(sourcePlan.observations.api_requests,1);
    await request(removableSourceEndpoint,'DELETE',{token:sourcePlan.token});
    assert.equal((await request(endpoint)).sources.some((item:Json)=>item.id===removable.id),false);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshot_sections WHERE id=$1',[section])).rows[0].n,0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshot_inherited_sections WHERE section_id=$1',[section])).rows[0].n,0);
    assert.equal((await request('/api/research/settings')).used,beforeQuota);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.type_category_rules')).rows[0].n,1);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM staff.audit_events WHERE event_code='taxonomy.snapshot.source.deleted' AND resource_id=$1",[removable.id])).rows[0].n,1);

  } finally {
    if(client) await client.close();
    if(partWriter) await new Promise<void>(resolve=>partWriter!.close(()=>resolve()));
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
