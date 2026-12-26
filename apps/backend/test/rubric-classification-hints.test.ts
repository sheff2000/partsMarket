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
import { processClassificationJob } from '../src/taxonomy/worker.js';
import type { CompactPathTree } from '../src/taxonomy/snapshots/compact-paths.js';
import { publicReferences } from '../src/taxonomy/snapshots/references.js';
import { loadRubricHints,rubricPrompt } from '../src/taxonomy/snapshots/rubric-hints.js';

type Json = Record<string, any>;
const ownPath=['Система охлаждения','Радиаторы и их компоненты'];
const ukPath=['Система охолодження','Радіатори та їхні компоненти'];
const externalPath=['Cooling','Radiators'];
const externalRubric={path:externalPath,ru_path:['Охлаждение','Радиаторы'],source_url:'https://rubric.example.org/catalog/radiators'};
const type='Радиатор охлаждения двигателя';
const proposedPaths=[['Охлаждение','Радиаторы']];

function samePath(a:string[],b:string[]) {
  return JSON.stringify(a)===JSON.stringify(b);
}

function fullPaths(tree:CompactPathTree,parent:string[]=[]):string[][] {
  return tree.flatMap(node=>{
    if(typeof node==='string') return [[...parent,node]];
    const [name,children,observed]=node,path=[...parent,name];
    return [...(observed===false?[]:[path]),...fullPaths(children,path)];
  });
}

it('keeps external path terminology and snapshot completeness in a compact provider request',()=>{
  const reference={...externalRubric,source_name:'Synthetic navigation',snapshot_date:'2025-01-01',
    snapshot_id:randomUUID(),section_id:randomUUID(),complete:false,coverage:'Only observed paths'};
  assert.deepEqual(publicReferences([reference]),[{source_name:reference.source_name,snapshot_date:reference.snapshot_date,
    path:reference.path,ru_path:reference.ru_path,complete:false}]);
});

function ownHint(rows:Json[]) {
  return rows.find(row=>samePath(row.path,ownPath));
}

function proposal(brand:string,number:string) {
  const source_url='https://parts.example.org/catalog/'+number;
  if(number==='X004') return {part_type:'Термостат',category_paths:[['Охлаждение','Термостаты']],certainty:'confirmed',
    basis:'По точному номеру в каталоге указан термостат.',source_url,uncertainty:'',changes:[],sources:[{url:source_url,
      source_name:'Synthetic parts catalog',original_name:'Thermostat',findings:'Термостат по точному номеру '+number+'.',brand,number,origin:'catalog'}]};
  const extra:Record<string,{type:string;paths:string[][];original:string}>={
    X006:{type:'Крышка термостата',paths:[['Система охлаждения','Термостаты и комплектующие']],original:'Thermostat cover'},
    X007:{type:'Радиатор охлаждения инвертора',paths:[['Охлаждение','Радиаторы инвертора']],original:'Inverter radiator'},
    X008:{type:'Датчик уровня топлива',paths:[['Топливная система','Датчики уровня']],original:'Fuel level sensor'},
    X009:{type:'Датчик уровня топлива',paths:[['Топливная система','Датчики уровня']],original:'Fuel level sensor'},
  };
  const other=extra[number];
  if(other) return {part_type:other.type,category_paths:other.paths,certainty:'confirmed',
    basis:'По точному номеру подтверждён тип '+other.type+'.',source_url,uncertainty:'',changes:[],sources:[{
      url:source_url,source_name:'Synthetic parts catalog',original_name:other.original,findings:other.type+' по точному номеру '+number+'.',brand,number,origin:'catalog',
    }]};
  return {part_type:type,category_paths:proposedPaths,certainty:'confirmed',basis:'По точному номеру в каталоге указан радиатор охлаждения двигателя.',
    source_url,uncertainty:'',changes:[],sources:[{url:source_url,source_name:'Synthetic parts catalog',
      original_name:'Engine cooling radiator',findings:'Радиатор охлаждения двигателя по точному номеру '+number+'.',brand,number,origin:'catalog'}]};
}

it('shares the own rubric across classification channels and keeps every suggested category advisory until approval', {timeout:120_000},async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,server:Server|undefined,reader:Server|undefined,writer:Server|undefined;
  let dir:string|undefined,client:Client|undefined;
  const sent:{provider:string;input:Json;instructions:string;webSearch:boolean}[]=[];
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'Synthetic rubric manager',password});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic'")).rows[0].id;
    const credentials={read:async()=> 'synthetic-mock-key'};
    server=(await createApp(pool,{research:{credentials,anthropic:credentials,request:async(url,options)=>{
      const body=JSON.parse(String(options?.body));
      const claude=String(url).includes('anthropic');
      const input=JSON.parse(claude?body.messages[0].content:body.input);
      const instructions=claude?body.system:body.instructions;
      const webSearch=!!body.tools;
      sent.push({provider:claude?'anthropic':'openai',input,instructions,webSearch});
      if(!webSearch) {
        if(input.part_type==='Датчик уровня топлива') return new Response('',{status:503});
        const paths=input.part_type==='Термостат'?[['Система охлаждения','Термостаты и их компоненты']]:[ownPath];
        const text=JSON.stringify({category_paths:paths,certainty:'confirmed'});
        const usage={input_tokens:22,output_tokens:11};
        return claude?Response.json({stop_reason:'end_turn',usage,content:[{type:'text',text}]}):
          Response.json({status:'completed',usage,output:[{type:'message',content:[{type:'output_text',text}]}]});
      }
      const result=proposal(input.brand,input.part_number);
      const usage={input_tokens:100,output_tokens:70};
      return claude?Response.json({stop_reason:'end_turn',usage,content:[
        {type:'web_search_tool_result',content:[{type:'web_search_result',url:result.source_url}]},
        {type:'text',text:JSON.stringify(result)},
      ]}):Response.json({status:'completed',usage,output:[
        {type:'web_search_call',status:'completed',action:{sources:[{url:result.source_url}]}},
        {type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]},
      ]});
    }}})).listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const origin='http://127.0.0.1:'+address.port;
    const cookies=new Map<string,string>();
    let csrf='';
    async function request(path:string,method='GET',body?:Json,expected=200) {
      const headers:Record<string,string>={cookie:[...cookies].map(([key,value])=>key+'='+value).join('; ')};
      if(method!=='GET') Object.assign(headers,{'content-type':'application/json',origin,'x-csrf-token':csrf});
      const response=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
      for(const cookie of response.headers.getSetCookie()) {
        const pair=cookie.split(';')[0]!,index=pair.indexOf('=');
        cookies.set(pair.slice(0,index),pair.slice(index+1));
      }
      const raw=await response.text();
      assert.equal(response.status,expected,raw);
      return JSON.parse(raw) as Json;
    }
    csrf=(await request('/api/auth/csrf')).csrfToken;
    await request('/api/auth/login','POST',{login:'synthetic',password});

    // The recommended project is already populated; the live directory is empty.
    const rubricCount=Number((await db.query('SELECT count(*) AS n FROM taxonomy.rubric_draft_nodes')).rows[0].n);
    assert.ok(rubricCount>=218);
    const projectHints=await loadRubricHints(pool);
    const compact=rubricPrompt(projectHints,'X001');
    assert.equal(compact.partial,false);
    assert.deepEqual(fullPaths(compact.tree).map(path=>JSON.stringify(path)).sort(),
      projectHints.map(hint=>JSON.stringify(hint.path)).sort());
    const liveCount=async(table:'categories'|'part_types'|'part_categories')=>
      Number((await db.query(`SELECT count(*) AS n FROM taxonomy.${table}`)).rows[0].n);
    assert.equal(await liveCount('categories'),0);

    // One initial part title matches the snapshot; another is only an article number.
    const source=(await request('/api/taxonomy/snapshots/sources','POST',{name:'Synthetic navigation',url:'https://rubric.example.org/catalog'})).id;
    const snapshot=(await request('/api/taxonomy/snapshots/sources/'+source+'/versions','POST',{})).id;
    await db.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,state,actor_id,finished_at,nodes,complete,coverage)
      VALUES($1,'{}','mcp','completed',$2,clock_timestamp(),$3,true,'Synthetic confirmed rubric page')`,[snapshot,actor,JSON.stringify([externalRubric])]);
    await request('/api/taxonomy/snapshots/'+snapshot+'/activate','POST',{revision:'1'});

    const brand=(await request('/api/catalog/brands','POST',{name:'Synthetic manufacturer'})).brand;
    const createPart=async(number:string,name=number)=>(await request('/api/catalog/parts','POST',{brand_id:brand.id,number,name,variants:[]})).part;
    const first=await createPart('X001','Радиатор'),second=await createPart('X002'),third=await createPart('X003');
    const identity=(part:Json)=>({part_revision:part.revision,brand_revision:part.brand_revision});
    await db.query("UPDATE enrichment.settings SET enabled=true,daily_limit=20,model='gpt-5.4-mini'");
    const config=await request('/api/research/settings');
    const base={block:'classification',settings_revision:config.revision};

    // The individual search and bulk search both use the same advisory own vocabulary.
    const individual=await request('/api/research/parts/'+first.id,'POST',{...identity(first),...base,model:'gpt-5.4-mini'});
    const bulk=await request('/api/research/batch','POST',{...base,model:'claude-haiku-5-5',parts:[{id:second.id,...identity(second)}]});
    assert.equal(bulk.count,1);
    assert.ok(bulk.batch_id);
    async function finish(partId:string,runId:string) {
      for(let i=0;i<100;i++) {
        const data=await request('/api/research/parts/'+partId);
        const run=data.runs.find((row:Json)=>row.id===runId);
        if(run&&run.status!=='running') {
          assert.equal(run.status,'completed',run.error);
          return run;
        }
        await delay(60);
      }
      assert.fail('Synthetic classification did not complete');
    }
    const firstRun=await finish(first.id,individual.id);
    const secondRun=await finish(second.id,bulk.id);
    assert.deepEqual(sent.map(row=>row.provider).sort(),['anthropic','openai']);
    for(const {input,instructions} of sent) {
      assert.ok(fullPaths(input.taxonomy.recommended_rubric.tree).some(path=>samePath(path,ownPath)));
      assert.equal(typeof input.taxonomy.recommended_rubric.partial,'boolean');
      assert.equal(input.taxonomy.category_paths.length,0);
      if(input.part_number==='X001') {
        assert.match(input.taxonomy.external_references[0].snapshot_date,/^\d{4}-\d{2}-\d{2}$/);
        assert.deepEqual(input.taxonomy.external_references,[{source_name:'Synthetic navigation',
          snapshot_date:input.taxonomy.external_references[0].snapshot_date,path:externalPath,
          ru_path:externalRubric.ru_path,complete:true}]);
      } else assert.equal(input.taxonomy.external_references?.length??0,0);
      assert.match(instructions,/recommended_rubric/);
      assert.ok(!JSON.stringify(input).includes(snapshot));
      assert.ok(!JSON.stringify(input).includes(first.id));
    }
    for(const run of [firstRun,secondRun]) {
      const recommended=ownHint(run.result.rubric_references);
      assert.equal(recommended?.state,'proposed');
      assert.deepEqual(recommended.uk_path,ukPath);
      // The complete captured evidence is retained, including the original public URL and coverage.
      assert.equal(run.result.snapshot_context.length,run.id===firstRun.id?1:0);
      if(run.id===firstRun.id) {
        assert.equal(run.result.snapshot_context[0].source_url,externalRubric.source_url);
        assert.equal(run.result.snapshot_context[0].coverage,'Synthetic confirmed rubric page');
      }
      // Final references are re-ranked after the actual type becomes known.
      assert.equal(run.result.snapshot_references[0]?.snapshot_id,snapshot);
      assert.deepEqual(run.result.category_paths,proposedPaths);
    }

    // A manager reviewing a saved proposal sees the same current candidate paths without creating anything.
    const review=(await request('/api/taxonomy?run_id='+firstRun.id)).review;
    assert.equal(ownHint(review.recommended_paths)?.state,'proposed');
    assert.ok(review.external_references.some((row:Json)=>row.snapshot_id===snapshot));
    assert.equal(await liveCount('categories'),0);

    // A local MCP client can obtain both sets of references independently of the title of this part.
    dir=await mkdtemp('/tmp/pm-rubric-hints-');
    const socket=dir+'/test.sock';
    reader=await startBridge(pool,socket,[]);
    client=new Client({name:'partsmarket-rubric-hints-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,args:['--import','tsx','apps/backend/src/mcp/stdio.ts',socket]}));
    async function call(name:string,args:Json) {
      const result=await client!.callTool({name,arguments:args});
      const item=result.content[0];
      assert.ok(item?.type==='text');
      assert.equal(!!result.isError,false,item.text);
      return JSON.parse(item.text) as Json;
    }
    const dictionary=await call('get_catalog_dictionaries',{kind:'categories',part_id:third.id});
    assert.equal(dictionary.items.length,0);
    assert.ok(!('recommended_rubric' in dictionary.draft_vocabulary));
    assert.ok(!('external_references' in dictionary.draft_vocabulary));
    const types=await call('get_catalog_dictionaries',{kind:'types',part_id:third.id});
    assert.ok(!('recommended_rubric' in types.draft_vocabulary));
    assert.ok(!('external_references' in types.draft_vocabulary));
    const references=await call('get_taxonomy_references',{query:type});
    assert.ok(references.items.some((row:Json)=>row.snapshot_id===snapshot));
    assert.equal(references.items[0].source_url,externalRubric.source_url);
    assert.ok(!('coverage' in references.items[0]));
    const detailed=await call('get_taxonomy_references',{query:type,detail:true});
    assert.equal(detailed.items[0].coverage,'Synthetic confirmed rubric page');
    assert.equal(ownHint(references.recommended_paths)?.state,'proposed');
    assert.equal(references.recommended_paths[0]?.path.join(' / '),ownPath.join(' / '));
    assert.ok(!references.recommended_paths.some((row:Json)=>row.path.includes('Опоры двигателя')));
    writer=await startBridge(pool,socket,['--part',brand.name,'X003']);
    const card=await call('get_part',{part_id:third.id});
    assert.equal(card.writable,true);
    const evidence=proposal(brand.name,card.number);
    const saved=await call('save_research_draft',{part_id:card.part_id,brand:card.brand,number:card.number,
      part_revision:card.part_revision,brand_revision:card.brand_revision,snapshot:card.snapshot,block:'classification',unknown:[],
      sources:evidence.sources.map(source=>({...source,accessed_on:'2025-01-01'})),classification:{
        part_type:evidence.part_type,category_paths:evidence.category_paths,certainty:evidence.certainty,basis:evidence.basis,
        source_url:evidence.source_url,snapshot_references:[{snapshot_id:snapshot,path:externalPath}],
      }});
    const codexRun=(await db.query('SELECT result FROM enrichment.runs WHERE id=$1',[saved.run_id])).rows[0].result;
    assert.equal(ownHint(codexRun.rubric_references)?.state,'proposed');
    assert.equal(codexRun.snapshot_context[0].snapshot_id,snapshot);

    // Even a confirmed, exact part-specific result cannot materialize an unapproved rubric.
    for(let i=0;i<3;i++) await processClassificationJob(pool);
    assert.equal(await liveCount('categories'),0);
    assert.equal(await liveCount('part_types'),0);
    assert.equal(await liveCount('part_categories'),0);
    const parts=[first.id,second.id,third.id];
    const before=await request('/api/taxonomy/actions/preview','POST',{parts});
    assert.equal(before.summary.ready,0);
    assert.equal(before.recommendations.length,1);
    assert.deepEqual([...before.recommendations[0].part_ids].sort(),[...parts].sort());
    assert.equal(ownHint(before.recommendations[0].recommended_paths)?.state,'proposed');
    assert.ok(before.recommendations[0].external_references.some((row:Json)=>row.snapshot_id===snapshot));
    const grouped=await request('/api/taxonomy/actions/groups');
    const group=grouped.groups.find((row:Json)=>row.proposed_type===type);
    assert.equal(group.parts.length,3);
    const candidate=ownHint(group.recommended_paths);
    assert.equal(candidate?.state,'proposed');

    // Explicit manager approval creates only the chosen path and then normal repeatable assignment becomes possible.
    const groupInput={parts,rule:{proposed_type:type,type_id:null,type_name:type,
      categories:[{category_id:null,category_path:candidate.path}]}};
    const after=await request('/api/taxonomy/actions/group-preview','POST',groupInput);
    assert.equal(after.summary.ready,3);
    assert.equal(await liveCount('categories'),0);
    assert.equal(await liveCount('part_types'),0);
    assert.equal(await liveCount('part_categories'),0);
    const approved=await request('/api/taxonomy/actions/group-apply','POST',{
      ...groupInput,token:after.token,command_id:randomUUID(),reason:'Synthetic explicit group approval'});
    assert.equal(approved.applied,3);
    assert.equal(await liveCount('categories'),ownPath.length);
    assert.equal(await liveCount('part_types'),1);
    assert.equal(await liveCount('part_categories'),3);
    const updatedRefs=await call('get_taxonomy_references',{query:type});
    const existing=ownHint(updatedRefs.recommended_paths);
    assert.equal(existing?.state,'existing');
    assert.equal(existing.category_id,(await request('/api/taxonomy/parts/'+first.id)).category_ids[0]);
    assert.deepEqual(existing.uk_path,ukPath);

    // Single-card managers also confirm a selected own path explicitly; changes in the project invalidate old reviews.
    const fourth=await createPart('X004');
    const fourthSearch=await request('/api/research/parts/'+fourth.id,'POST',{...identity(fourth),...base,model:'gpt-5.4-mini'});
    const fourthRun=await finish(fourth.id,fourthSearch.id);
    assert.deepEqual(sent.slice(2).map(row=>row.webSearch),[true,false]);
    assert.ok(!('recommended_rubric' in sent[2]!.input.taxonomy));
    assert.ok(!('external_references' in sent[2]!.input.taxonomy));
    assert.ok(sent[3]!.input.taxonomy.recommended_paths.some((row:Json)=>row.path.at(-1)==='Термостаты и их компоненты'));
    assert.equal(fourthRun.result.classification_refinement,'completed');
    assert.ok(fourthRun.classification_refinement_started_at);
    assert.deepEqual(fourthRun.usage,{input_tokens:122,output_tokens:81,web_calls:1});
    assert.equal(fourthRun.result.sources.length,1);
    assert.deepEqual(fourthRun.result.category_paths,[['Система охлаждения','Термостаты и их компоненты']]);
    const firstReview=(await request('/api/taxonomy?run_id='+fourthRun.id)).review;
    const thermostat=firstReview.recommended_paths.find((row:Json)=>samePath(row.path,['Система охлаждения','Термостаты и их компоненты']));
    assert.equal(thermostat?.state,'proposed');
    const project=(await request('/api/taxonomy/snapshots/rubric')).nodes.find((row:Json)=>row.code==='cooling.thermostats');
    assert.ok(project);
    await request('/api/taxonomy/snapshots/rubric/'+project.code,'PUT',{
      revision:project.revision,ru:'Термостаты и комплектующие',uk:'Термостати та комплектуючі',
    });
    const assign=(review:Json,path:string[])=>({revision:'0',part_revision:fourth.revision,type_id:null,category_ids:[],primary_id:null,
      proposal:{review_token:review.token,run_id:fourthRun.id,brand_revision:fourth.brand_revision,type_name:'Термостат',paths:[path]}});
    await request('/api/taxonomy/parts/'+fourth.id,'PUT',assign(firstReview,thermostat.path),409);
    assert.equal(await liveCount('categories'),ownPath.length);
    const revised=(await request('/api/taxonomy?run_id='+fourthRun.id)).review;
    const current=revised.recommended_paths.find((row:Json)=>samePath(row.path,['Система охлаждения','Термостаты и комплектующие']));
    assert.equal(current?.state,'proposed');
    const assigned=await request('/api/taxonomy/parts/'+fourth.id,'PUT',assign(revised,current.path));
    assert.equal(assigned.category_ids.length,1);
    assert.equal(await liveCount('categories'),ownPath.length+1);
    assert.equal(await liveCount('part_categories'),4);
    const fourthRefs=await call('get_taxonomy_references',{query:'Термостат'});
    const finalHint=fourthRefs.recommended_paths.find((row:Json)=>samePath(row.path,current.path));
    assert.equal(finalHint?.state,'existing');
    assert.equal(finalHint.category_id,assigned.category_ids[0]);
    assert.equal(Number((await db.query('SELECT count(*) AS n FROM taxonomy.rubric_draft_nodes')).rows[0].n),rubricCount);
    assert.equal(sent.length,4);

    async function launch(number:string,model='gpt-5.4-mini') {
      const part=await createPart(number);
      const job=await request('/api/research/parts/'+part.id,'POST',{...identity(part),...base,model});
      return finish(part.id,job.id);
    }
    // A type rule or an existing category suffices without new guidance.
    const fifthRun=await launch('X005','claude-haiku-5-5');
    const sixthRun=await launch('X006');
    for(const row of sent.slice(4)) {
      assert.equal(row.webSearch,true);
      assert.ok(!('recommended_rubric' in row.input.taxonomy));
      assert.ok(!('external_references' in row.input.taxonomy));
    }
    assert.equal(sent.length,6);
    for(const run of [fifthRun,sixthRun]) {
      assert.equal(run.classification_refinement_started_at,null);
      assert.deepEqual(run.result.snapshot_context,[]);
    }
    const seventhRun=await launch('X007','claude-haiku-5-5');
    assert.equal(seventhRun.result.part_type,'Радиатор охлаждения инвертора');
    assert.equal(seventhRun.result.sources[0].original_name,'Inverter radiator');
    assert.deepEqual(seventhRun.result.category_paths,[ownPath]);
    assert.equal(seventhRun.result.classification_refinement,'completed');
    assert.deepEqual(sent.slice(6).map(row=>[row.provider,row.webSearch]),[['anthropic',true],['anthropic',false]]);
    assert.ok(sent[7]!.input.taxonomy.external_references.length>0);
    assert.ok(!JSON.stringify(sent[7]!.input).includes(snapshot));
    assert.ok(seventhRun.result.snapshot_context.some((row:Json)=>row.snapshot_id===snapshot));
    const eighthRun=await launch('X008');
    assert.equal(eighthRun.result.classification_refinement,'failed');
    assert.equal(eighthRun.result.certainty,'confirmed');
    assert.ok(eighthRun.classification_refinement_started_at);
    assert.equal(eighthRun.result.sources.length,1);
    assert.deepEqual(eighthRun.result.category_paths,[['Топливная система','Датчики уровня']]);
    assert.equal(sent.length,10);
    assert.equal((await request('/api/research/settings')).used,10);
    // The first search uses the last paid slot; preserve it without exceeding the limit.
    await db.query('UPDATE enrichment.settings SET daily_limit=11');
    const ninthRun=await launch('X009');
    assert.equal(ninthRun.result.classification_refinement,'not_reserved');
    assert.equal(ninthRun.classification_refinement_started_at,null);
    assert.deepEqual(ninthRun.result.category_paths,[['Топливная система','Датчики уровня']]);
    assert.equal(sent.length,11);
    assert.equal((await request('/api/research/settings')).used,11);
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
