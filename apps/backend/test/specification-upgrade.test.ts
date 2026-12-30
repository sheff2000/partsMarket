import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { it } from 'node:test';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { valueHistory } from '../src/specifications/history.js';

it('upgrades populated 0039 without publishing, inventing missing evidence or losing clears',async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    const dir=new URL('../migrations/',import.meta.url);
    const files=(await readdir(dir)).filter(f=>/^\d{4}_.*\.sql$/.test(f) && f<'0040').sort();
    assert.equal(files.length,39);
    await db.query(`CREATE TABLE public.partsmarket_migrations(name text PRIMARY KEY,checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now())`);
    for(const name of files) {
      const sql=await readFile(new URL(name,dir),'utf8');
      await db.query('BEGIN');
      await db.query(sql);
      await db.query('INSERT INTO public.partsmarket_migrations(name,checksum) VALUES($1,$2)',
        [name,createHash('sha256').update(sql).digest('hex')]);
      await db.query('COMMIT');
    }
    await bootstrapOwner(db,{login:'synthetic',displayName:'Test',password:randomUUID()});
    const author=(await db.query('SELECT id FROM staff.users')).rows[0].id;
    const brand=(await db.query("INSERT INTO catalog.brands(name) VALUES('Test') RETURNING id")).rows[0].id;
    const part=randomUUID(),number=randomUUID();
    await db.query('BEGIN');
    await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
      VALUES($1,$2,'Test',$3,$4)`,[part,brand,number,author]);
    await db.query("INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,'0001')",[number,part,brand]);
    const source=(await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by,revision)
      VALUES($1,$2,'Test','0001','https://example.org/1','Catalog','Current page',$3,2) RETURNING id`,[part,brand,author])).rows[0].id;
    const {rows}=await db.query(`INSERT INTO specs.part_values(part_id,parameter_id,kind,state,value,brand_id,brand_name,number,updated_by,revision)
      SELECT $1,id,kind,CASE WHEN name='Длина' THEN 'unknown' ELSE 'known' END,
        CASE WHEN name='Длина' THEN NULL ELSE '42' END,$2,'Test','0001',$3,5 FROM specs.parameters
      WHERE name IN ('Высота','Ширина','Длина') RETURNING parameter_id,state`,[part,brand,author]);
    const [a,b]=rows.filter(x=>x.state==='known').map(x=>x.parameter_id);
    await db.query('INSERT INTO specs.value_sources VALUES ($1,$2,$4,1),($1,$3,$4,2)',[part,a,b,source]);
    await db.query('COMMIT');
    const values=async()=> (await db.query('SELECT * FROM specs.checked_values ORDER BY parameter_id')).rows;
    const before=await values();
    assert.deepEqual(await applyMigrations(db),['0040_specification_history.sql','0041_specification_actions.sql','0042_specification_terms.sql','0043_specification_rematch.sql','0044_fitment_automation.sql','0045_fitment_guidance.sql','0046_taxonomy_automation.sql','0047_relation_automation.sql','0048_text_automation.sql','0049_type_templates.sql','0050_supplier_import_changes.sql','0051_taxonomy_snapshots.sql','0052_rubric_draft.sql','0053_snapshot_continuation.sql','0054_rubric_updates.sql','0055_rubric_update_edits.sql','0056_snapshot_deletion.sql','0057_classification_refinement.sql','0058_category_publication.sql','0059_specification_directory.sql','0060_specification_deletion.sql','0061_specification_automation.sql','0062_specification_proposal_ignores.sql','0063_relations_scope.sql','0064_part_deferrals.sql','0065_research_copies.sql','0066_copy_query_plans.sql','0067_relation_replacement_direction.sql','0068_deferred_queue_scope.sql']);
    assert.deepEqual(await applyMigrations(db),[]);
    assert.deepEqual(await values(),before);
    assert.equal((await db.query('SELECT FROM specs.actions')).rowCount,0);
    assert.equal((await db.query('SELECT FROM specs.current_terms')).rowCount,0);
    assert.equal((await db.query('SELECT FROM specs.value_versions')).rowCount,3);
    const old=(await valueHistory(db,part,a)).versions[0];
    assert.equal(old.method,'baseline');
    assert.equal(old.revision,'5');
    assert.equal(old.sources[0].available,false);
    assert.equal(old.sources[0].findings,null);
    assert.equal((await valueHistory(db,part,b)).versions[0].sources[0].findings,'Current page');
  } finally {
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
