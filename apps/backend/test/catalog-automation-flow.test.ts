import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { it } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { card } from '../src/mcp/read.js';
import { save } from '../src/mcp/save.js';
import { inputs } from '../src/mcp/contract.js';
import { processClassificationJob } from '../src/taxonomy/worker.js';
import { processFitmentJob } from '../src/fitment/worker.js';
import { processRelationJob } from '../src/relations/worker.js';
import { processGeneratedJob } from '../src/content/generated-worker.js';
import { catalog, query } from '../src/storefront/catalog.js';
import { radiatorTemplate, seedTypeTemplate } from './type-template-fixture.js';

type Json=Record<string,any>;

it('fills a catalog card across all research blocks, publishes verified facts and rolls back descriptions independently', {timeout:120_000}, async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,server:Server|undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    await applyMigrations(db);
    await db.query('BEGIN');
    try {
      await provisionRuntimeRole(db,process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch(error) {
      await db.query('ROLLBACK');
      throw error;
    }
    pool=new pg.Pool(runtimeDatabaseConfig(database));
    const runtime=pool;
    const password=randomUUID();
    await bootstrapOwner(db,{login:'synthetic',displayName:'Synthetic manager',password});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic'")).rows[0].id;
    const brand='Synthetic Radiator Works',number='19010-2023-A01',typeName='Радиатор охлаждения двигателя';
    const category=(await db.query("INSERT INTO taxonomy.categories(name,created_by) VALUES('Радиаторы',$1) RETURNING id",[actor])).rows[0].id;
    const type=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[typeName,actor])).rows[0].id;
    await db.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[type,category]);
    await seedTypeTemplate(db,type,typeName,actor,radiatorTemplate);

    server=(await createApp(runtime)).listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address && typeof address!=='string');
    const origin=`http://127.0.0.1:${address.port}`;
    const cookies=new Map<string,string>();
    let csrf='';
    const request=async(path:string,body?:Json)=>{
      const headers:Record<string,string>={cookie:[...cookies].map(([k,v])=>`${k}=${v}`).join('; ')};
      if(body) Object.assign(headers,{origin,'content-type':'application/json','x-csrf-token':csrf});
      const response=await fetch(origin+path,{method:body?'POST':'GET',headers,
        body:body?JSON.stringify(body):undefined});
      for(const cookie of response.headers.getSetCookie()) {
        const pair=cookie.split(';')[0]!,i=pair.indexOf('=');
        cookies.set(pair.slice(0,i),pair.slice(i+1));
      }
      const text=await response.text();
      assert.equal(response.status,200,text);
      return JSON.parse(text) as Json;
    };
    csrf=(await request('/api/auth/csrf')).csrfToken;
    await request('/api/auth/login',{login:'synthetic',password});
    const {brand:partBrand}=await request('/api/catalog/brands',{name:brand});
    const {part}=await request('/api/catalog/parts',{brand_id:partBrand.id,number,name:typeName,variants:[]});
    const partId=part.id as string;

    const transaction=async<T>(fn:(c:pg.PoolClient)=>Promise<T>)=>{
      const c=await runtime.connect();
      try {
        await c.query('BEGIN');
        const value=await fn(c);
        await c.query('COMMIT');
        return value;
      } catch(error) {
        await c.query('ROLLBACK');
        throw error;
      } finally {c.release();}
    };
    const url='https://catalog.example/rad-00001';
    const findings=number+': engine cooling radiator. Height 420 mm. Example Motors Atlas model year 2021. OE 000-987. Cooling schematic position 03A. PRIVATE-FINDINGS';
    const source={url,source_name:'Synthetic catalog',original_name:'Engine cooling radiator',brand,number,
      origin:'catalog',accessed_on:'2025-01-01',findings};
    const read=()=>transaction(c=>card(c,partId,true));
    const submit=async(block:string,payload:Json)=>{
      const current=await read();
      const input=inputs.save_research_draft.parse({part_id:partId,brand,number,
        part_revision:current.part_revision,brand_revision:current.brand_revision,snapshot:current.snapshot,
        block,sources:[source],unknown:[],...payload});
      const result=await transaction(c=>save(c,input));
      assert.deepEqual(await transaction(c=>save(c,input)),{...result,repeated:true});
      return result;
    };
    const draftRU={language:'ru',name:'Радиатор',aliases:[],short_description:'Радиатор системы охлаждения.',description:'Черновик описания.'};
    const draftUK={language:'uk',name:'Радіатор',aliases:[],short_description:'Радіатор системи охолодження.',description:'Чернетка опису.'};
    assert.equal((await submit('text',{text:draftRU})).drafted,1);
    assert.equal((await submit('text',{text:draftUK})).drafted,1);
    assert.equal((await submit('classification',{classification:{part_type:typeName,category_paths:[['Радиаторы']],
      basis:'Точная позиция каталога обозначена как радиатор охлаждения двигателя.',source_url:url,certainty:'confirmed'}})).drafted,1);
    assert.deepEqual((await submit('specifications',{attributes:[{parameter:'Высота',unit:'мм',value:'420',
      source_urls:[url],basis:'Размер из таблицы производителя.'}]})).drafted,['Высота']);
    assert.equal((await submit('fitment',{vehicles:[{make:'Example Motors',model:'Atlas',year_from:'2021',year_to:'2021',
      engine:'ABC',source_url:url,verdict:'fits',note:'',basis:'Каталог применяемости по номеру '+number+': модельный год 2021.',
      year_basis:'listed',checks:[],restriction:''}]})).drafted,1);
    assert.equal((await submit('relations',{relations:[{kind:'original',brand:'Example Motors',number:'000-987',name:'Радиатор',
      reason:'Каталог прямо указывает OE 000-987 для точного номера.',conditions:'',quantity:'',source_url:url,
      certainty:'confirmed',basis_kind:'oe_cross'}]})).drafted,1);
    assert.equal((await submit('media',{materials:[{kind:'diagram',source_url:url,caption:'Схема охлаждения',group_name:'Cooling',
      title:'Engine radiator',code:'C1',configuration:'ABC',callout:'03A'}]})).drafted,1);

    const storefront=async(lang:'ru'|'uk')=>{
      const result=await transaction(c=>catalog(c,query.parse({part:partId,lang})));
      assert.ok(result && 'card' in result && result.card);
      return result.card;
    };
    const initial=await storefront('ru');
    assert.equal(initial.copy,null);
    assert.deepEqual(initial.specifications,[]);
    assert.deepEqual(initial.fitment,[]);
    assert.deepEqual(initial.relations,[]);
    assert.deepEqual(initial.media,[]);

    const drain=async(worker:(pool:pg.Pool)=>Promise<boolean>)=>{
      for(let i=0;i<20;i++) if(!await worker(runtime)) return;
      assert.fail('Synthetic worker queue failed to drain');
    };
    await drain(processClassificationJob);
    await drain(processFitmentJob);
    await drain(processRelationJob);
    const classified=await read();
    assert.equal(classified.type_id,type);
    assert.deepEqual(classified.categories,[category]);
    assert.equal(classified.fitment[0]?.decision,'confirmed');
    assert.equal(classified.relations[0]?.decision,'confirmed');

    const scheme=await request('/api/media/schemes/preview',{parts:[partId]});
    assert.equal(scheme.summary.candidates,1);
    assert.equal(scheme.groups[0].positions[0].callout,'03A');
    assert.equal(scheme.items[0].rights,'unknown');
    assert.equal(scheme.items[0].decision,'pending');

    const specAction=async(selection:Json)=>{
      const path='/api/specifications/actions/';
      const preview=await request(path+'preview',selection);
      const body={selection,token:preview.token,command_id:randomUUID(),reason:'Synthetic workflow'};
      const result=await request(path+'apply',body);
      assert.deepEqual(await request(path+'apply',body),result);
      return {preview,result};
    };
    const staged=await specAction({kind:'stage',parts:[partId]});
    assert.equal(staged.preview.summary.exact,1);
    assert.deepEqual((await storefront('ru')).specifications,[]);
    const published=await specAction({kind:'publish',stage_id:staged.result.command_id});
    assert.equal(published.preview.summary.shown,1);

    await drain(processGeneratedJob);
    const ready=await read();
    assert.equal(ready.generated?.active,true);
    assert.equal(ready.texts.length,2);
    assert.ok(ready.texts.every((t:Json)=>!t.reviewed));
    assert.equal(ready.texts.find((t:Json)=>t.language==='ru')?.description,draftRU.description);
    assert.equal(ready.texts.find((t:Json)=>t.language==='uk')?.description,draftUK.description);
    // Evidence shared by all six blocks remains pending, with no incidental
    // revision changes or source acceptance during automatic publication.
    assert.deepEqual((await db.query('SELECT decision,revision FROM evidence.part_sources WHERE part_id=$1',[partId])).rows,
      [{decision:'pending',revision:'1'}]);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM catalog.parts')).rows[0].n,1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM enrichment.runs WHERE part_id=$1 AND origin=\'codex_mcp\' AND usage IS NULL AND dispatched_at IS NULL',[partId])).rows[0].n,7);

    for(const lang of ['ru','uk'] as const) {
      const visible=await storefront(lang);
      assert.equal(visible.copyLanguage,lang);
      assert.match(visible.copy?.description??'',lang==='ru'?/Назначение[\s\S]*Перед заказом[\s\S]*VIN/:/Призначення[\s\S]*Перед замовленням[\s\S]*VIN/);
      assert.equal(visible.specifications[0]?.value,'420');
      assert.equal(visible.fitment[0]?.year_from,2021);
      assert.equal(visible.fitment[0]?.year_to,2021);
      assert.match(visible.fitment[0]?.compatibility??'',/ABC/);
      assert.equal(visible.relations[0]?.kind,'original');
      assert.equal(visible.relations[0]?.number,'000-987');
      assert.equal(visible.relations[0]?.part_id,null);
      assert.deepEqual(visible.media,[]);
      assert.doesNotMatch(JSON.stringify(visible),/https?:|PRIVATE-FINDINGS|source_id|run_id|reviewed_by|Черновик|Чернетка/);
    }

    const history=(await request('/api/content/actions?part_id='+partId)).items;
    assert.equal(history.length,1);
    assert.equal(history[0].method,'auto');
    const undo={command_id:randomUUID(),reason:'Withdraw only generated descriptions',action_id:history[0].id};
    const restored=await request('/api/content/actions/rollback',undo);
    assert.equal(restored.restored,1);
    assert.deepEqual(await request('/api/content/actions/rollback',undo),restored);
    for(const lang of ['ru','uk'] as const) {
      const after=await storefront(lang);
      assert.equal(after.copy,null);
      assert.equal(after.specifications[0]?.value,'420');
      assert.equal(after.fitment[0]?.year_from,2021);
      assert.equal(after.relations[0]?.number,'000-987');
      assert.deepEqual(after.media,[]);
    }
    assert.equal((await read()).generated?.active,false);
    assert.equal((await read()).texts.length,2);
  } finally {
    if(server) await new Promise<void>((resolve,reject)=>server!.close(error=>error?reject(error):resolve()));
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
