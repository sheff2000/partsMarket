import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import pg from 'pg';
import { insertPart } from '../src/catalog/store.js';
import { databaseConfig, createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { processClassificationJob } from '../src/taxonomy/worker.js';
import { processFitmentJob } from '../src/fitment/worker.js';
import { processSpecificationJob } from '../src/specifications/worker.js';
import { processRelationJob } from '../src/relations/worker.js';
import { processGeneratedJob } from '../src/content/generated-worker.js';
import { hashPassword } from '../src/password.js';

it('parks local automation jobs without consuming retries, then resumes them after restoration', {timeout:30000}, async () => {
  const database = `partsmarket_test_${randomUUID().replaceAll('-','')}`;
  assert.match(database,/^partsmarket_test_[0-9a-f]{32}$/);
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres');
  let created=false;
  let pool:pg.Pool|undefined;
  let c:pg.PoolClient|undefined;
  let deferring=false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    const migration=createClient(database);
    await migration.connect();
    try { await applyMigrations(migration); }
    finally { await migration.end(); }
    pool=new pg.Pool(databaseConfig(database));
    c=await pool.connect();
    const owner=(await c.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('deferred_owner','Synthetic owner',$1) RETURNING id`,[await hashPassword('synthetic-password')])).rows[0].id;
    await c.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='super_admin'",[owner]);
    const brand='Synthetic Deferred Brand',number='DEFER-WORKERS';
    const brandId=(await c.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id',[brand])).rows[0].id;
    await c.query('BEGIN');
    const part=await insertPart(c,{brand_id:brandId,number,name:'Synthetic part'},owner);
    await c.query('COMMIT');
    const runIds=new Map<string,string>();
    for(const block of ['classification','fitment','relations','specifications','text']) {
      const run=(await c.query<{id:string}>(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,
        prompt_version,status,result,finished_at) VALUES($1,$2,$3,$4,$5,'ru','gpt-5.4-mini',$6,14,'completed','{}',clock_timestamp()) RETURNING id`,
        [part,brandId,brand,number,block,owner])).rows[0]!;
      runIds.set(block,run.id);
    }
    // Ensure each dedicated queue entry exists regardless of trigger order.
    for(const [table,block] of [['taxonomy.jobs','classification'],['fitment.jobs','fitment'],['relations.jobs','relations']] as const)
      await c.query(`INSERT INTO ${table}(run_id) VALUES($1) ON CONFLICT DO NOTHING`,[runIds.get(block)]);
    for(const table of ['specs.jobs','content.generation_jobs','relations.match_jobs'])
      await c.query(`INSERT INTO ${table}(part_id) VALUES($1) ON CONFLICT DO NOTHING`,[part]);
    await c.query('BEGIN');
    deferring=true;
    await c.query('SELECT id FROM catalog.parts WHERE id=$1 FOR UPDATE',[part]);
    await c.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
      VALUES($1,clock_timestamp(),$2,'Synthetic deferral')`,[part,owner]);
    const queues=[
      {table:'taxonomy.jobs',key:'run_id',id:runIds.get('classification'),worker:processClassificationJob},
      {table:'fitment.jobs',key:'run_id',id:runIds.get('fitment'),worker:processFitmentJob},
      {table:'specs.jobs',key:'part_id',id:part,worker:processSpecificationJob},
      {table:'relations.jobs',key:'run_id',id:runIds.get('relations'),worker:processRelationJob},
      {table:'relations.match_jobs',key:'part_id',id:part,worker:processRelationJob},
      {table:'content.generation_jobs',key:'part_id',id:part,worker:processGeneratedJob},
    ];
    const status=async ({table,key,id}:typeof queues[number])=>(await c!.query(`SELECT attempts,finished_at FROM ${table} WHERE ${key}=$1`,[id])).rows[0];
    // The worker may have selected the job before the manager commits the
    // deferral. Waiting for that same part lock must not consume a retry.
    for(const queue of queues) {
      assert.equal(await queue.worker(pool),false,queue.table+' while deferral waits to commit');
      assert.deepEqual(await status(queue),{attempts:0,finished_at:null},queue.table);
    }
    await c.query('COMMIT');
    deferring=false;
    for(const queue of queues) {
      assert.deepEqual(await status(queue),{attempts:0,finished_at:null},queue.table);
      assert.equal(await queue.worker(pool),false,queue.table);
      assert.deepEqual(await status(queue),{attempts:0,finished_at:null},queue.table);
    }
    await c.query('UPDATE catalog.part_deferrals SET deferred_at=NULL,deferred_by=NULL,reason=NULL,revision=revision+1 WHERE part_id=$1',[part]);
    for(const queue of queues) assert.equal(await queue.worker(pool),true,queue.table);
    for(const queue of queues) assert.equal((await status(queue)).attempts,1,queue.table);
  } finally {
    if(deferring) await c?.query('ROLLBACK');
    c?.release();
    if(pool) await pool.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
