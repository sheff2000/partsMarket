import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import pg from 'pg';
import { applyMigrations } from '../src/db/migrations.js';
import { createClient } from '../src/db/client.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { applyClassification, planClassification } from '../src/taxonomy/automation.js';
import { applyGeneratedCopies, copyForType, generatedHistory, planGeneratedCopies, undoGeneratedCopies } from '../src/content/generated.js';
import { processGeneratedJob } from '../src/content/generated-worker.js';
import { draftText } from '../src/enrichment/drafts.js';
import { catalog, query } from '../src/storefront/catalog.js';

const fail=(status:number,message?:string):never=>{throw Object.assign(new Error(message),{status});};
type Part={id:string;number:string;source:string;url:string};

it('generates only verified descriptions in both languages, protects editorial state and preserves precise rollback',async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined;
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'Test',password:randomUUID()});
    const actor=(await db.query('SELECT id FROM staff.users')).rows[0].id;
    const codex=(await db.query(`INSERT INTO staff.users(login,display_name,password_hash,status,is_codex)
      SELECT 'partsmarket.codex','Codex (MCP)',password_hash,'disabled',true FROM staff.users WHERE id=$1 RETURNING id`,[actor])).rows[0].id;
    const brandName='Synthetic brand',typeName='Крыло переднее';
    const expected=copyForType(typeName)!;
    const brand=(await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id',[brandName])).rows[0].id;
    const type=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[typeName,actor])).rows[0].id;
    const category=(await db.query("INSERT INTO taxonomy.categories(name,created_by) VALUES('Кузов',$1) RETURNING id",[actor])).rows[0].id;
    await db.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[type,category]);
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
    let count=0;
    const makePart=async():Promise<Part>=>{
      const id=randomUUID(),numberId=randomUUID(),number=String(++count).padStart(5,'0');
      await db.query('BEGIN');
      try {
        await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
          VALUES($1,$2,'Synthetic wing',$3,$4)`,[id,brand,numberId,actor]);
        await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',[numberId,id,brand,number]);
        await db.query('COMMIT');
      } catch(error) {await db.query('ROLLBACK');throw error;}
      const url='https://example.org/part/'+number;
      const run=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version)
        VALUES($1,$2,$3,$4,'classification','ru','test',$5,11) RETURNING id`,[id,brand,brandName,number,actor])).rows[0].id;
      const page={url,source_name:'Synthetic catalog',original_name:'Front fender',findings:'Front fender for '+number,
        brand:brandName,number,origin:'catalog'};
      const s=(await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,
        original_name,findings,recorded_by,run_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,revision`,
        [id,brand,brandName,number,url,page.source_name,page.original_name,page.findings,actor,run])).rows[0];
      const result={part_type:typeName,category_paths:[['Кузов']],changes:[],uncertainty:'',basis:'Front fender for '+number,
        certainty:'confirmed',source_url:url,sources:[page],source_revisions:[{id:s.id,revision:s.revision,url}]};
      await db.query("UPDATE enrichment.runs SET status='completed',result=$2,finished_at=clock_timestamp() WHERE id=$1",[run,result]);
      const plan=await transaction(c=>planClassification(c,[id]));
      assert.equal(plan.summary.ready,1,JSON.stringify(plan.items[0]?.reasons));
      await transaction(c=>applyClassification(c,{command_id:randomUUID(),parts:[id],token:plan.token,reason:'Synthetic classification'},actor,fail));
      return {id,number,source:s.id,url};
    };
    function oldCopy(language:'ru'|'uk') {
      return language==='ru'?{name:'Черновое крыло',aliases:['Крыло для проверки'],short_description:'Черновой текст.',description:'Не утверждён.'}
        :{name:'Чернетка крила',aliases:['Крило для перевірки'],short_description:'Чернетковий текст.',description:'Не затверджено.'};
    }
    async function textPair(part:Part,origin:'api'|'codex_mcp') {
      for(const language of ['ru','uk'] as const) {
        const copy=oldCopy(language),translating=language==='uk'&&origin==='api';
        const page={url:part.url,source_name:'Synthetic catalog',original_name:'Front fender',findings:'Front fender for '+part.number,
          number:part.number,brand:brandName,origin:'catalog'};
        const result=translating?copy:{...copy,sources:[page]};
        const author=origin==='api'?actor:codex;
        await transaction(async c=>{
          const runId=(await c.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,
            origin,import_key,status,finished_at,result,input_revision,target_revision)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
              CASE WHEN $12='completed' THEN clock_timestamp() END,$13,$14,$15) RETURNING id`,
          [part.id,brand,brandName,part.number,translating?'translation':'text',language,origin==='api'?'test':'Codex (MCP)',author,
            origin==='api'?2:0,origin,origin==='api'?null:randomUUID().replaceAll('-','')+randomUUID().replaceAll('-',''),
            origin==='api'?'running':'completed',origin==='api'?null:result,translating?1:null,translating?0:null])).rows[0].id;
          assert.equal(await draftText(c,{id:runId,part_id:part.id,brand_id:brand,brand:brandName,number:part.number,started_by:author},
            copy,[part.url],language,language==='uk'?'1':null,translating),1);
          if(origin==='api') await c.query("UPDATE enrichment.runs SET status='completed',result=$2,finished_at=clock_timestamp() WHERE id=$1",[runId,result]);
        });
      }
    }
    const state=async(part:Part)=>(await db.query('SELECT revision,active FROM content.generated_copies WHERE part_id=$1',[part.id])).rows[0];
    const sourceState=async(part:Part)=>(await db.query('SELECT revision,decision FROM evidence.part_sources WHERE id=$1',[part.source])).rows[0];
    const storefront=async(part:Part,lang:'ru'|'uk')=>{
      const result=await transaction(c=>catalog(c,query.parse({part:part.id,lang})));
      assert.ok(result && 'card' in result && result.card);
      return result.card;
    };

    // The worker cannot leave a generated row or action if journaling fails.
    const auto=await makePart();
    await db.query('REVOKE INSERT ON content.copy_changes FROM partsmarket_app');
    assert.equal(await processGeneratedJob(runtime),true);
    assert.equal(await state(auto),undefined);
    assert.equal((await db.query('SELECT FROM content.copy_actions')).rowCount,0);
    assert.deepEqual((await db.query('SELECT attempts,applied FROM content.generation_jobs WHERE part_id=$1',[auto.id])).rows[0],{attempts:1,applied:null});
    await db.query('GRANT INSERT ON content.copy_changes TO partsmarket_app');
    await db.query('UPDATE content.generation_jobs SET retry_at=now() WHERE part_id=$1',[auto.id]);
    assert.equal(await processGeneratedJob(runtime),true);
    assert.deepEqual(await state(auto),{revision:'1',active:true});
    assert.equal((await transaction(c=>generatedHistory(c,auto.id))).items[0].method,'auto');
    assert.deepEqual(await sourceState(auto),{revision:'1',decision:'pending'});

    const visible=async(part:Part)=>{
      for(const lang of ['ru','uk'] as const) {
        const card=await storefront(part,lang);
        assert.deepEqual(card.copy,{name:expected[lang].name,summary:expected[lang].short_description,description:expected[lang].description});
        assert.equal(card.copyLanguage,lang);
      }
    };
    await visible(auto);
    const list=await transaction(c=>catalog(c,query.parse({q:expected.uk.name,lang:'uk'})));
    assert.ok(list && 'items' in list && list.items?.some(item=>item.id===auto.id && item.name===expected.uk.name));

    const api=await makePart(),mcp=await makePart(),manual=await makePart(),reviewed=await makePart(),clear=await makePart(),stale=await makePart();
    await textPair(api,'api');
    await textPair(mcp,'codex_mcp');
    await db.query("INSERT INTO content.part_texts(part_id,language,name,short_description,updated_by) VALUES($1,'ru','Ручной текст','Сохранён вручную',$2)",[manual.id,actor]);
    await db.query("INSERT INTO content.part_texts(part_id,language,updated_by) VALUES($1,'ru',$2)",[clear.id,actor]);
    await db.query("INSERT INTO content.part_texts(part_id,language,name,short_description,updated_by,reviewed_by,reviewed_at) VALUES($1,'ru','Название с www.example.org','Готовый текст',$2,$2,now())",[reviewed.id,actor]);
    await db.query(`UPDATE evidence.part_sources SET decision='accepted',reviewed_by=$2,reviewed_at=now(),revision=revision+1 WHERE id=$1`,[reviewed.source,actor]);
    await db.query("INSERT INTO content.text_sources(part_id,language,source_id,source_revision) VALUES($1,'ru',$2,2)",[reviewed.id,reviewed.source]);
    await db.query('UPDATE evidence.part_sources SET revision=revision+1 WHERE id=$1',[stale.source]);
    const protectedParts=[manual,reviewed,clear];
    const parts=[api,mcp,stale,...protectedParts].map(p=>p.id).sort();
    const originals=(await db.query('SELECT * FROM content.part_texts WHERE part_id=ANY($1::uuid[]) ORDER BY part_id,language',[parts])).rows;
    const plan=await transaction(c=>planGeneratedCopies(c,parts));
    assert.equal(plan.summary.ready,2,JSON.stringify(plan.items.map(i=>[i.part_id,i.reasons])));
    for(const p of protectedParts) assert.ok(plan.items.find(i=>i.part_id===p.id)?.reasons.includes('protected'));
    assert.ok(plan.items.find(i=>i.part_id===stale.id)?.reasons.includes('evidence'));
    const input={command_id:randomUUID(),parts,token:plan.token,reason:'Synthetic generated batch'};
    const applied=await transaction(c=>applyGeneratedCopies(c,input,actor,fail));
    assert.deepEqual(applied,{action_id:input.command_id,applied:2,skipped:4});
    assert.deepEqual(await transaction(c=>applyGeneratedCopies(c,input,actor,fail)),applied);
    assert.deepEqual((await db.query('SELECT * FROM content.part_texts WHERE part_id=ANY($1::uuid[]) ORDER BY part_id,language',[parts])).rows,originals);
    for(const part of [api,mcp]) {
      assert.deepEqual(await sourceState(part),{revision:'1',decision:'pending'});
      await visible(part);
    }
    for(const part of [reviewed,clear,stale,manual]) {
      assert.equal(await state(part),undefined);
      assert.equal((await storefront(part,'ru')).copy,null);
    }
    const unsafeList=await transaction(c=>catalog(c,query.parse({q:'www.example.org',lang:'ru'})));
    assert.ok(unsafeList && 'items' in unsafeList && unsafeList.items?.every(item=>item.id!==reviewed.id));

    await db.query("UPDATE content.part_texts SET name='Поздняя ручная правка',revision=revision+1 WHERE part_id=$1 AND language='ru'",[mcp.id]);
    assert.equal((await storefront(mcp,'ru')).copy,null);
    await db.query('UPDATE evidence.part_sources SET revision=revision+1 WHERE id=$1',[auto.source]);
    assert.equal((await storefront(auto,'ru')).copy,null);
    assert.equal((await storefront(auto,'uk')).copy,null);
    const invalidated=await transaction(c=>planGeneratedCopies(c,[auto.id]));
    assert.equal(invalidated.summary.review,1);
    assert.ok(invalidated.items[0]?.reasons.includes('generated_stale'));
    const undo={command_id:randomUUID(),action_id:applied.action_id,reason:'Synthetic rollback'};
    const restored=await transaction(c=>undoGeneratedCopies(c,undo,actor,fail));
    assert.deepEqual(restored,{action_id:undo.command_id,restored:1,skipped:1});
    assert.deepEqual(await transaction(c=>undoGeneratedCopies(c,undo,actor,fail)),restored);
    assert.deepEqual(await state(api),{revision:'2',active:false});
    assert.deepEqual(await state(mcp),{revision:'1',active:true});
    assert.equal((await storefront(api,'uk')).copy,null);
    assert.equal((await db.query("SELECT name FROM content.part_texts WHERE part_id=$1 AND language='ru'",[mcp.id])).rows[0].name,'Поздняя ручная правка');
    assert.ok((await transaction(c=>planGeneratedCopies(c,[api.id]))).items[0]?.reasons.includes('rolled_back'));

    const drift=await makePart();
    const before=await transaction(c=>planGeneratedCopies(c,[drift.id]));
    assert.equal(before.summary.ready,1);
    const appliedDrift=await transaction(c=>applyGeneratedCopies(c,{command_id:randomUUID(),parts:[drift.id],token:before.token,reason:'Synthetic type drift'},actor,fail));
    assert.equal(appliedDrift.applied,1);
    await visible(drift);
    await db.query('UPDATE taxonomy.part_types SET name=$2 WHERE id=$1',[type,'Крыло переднее (edited type)']);
    assert.equal((await storefront(drift,'ru')).copy,null);
    const hidden=await transaction(c=>catalog(c,query.parse({q:expected.uk.name,lang:'uk'})));
    assert.ok(hidden && 'items' in hidden && hidden.items?.every(item=>item.id!==drift.id));
  } finally {
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
