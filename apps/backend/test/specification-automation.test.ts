import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { it } from 'node:test';
import pg from 'pg';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { recordSources } from '../src/enrichment/drafts.js';
import { applySpecificationAction, planAction } from '../src/specifications/actions.js';
import { processSpecificationJob } from '../src/specifications/worker.js';
import { catalog, query } from '../src/storefront/catalog.js';

it('applies exact saved specification evidence, requeues vocabulary changes and protects manual decisions', {timeout:120_000}, async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let pool:pg.Pool|undefined,created=false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    const directory=new URL('../migrations/',import.meta.url);
    const files=(await readdir(directory)).filter(f=>/^\d{4}_.*\.sql$/.test(f) && f<'0061').sort();
    await db.query(`CREATE TABLE public.partsmarket_migrations(name text PRIMARY KEY,checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now())`);
    for(const name of files) {
      const sql=await readFile(new URL(name,directory),'utf8');
      await db.query('BEGIN');
      await db.query(sql);
      await db.query('INSERT INTO public.partsmarket_migrations(name,checksum) VALUES($1,$2)',
        [name,createHash('sha256').update(sql).digest('hex')]);
      await db.query('COMMIT');
    }
    await bootstrapOwner(db,{login:'synthetic',displayName:'Test',password:randomUUID()});
    const actor=(await db.query('SELECT id FROM staff.users')).rows[0].id;
    const brand=(await db.query("INSERT INTO catalog.brands(name) VALUES('Example') RETURNING id")).rows[0].id;
    const type=(await db.query("INSERT INTO taxonomy.part_types(name,created_by) VALUES('Пример',$1) RETURNING id",[actor])).rows[0].id;
    await db.query('BEGIN');
    await provisionRuntimeRole(db,process.env.APP_DB_PASSWORD!);
    await db.query('COMMIT');
    pool=new pg.Pool(runtimeDatabaseConfig(database));
    const runtime=pool;
    async function transaction<T>(fn:(c:pg.PoolClient)=>Promise<T>) {
      const c=await runtime.connect();
      try {
        await c.query('BEGIN');
        const result=await fn(c);
        await c.query('COMMIT');
        return result;
      } catch(error) {
        await c.query('ROLLBACK');
        throw error;
      } finally {c.release();}
    }
    const url='https://example.org/exact';
    type Attribute={parameter:string;value:string;unit:string;source_urls:string[];basis?:string;condition?:string};
    const claim=(parameter:string,value:string,unit='мм',extra:Partial<Attribute>={}):Attribute=>
      ({parameter,value,unit,source_urls:[url],basis:'Параметр точного артикула на странице каталога',...extra});
    let sequence=0;
    async function researched(attributes:Attribute[],method:'mcp'|'api'|'legacy'='mcp',classified=false) {
      const part=randomUUID(),numberId=randomUUID(),number='000'+(++sequence);
      return transaction(async c=>{
        await c.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
          VALUES($1,$2,'Test',$3,$4)`,[part,brand,numberId,actor]);
        await c.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',
          [numberId,part,brand,number]);
        if(classified) await c.query('INSERT INTO taxonomy.part_type_assignments(part_id,type_id,created_by) VALUES($1,$2,$3)',
          [part,type,actor]);
        const source={url,source_name:'Test',original_name:'Test',findings:number+' — '+attributes.map(a=>a.value).join(', '),
          ...(method==='legacy'?{}:{brand:'Example',number})};
        const run=(await c.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,
          status,result,finished_at,origin,import_key,prompt_version)
          VALUES($1,$2,'Example',$3,'specifications','ru',$4,$5,'completed',$6,clock_timestamp(),$7,$8,$9) RETURNING id`,
          [part,brand,number,method==='mcp'?'Codex (MCP)':'gpt-5.4-mini',actor,
            {attributes,sources:[source]},method==='mcp'?'codex_mcp':'api',
            method==='mcp'?createHash('sha256').update(part).digest('hex'):null,method==='mcp'?0:4])).rows[0].id;
        const imported={id:run,part_id:part,brand_id:brand,brand:'Example',number,started_by:actor};
        await recordSources(c,imported,[source]);
        // Reproduce the existing persisted drafts before migration 0061.
        // The current writer also knows about the later ignore dictionary.
        await c.query(`WITH candidates AS (
          SELECT f.id,f.kind,min(a->>'value') AS value FROM specs.parameters f
          JOIN jsonb_array_elements($1::jsonb) a ON a->>'parameter'=f.name AND a->>'unit'=f.unit
          WHERE NOT (a ? 'condition') AND (f.kind<>'choice' OR a->>'value'=ANY(f.options))
          GROUP BY f.id,f.kind HAVING count(DISTINCT a->>'value')=1
        ), saved AS (
          INSERT INTO specs.part_values(part_id,parameter_id,kind,state,value,brand_id,brand_name,number,updated_by,run_id)
          SELECT $2,id,kind,'known',value,$3,'Example',$4,$5,$6 FROM candidates RETURNING parameter_id
        ) INSERT INTO specs.value_sources(part_id,parameter_id,source_id,source_revision)
          SELECT $2,parameter_id,s.id,s.revision FROM saved,evidence.part_sources s
          WHERE s.part_id=$2 AND s.url=$7`,[JSON.stringify(attributes),part,brand,number,actor,run,url]);
        return {part,run};
      });
    }
    const a=await researched([claim('Высота','420'),claim('Сторона','Левая',''),
      claim('Материал','Пластик',''),claim('Кромка','33'),claim('Серия','A',''),
      claim('Новая заметка','Синтетический текст',''),claim('Мощность','2','Вт',{condition:'EU'})],'mcp',true);
    const exactApi=await researched([claim('Высота','18')],'api');
    const legacy=await researched([claim('Высота','19')],'legacy');
    const seen=await researched([claim('Высота','20')]);
    const dismissed=await researched([claim('Высота','21')]);
    const manual=await researched([claim('Высота','22')]);
    const cleared=await researched([claim('Высота','23')]);
    const conflict=await researched([claim('Высота','24'),claim('Высота','25')]);
    const unproved=await researched([claim('Высота','26','мм',{basis:undefined})],'api');
    const staged=await researched([claim('Высота','27')]);
    const stale=await researched([claim('Высота','29')]);
    await db.query('UPDATE enrichment.runs SET seen_at=clock_timestamp(),seen_by=$2 WHERE id=$1',[seen.run,actor]);
    await db.query('UPDATE enrichment.runs SET dismissed_at=clock_timestamp(),dismissed_by=$2 WHERE id=$1',[dismissed.run,actor]);
    await db.query('UPDATE specs.part_values SET value=\'28\',revision=revision+1,updated_by=$2 WHERE part_id=$1',[manual.part,actor]);
    await db.query("UPDATE specs.part_values SET state='unknown',value=NULL,revision=revision+1,updated_by=$2 WHERE part_id=$1",[cleared.part,actor]);
    await db.query("UPDATE evidence.part_sources SET findings='Corrected page',revision=revision+1 WHERE part_id=$1",[stale.part]);
    const fail=(_status:number,message?:string):never=>{throw new Error(message);};
    assert.ok((await applyMigrations(db)).includes('0061_specification_automation.sql'));
    const stageId=randomUUID();
    await transaction(async c=>{
      const selection={kind:'stage' as const,parts:[staged.part]};
      const preview=await planAction(c,selection,fail);
      await applySpecificationAction(c,{selection,command_id:stageId,token:preview.token,reason:'Manual stage'},actor,fail);
    });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM specs.part_values WHERE reviewed_at IS NOT NULL")).rows[0].n,0);
    const drain=async()=>{
      for(let i=0;i<60;i++) if(!(await processSpecificationJob(runtime))) return;
      assert.fail('Specification queue did not drain');
    };
    const context='Значение · Сторона',source='Левая';
    const phraseKey=createHash('sha256').update(JSON.stringify([null,context,source])).digest('hex');
    await db.query(`INSERT INTO content.card_translations(phrase_key,part_id,context,source,value,updated_by)
      VALUES($1,NULL,$2,$3,'Лівий бік',$4)`,[phraseKey,context,source,actor]);
    await drain();
    const locale=await transaction(c=>catalog(c,query.parse({part:a.part,lang:'uk'})));
    assert.ok(locale && 'card' in locale && locale.card);
    assert.ok(locale.card.specifications.some(s=>s.name==='Висота' && s.value==='420'));
    assert.ok(locale.card.specifications.some(s=>s.name==='Сторона' && s.value==='Лівий бік'));
    assert.deepEqual((await db.query('SELECT value,revision FROM content.card_translations WHERE phrase_key=$1',[phraseKey])).rows,
      [{value:'Лівий бік',revision:'1'}]);
    const values=async(part:string)=>(await db.query(`SELECT f.name,v.value,v.state,v.revision,v.reviewed_at IS NOT NULL AS reviewed
      FROM specs.part_values v JOIN specs.parameters f ON f.id=v.parameter_id WHERE part_id=$1 ORDER BY f.name`,[part])).rows;
    const reviewed=async(part:string)=>(await values(part)).filter(v=>v.reviewed).map(v=>[v.name,v.value]);
    const reviewStatus=async(part:string)=>(await db.query('SELECT spec_review FROM enrichment.research_progress WHERE part_id=$1',[part])).rows[0].spec_review;
    assert.equal(await reviewStatus(exactApi.part),false);
    assert.equal(await reviewStatus(a.part),true);
    for(const entry of [legacy,manual,conflict,unproved,staged,stale]) assert.equal(await reviewStatus(entry.part),true);
    for(const entry of [seen,dismissed,cleared]) assert.equal(await reviewStatus(entry.part),false);
    assert.deepEqual(await reviewed(a.part),[['Высота','420'],['Сторона','Левая']]);
    assert.deepEqual(await reviewed(exactApi.part),[['Высота','18']]);
    for(const entry of [legacy,seen,dismissed,manual,cleared,conflict,unproved,staged,stale]) assert.deepEqual(await reviewed(entry.part),[]);
    assert.equal((await values(manual.part))[0].value,'28');
    assert.equal((await values(cleared.part))[0].state,'unknown');
    const operations=await db.query(`SELECT a.kind,a.request->>'automatic' AS automatic,count(*)::int AS n
      FROM specs.actions a JOIN specs.action_items i ON i.action_id=a.id WHERE i.part_id=$1
      GROUP BY a.kind,a.request->>'automatic' ORDER BY a.kind`,[a.part]);
    assert.deepEqual(operations.rows,[{kind:'publish',automatic:'true',n:2},{kind:'stage',automatic:'true',n:2}]);
    const firstAction=(await db.query(`SELECT a.id FROM specs.actions a JOIN specs.action_items i ON i.action_id=a.id
      WHERE i.part_id=$1 AND a.kind='stage' LIMIT 1`,[a.part])).rows[0].id;
    // A type-scoped synonym and new definitions can use already saved article evidence.
    const width=(await db.query("SELECT id FROM specs.parameters WHERE name='Ширина'")).rows[0].id;
    await db.query(`INSERT INTO specs.type_terms(command_id,type_id,label,term_key,parameter_id,revision,actor_id,reason,request,result)
      VALUES($1,$2,'Кромка','кромка',$3,1,$4,'Test','{}','{}')`,[randomUUID(),type,width,actor]);
    const choice=(await db.query("INSERT INTO specs.parameters(name,kind,options,created_by) VALUES('Серия','choice','{B,C}',$1) RETURNING id",[actor])).rows[0].id;
    await db.query("INSERT INTO specs.parameters(name,kind,created_by) VALUES('Новая заметка','text',$1)",[actor]);
    await drain();
    assert.deepEqual(await reviewed(a.part),[['Высота','420'],['Сторона','Левая'],['Ширина','33']]);
    const alternate=(await db.query("INSERT INTO specs.parameters(name,kind,unit,created_by) VALUES('Другая кромка','number','мм',$1) RETURNING id",[actor])).rows[0].id;
    await db.query(`INSERT INTO specs.type_terms(command_id,type_id,label,term_key,parameter_id,revision,actor_id,reason,request,result)
      VALUES($1,$2,'Кромка','кромка',$3,2,$4,'Changed mapping','{}','{}')`,[randomUUID(),type,alternate,actor]);
    await drain();
    assert.equal((await values(a.part)).some(v=>v.name==='Другая кромка'),false);
    assert.equal((await reviewed(a.part)).find(([name])=>name==='Ширина')?.[1],'33');
    const draft=(await values(a.part)).find(v=>v.name==='Новая заметка');
    assert.equal(draft?.value,'Синтетический текст');
    assert.equal(draft?.reviewed,false);
    await db.query("UPDATE specs.parameters SET options='{A,B,C}' WHERE id=$1",[choice]);
    await drain();
    assert.deepEqual(await reviewed(a.part),[['Высота','420'],['Серия','A'],['Сторона','Левая'],['Ширина','33']]);

    // Rollback only the corresponding auto stage and keep later manual changes.
    await transaction(async c=>{
      const selection={kind:'rollback' as const,target:{scope:'stage' as const,stage_id:firstAction}};
      const preview=await planAction(c,selection,fail);
      assert.equal(preview.summary.changed,2);
      await applySpecificationAction(c,{selection,command_id:randomUUID(),token:preview.token,reason:'Withdraw auto approval'},actor,fail);
    });
    await db.query('SELECT specs.queue_parameter_parts()');
    await drain();
    assert.deepEqual(await reviewed(a.part),[['Серия','A'],['Ширина','33']]);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM specs.jobs WHERE finished_at IS NULL OR applied IS NULL`)).rows[0].n,0);
    const next=await researched([claim('Высота','44')],'mcp');
    assert.deepEqual(await reviewed(next.part),[]);
    await drain();
    assert.deepEqual(await reviewed(next.part),[['Высота','44']]);
    assert.equal(await reviewStatus(next.part),false);
    const text=await researched([claim('Материал','Сталь','')]);
    await drain();
    assert.equal(await reviewStatus(text.part),true);
    const material=(await db.query("SELECT id FROM specs.parameters WHERE name='Материал'")).rows[0].id;
    await transaction(async c=>{
      const selection={kind:'stage' as const,parts:[text.part],review_fields:[{part_id:text.part,parameter_id:material}]};
      const plan=await planAction(c,selection,fail);
      const stageId=randomUUID();
      assert.equal(plan.summary.changed,1);
      await applySpecificationAction(c,{selection,command_id:stageId,token:plan.token,reason:'Manual exact text'},actor,fail);
      const publish={kind:'publish' as const,stage_id:stageId};
      const release=await planAction(c,publish,fail);
      await applySpecificationAction(c,{selection:publish,command_id:randomUUID(),token:release.token,reason:'Publish text'},actor,fail);
    });
    await drain();
    assert.equal(await reviewStatus(text.part),false);
    assert.deepEqual(await reviewed(text.part),[['Материал','Сталь']]);
    const format=await researched([claim('Расположение','Наружное','')]);
    const oldPosition=(await db.query("INSERT INTO specs.parameters(name,kind,options,created_by) VALUES('Положение корпуса','choice','{Наружное,Внутреннее}',$1) RETURNING id",[actor])).rows[0].id;
    const newPosition=(await db.query("INSERT INTO specs.parameters(name,kind,options,created_by) VALUES('Положение детали','choice','{Наружное,Внутреннее}',$1) RETURNING id",[actor])).rows[0].id;
    const location=(await db.query("SELECT id FROM specs.parameters WHERE name='Расположение'")).rows[0].id;
    const mappingId=randomUUID();
    const mapValue=(id:string,target:string)=>db.query(`INSERT INTO specs.proposal_value_mappings(id,source_parameter_id,source_unit,
      source_value,target_parameter_id,actor_id) VALUES($1,$2,'','Наружное',$3,$4)`,[id,location,target,actor]);
    await mapValue(mappingId,oldPosition);
    await drain();
    assert.deepEqual(await reviewed(format.part),[['Положение корпуса','Наружное']]);
    await db.query('UPDATE specs.proposal_value_mappings SET revoked_at=clock_timestamp(),revoked_by=$2 WHERE id=$1',[mappingId,actor]);
    await mapValue(randomUUID(),newPosition);
    await drain();
    assert.deepEqual(await reviewed(format.part),[['Положение корпуса','Наружное']]);
    assert.equal((await values(format.part)).length,1);
    assert.equal(await reviewStatus(format.part),true);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM enrichment.runs')).rows[0].n,14);
    assert.equal(await processSpecificationJob(runtime),false);
  } finally {
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
