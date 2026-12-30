import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { renderTypeTemplate } from '../src/content/template-copy.js';

it('migrates previously published descriptions to the accepted template dictionary without republishing them',async()=>{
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
    const files=(await readdir(dir)).filter(f=>/^\d{4}_.*\.sql$/.test(f) && f<'0049').sort();
    assert.equal(files.length,48);
    await db.query('CREATE TABLE public.partsmarket_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    for(const name of files) {
      const sql=await readFile(new URL(name,dir),'utf8');
      await db.query('BEGIN');
      await db.query(sql);
      await db.query('INSERT INTO public.partsmarket_migrations(name,checksum) VALUES($1,$2)',
        [name,createHash('sha256').update(sql).digest('hex')]);
      await db.query('COMMIT');
    }
    await bootstrapOwner(db,{login:'synthetic',displayName:'Test',password:randomUUID()});
    const actor=(await db.query('SELECT id FROM staff.users')).rows[0].id;
    const typeName='Радиатор охлаждения двигателя';
    const type=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[typeName,actor])).rows[0].id;
    const unrecognized=(await db.query("INSERT INTO taxonomy.part_types(name,created_by) VALUES('Test additional type',$1) RETURNING id",[actor])).rows[0].id;
    const brand=(await db.query("INSERT INTO catalog.brands(name) VALUES('Synthetic') RETURNING id")).rows[0].id;
    const part=randomUUID(),number=randomUUID(),action=randomUUID();
    await db.query('BEGIN');
    await db.query('INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by) VALUES($1,$2,$3,$4,$5)',
      [part,brand,typeName,number,actor]);
    await db.query("INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,'001')",[number,part,brand]);
    const identity=(await db.query(`SELECT p.revision AS part_revision,b.revision AS brand_revision
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id WHERE p.id=$1`,[part])).rows[0];
    const run=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,
      status,finished_at,result) VALUES($1,$2,'Synthetic','001','classification','ru','test',$3,11,'completed',clock_timestamp(),
      jsonb_build_object('part_type',$4::text)) RETURNING id`,[part,brand,actor,typeName])).rows[0].id;
    await db.query('INSERT INTO taxonomy.part_type_assignments(part_id,type_id,created_by,updated_at) VALUES($1,$2,$3,clock_timestamp())',[part,type,actor]);
    const source=(await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by)
      VALUES($1,$2,'Synthetic','001','https://example.org/001','Catalog','Radiator',$3) RETURNING id`,[part,brand,actor])).rows[0].id;
    const previous=renderTypeTemplate({
      ru:{name:typeName,short_description:'Радиатор для контура охлаждения двигателя.',purpose:'Отводит тепло из системы охлаждения двигателя.',features:'',checks:'Сверьте размеры, расположение патрубков и креплений.'},
      uk:{name:'Радіатор охолодження двигуна',short_description:'Радіатор для контуру охолодження двигуна.',purpose:'Відводить тепло із системи охолодження двигуна.',features:'',checks:'Звірте розміри, розташування патрубків і кріплень.'},
    });
    await db.query("INSERT INTO content.copy_actions(id,method,actor_id,rule,request,result) VALUES($1,'batch',$2,'generated-copy-v1','{}','{}')",[action,actor]);
    await db.query(`INSERT INTO content.generated_copies(part_id,action_id,type_id,type_name,type_revision,assignment_revision,
      classification_run_id,part_revision,brand_id,brand_revision,brand,number,source_id,source_revision,ru,uk,updated_by)
      VALUES($1,$2,$3,$4,1,1,$5,$11,$6,$12,'Synthetic','001',$7,1,$8,$9,$10)`,
      [part,action,type,typeName,run,brand,source,previous.ru,previous.uk,actor,identity.part_revision,identity.brand_revision]);
    await db.query('COMMIT');
    // An old worker may have finished an untouched research pair before a
    // type template was available. Migration marks it for a local reassessment.
    const oldPart=randomUUID(),oldNumber=randomUUID();
    await db.query('BEGIN');
    await db.query('INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by) VALUES($1,$2,$3,$4,$5)',
      [oldPart,brand,'Saved draft',oldNumber,actor]);
    await db.query("INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,'002')",[oldNumber,oldPart,brand]);
    for(const language of ['ru','uk']) {
      await db.query(`INSERT INTO content.part_texts(part_id,language,name,short_description,updated_by,translated_from)
        VALUES($1,$2,'Деталь','Текст',$3,$4)`,[oldPart,language,actor,language==='uk'?1:null]);
    }
    await db.query(`INSERT INTO content.generation_jobs(part_id,finished_at,applied) VALUES($1,clock_timestamp(),0)`,[oldPart]);
    await db.query('COMMIT');
    const published=async()=> (await db.query('SELECT * FROM content.published_copies WHERE part_id=$1 ORDER BY language',[part])).rows;
    const before=await published();
    assert.equal(before.length,2);
    assert.deepEqual(await applyMigrations(db),['0049_type_templates.sql','0050_supplier_import_changes.sql','0051_taxonomy_snapshots.sql','0052_rubric_draft.sql','0053_snapshot_continuation.sql','0054_rubric_updates.sql','0055_rubric_update_edits.sql','0056_snapshot_deletion.sql','0057_classification_refinement.sql','0058_category_publication.sql','0059_specification_directory.sql','0060_specification_deletion.sql','0061_specification_automation.sql','0062_specification_proposal_ignores.sql','0063_relations_scope.sql','0064_part_deferrals.sql','0065_research_copies.sql','0066_copy_query_plans.sql','0067_relation_replacement_direction.sql','0068_deferred_queue_scope.sql']);
    assert.deepEqual(await published(),before);
    const oldJob=(await db.query('SELECT finished_at IS NOT NULL AS finished,research_pending FROM content.generation_jobs WHERE part_id=$1',[oldPart])).rows[0];
    assert.deepEqual(oldJob,{finished:true,research_pending:true});

    assert.deepEqual(await applyMigrations(db),[]);
    const seeded=(await db.query('SELECT revision,approved_revision,approved FROM content.type_templates WHERE type_id=$1',[type])).rows[0];
    assert.equal(seeded.revision,'1');
    assert.equal(seeded.approved_revision,'1');
    assert.deepEqual(renderTypeTemplate(seeded.approved),previous);
    assert.equal((await db.query('SELECT FROM content.type_templates WHERE type_id=$1',[unrecognized])).rowCount,0);
    assert.deepEqual((await db.query('SELECT revision,template_revision,active FROM content.generated_copies WHERE part_id=$1',[part])).rows[0],
      {revision:'1',template_revision:'1',active:true});
  } finally {
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
