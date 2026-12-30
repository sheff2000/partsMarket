import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import pg from 'pg';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { saveRelations } from '../src/relations/claims.js';
import { applyRelationBacklog, processRelationJob } from '../src/relations/worker.js';
import { catalog, query } from '../src/storefront/catalog.js';

it('re-evaluates old completed queue jobs with current exact scopes without changing saved evidence or previous decisions', {timeout:120_000},async()=>{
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'Test',password:randomUUID()});
    const actor=(await db.query('SELECT id FROM staff.users')).rows[0].id;
    const brand=(await db.query("INSERT INTO catalog.brands(name) VALUES('Honda') RETURNING id")).rows[0].id;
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
    const legacy='FR-V 2009 SE-S 17SJD501 Europe';
    const scope={model:'FR-V',year:'2009',configuration:'SE-S',market:'Europe',catalog_code:'17SJD501'};
    const otherScope={...scope,year:'2010',catalog_code:'17SJD502'};
    const url='https://catalog.example/synthetic';
    const target='00123-ABC-004';
    let sequence=0;
    async function research(context:'legacy'|'structured'|'unproved') {
      const part=randomUUID(),numberId=randomUUID(),number='000'+(++sequence),run=randomUUID();
      const findings=context==='unproved'?'FR-V 2009, рядом артикул '+target:
        'На схеме FR-V 2009 SE-S 17SJD501, Европа, и на схеме FR-V 2010 SE-S 17SJD502, Европа, позиции включают '+target;
      const page={url,brand:'Honda',number,origin:'catalog',source_name:'Synthetic catalog',original_name:'Part',findings};
      const rows=(context==='structured'?[scope,otherScope]:[undefined]).map(scope=>({
        kind:'same_assembly' as const,brand:'Honda',number:target,name:'Synthetic component',
        reason:findings,conditions:context==='legacy'||context==='unproved'?legacy:'',quantity:'',
        certainty:'confirmed' as const,basis_kind:'same_scheme' as const,source_url:url,
        ...(scope?{scope}:{}),
      }));
      await transaction(async c=>{
        await c.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
          VALUES($1,$2,'Part',$3,$4)`,[part,brand,numberId,actor]);
        await c.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',
          [numberId,part,brand,number]);
        await c.query(`INSERT INTO enrichment.runs(id,part_id,brand_id,brand,number,block,language,model,
          started_by,prompt_version,status,finished_at,result) VALUES($1,$2,$3,'Honda',$4,'relations','ru','Test',$5,
          $6,'completed',clock_timestamp(),$7)`,[run,part,brand,number,actor,context==='structured'?16:12,{sources:[page],relations:rows}]);
        await c.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,original_name,
          findings,recorded_by,run_id) VALUES($1,$2,'Honda',$3,$4,'Synthetic catalog','Part',$5,$6,$7)`,
          [part,brand,number,url,findings,actor,run]);
        assert.equal((await saveRelations(c,{id:run,part_id:part,brand_id:brand,brand:'Honda',number,started_by:actor},rows)).drafted,rows.length);
      });
      return {part,run,number};
    }
    const exact=await research('legacy'),uncertain=await research('unproved'),edited=await research('legacy'),old=await research('legacy');
    await db.query("UPDATE relations.claims SET reason='Manager changed',revision=revision+1 WHERE run_id=$1",[edited.run]);
    await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,
      status,finished_at,error) VALUES($1,$2,'Honda',$3,'relations','ru','Test',$4,12,'failed',clock_timestamp(),'Test')`,
      [old.part,brand,old.number,actor]);
    // Simulate the still-live v2 server finishing these jobs before the
    // upgraded worker sees them.
    await db.query("UPDATE relations.jobs SET attempts=1,finished_at=clock_timestamp(),applied=0,evaluated_rule='relations-v2'");
    const state=async(run:string)=>(await db.query(`SELECT decision,revision,conditions,guidance
      FROM relations.claims WHERE run_id=$1 ORDER BY id`,[run])).rows;
    const originalRun=(await db.query('SELECT result FROM enrichment.runs WHERE id=$1',[exact.run])).rows[0].result;
    const before=await state(exact.run);
    const result=await applyRelationBacklog(runtime);
    assert.deepEqual(result,{runs:2,applied:1,failed:[]});
    const after=await state(exact.run);
    assert.equal(after[0].decision,'confirmed');
    assert.equal(after[0].conditions,legacy);
    assert.deepEqual(after[0].guidance,before[0].guidance);
    assert.deepEqual((await db.query('SELECT result FROM enrichment.runs WHERE id=$1',[exact.run])).rows[0].result,originalRun);
    for(const item of [uncertain,edited,old]) assert.equal((await state(item.run))[0].decision,'pending');
    assert.equal((await db.query('SELECT evaluated_rule FROM relations.jobs WHERE run_id=$1',[exact.run])).rows[0].evaluated_rule,'relations-v3');
    // A confirmed claim from an older assessment must not be rewritten.
    await db.query("UPDATE relations.jobs SET evaluated_rule='relations-v2' WHERE run_id=$1",[exact.run]);
    assert.equal((await applyRelationBacklog(runtime)).applied,0);
    assert.deepEqual(await state(exact.run),after);
    assert.equal((await db.query('SELECT evaluated_rule FROM relations.jobs WHERE run_id=$1',[exact.run])).rows[0].evaluated_rule,'relations-v2');

    const structured=await research('structured');
    const scopeRows=await state(structured.run);
    assert.deepEqual(new Set(scopeRows.map(row=>row.guidance.scope.catalog_code)),new Set(['17SJD501','17SJD502']));
    await db.query("UPDATE relations.jobs SET finished_at=clock_timestamp(),attempts=1,applied=0,evaluated_rule='relations-v2' WHERE run_id=$1",[structured.run]);
    for(let i=0;i<25;i++) {
      if(!await processRelationJob(runtime)) break;
      assert.ok(i<24,'Queue failed to drain');
    }
    assert.ok((await state(structured.run)).every(row=>row.decision==='confirmed' && row.revision==='2' && row.conditions===''));
    assert.equal((await db.query('SELECT evaluated_rule FROM relations.jobs WHERE run_id=$1',[structured.run])).rows[0].evaluated_rule,'relations-v3');
    for(const lang of ['ru','uk'] as const) {
      const result=await transaction(c=>catalog(c,query.parse({part:structured.part,lang})));
      assert.ok(result && 'card' in result && result.card);
      assert.equal(result.card.relations.length,2);
      assert.ok(result.card.relations.some(r=>r.conditions.includes('17SJD501') && r.conditions.includes('2009')));
      assert.ok(result.card.relations.some(r=>r.conditions.includes('17SJD502') && r.conditions.includes('2010')));
      assert.ok(result.card.relations.every(r=>r.conditions.includes('VIN')));
    }
  } finally {
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
