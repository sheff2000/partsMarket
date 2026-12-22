// Run from the project root with Node + tsx. Only synthetic data in a disposable database.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createClient } from '../apps/backend/src/db/client.ts';
import { applyMigrations } from '../apps/backend/src/db/migrations.ts';
import { catalog, query } from '../apps/backend/src/storefront/catalog.ts';
import { vehicleDirectory, vehicleMatches } from '../apps/backend/src/storefront/vehicles.ts';

const name='partsmarket_test_'+randomUUID().replaceAll('-','');
assert.notEqual(name,process.env.POSTGRES_DB);
const admin=createClient('postgres'),db=createClient(name);
let created=false;

async function explain(label,sql,args) {
  const result=await db.query('EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,args);
  const plan=result.rows[0]['QUERY PLAN'][0];
  console.log(label,{ms:plan['Execution Time'],rows:plan.Plan['Actual Rows'],tempBlocks:plan.Plan['Temp Written Blocks']});
}

async function measure(level,id,expected) {
  const scope=level==='list'?{}:{[level]:id};
  const column={make:'make_id',model:'model_id',car:'id'}[level];
  const baseline=column?
    `SELECT DISTINCT a.part_id AS id FROM fitment.active_links a
      JOIN vehicles.directory d ON d.id=a.vehicle_id WHERE d.${column}=$1`:
    `SELECT d.id FROM vehicles.directory d WHERE EXISTS (
      SELECT FROM fitment.active_links a WHERE a.vehicle_id=d.id)`;
  const args=column?[id]:[];
  const reference=await db.query(baseline,args);
  await explain(level+' baseline',baseline,args);
  const profiled={async query(sql,params){
    await explain(level+' storefront',sql,params);
    return db.query(sql,params);
  }};
  const actual=column?[...(await vehicleMatches(profiled,scope)).keys()]:(await vehicleDirectory(profiled)).map(v=>v.id);
  assert.deepEqual(actual.sort(),reference.rows.map(r=>r.id).sort());

  const input=query.parse(scope);
  const durations=[];
  for(let i=0;i<3;i++){
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const start=performance.now();
      const result=await catalog(db,input);
      durations.push(Math.round(performance.now()-start));
      assert.equal(result.total,expected);
    } finally { await db.query('ROLLBACK'); }
  }
  console.log(level,{total:expected,catalogMs:durations});
}

try {
  await admin.connect();
  await admin.query('CREATE DATABASE "'+name+'"');
  created=true;
  await db.connect();
  await applyMigrations(db);
  await db.query(`
BEGIN;
INSERT INTO staff.users(login,display_name,password_hash) VALUES('bench','Synthetic benchmark','$argon2id$'||repeat('x',60));
CREATE TEMP TABLE seeds AS SELECT i, gen_random_uuid() pid,gen_random_uuid() nid,gen_random_uuid() sid,u.id uid FROM generate_series(1,12000) i CROSS JOIN staff.users u;
INSERT INTO catalog.brands(name) VALUES ('Synthetic');
INSERT INTO catalog.parts(id,name,brand_id,primary_number_id,created_by) SELECT pid,'Synthetic part '||i,b.id,nid,uid FROM seeds CROSS JOIN catalog.brands b;
INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) SELECT nid,pid,b.id,'SKU-'||i FROM seeds CROSS JOIN catalog.brands b;
INSERT INTO evidence.part_sources(id,part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by,decision,reviewed_by,reviewed_at)
SELECT sid,pid,b.id,b.name,'SKU-'||i,'https://example.org/'||i,'Test','Synthetic',uid,'accepted',uid,now() FROM seeds CROSS JOIN catalog.brands b;
INSERT INTO content.part_texts(part_id,language,name,short_description,updated_by,reviewed_by,reviewed_at)
SELECT pid,'uk','Part '||i,'Test',uid,uid,now() FROM seeds WHERE i%10=0;
INSERT INTO content.text_sources(part_id,language,source_id,source_revision)
SELECT pid,'uk',sid,1 FROM seeds WHERE i%10=0;
SELECT vehicles.register(CASE WHEN m<5 THEN 'Honda' ELSE 'Make '||(m/5) END,CASE WHEN m=0 THEN 'Pilot' ELSE 'Model '||m END,yr,u.id)
FROM generate_series(0,19) m CROSS JOIN generate_series(2016,2025) yr CROSS JOIN staff.users u;
CREATE TEMP TABLE matches AS SELECT s.*,d.* FROM seeds s CROSS JOIN generate_series(0,1) k JOIN vehicles.directory d ON true
WHERE d.model=CASE WHEN i%20=0 THEN 'Pilot' ELSE 'Model '||(i%20) END AND d.model_year=2016+(i/20+k)%10;
INSERT INTO fitment.part_links(part_id,vehicle_id) SELECT pid,id FROM matches;
INSERT INTO fitment.claims(part_id,vehicle_id,make,model,model_year,source_id,source_revision,details,verdict,decision,updated_by)
SELECT pid,id,make,model,model_year,sid,1,'{}','fits','confirmed',uid FROM matches;
COMMIT;
ANALYZE;
SET jit=off;
  `);
  const {rows:[ids]}=await db.query(`SELECT id AS car,model_id AS model,make_id AS make
    FROM vehicles.directory WHERE model='Pilot' AND model_year=2020`);
  for(const [level,count] of Object.entries({list:12000,make:3000,model:600,car:120}))
    await measure(level,ids[level],count);
} finally {
  await db.end();
  if(created) await admin.query('DROP DATABASE "'+name+'"');
  await admin.end();
}
