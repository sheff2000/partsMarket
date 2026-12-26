import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import pg from 'pg';
import { applyMigrations } from '../src/db/migrations.js';
import { createClient } from '../src/db/client.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { applyClassification, classificationHistory, planClassification, undoClassification,
  previewGroupClassification,applyGroupClassification } from '../src/taxonomy/automation.js';
import { processClassificationJob } from '../src/taxonomy/worker.js';
import { classificationHints, dictionary, matchDraft } from '../src/enrichment/drafts.js';

const fail=(status:number,message?:string):never=>{throw Object.assign(new Error(message),{status});};

it('automates only untouched, current taxonomy proposals, retries atomic failures and preserves later edits', async()=>{
  // Never load the user's catalog. The test creates a new synthetic database.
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
    const brand=(await db.query("INSERT INTO catalog.brands(name) VALUES('Synthetic brand') RETURNING id")).rows[0].id;
    const type=(await db.query("INSERT INTO taxonomy.part_types(name,created_by) VALUES('Synthetic radiator',$1) RETURNING id",[actor])).rows[0].id;
    const root=(await db.query("INSERT INTO taxonomy.categories(name,created_by) VALUES('Cooling',$1) RETURNING id",[actor])).rows[0].id;
    const leaf=(await db.query(`INSERT INTO taxonomy.categories(name,parent_id,created_by) VALUES('Radiators',$1,$2)
      RETURNING id`,[root,actor])).rows[0].id;
    await db.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[type,leaf]);
    let count=0;
    async function makePart() {
      const id=randomUUID(),numberId=randomUUID(),number=String(++count).padStart(5,'0');
      await db.query('BEGIN');
      try {
        await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
          VALUES($1,$2,'Synthetic radiator',$3,$4)`,[id,brand,numberId,actor]);
        await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',[numberId,id,brand,number]);
        await db.query('COMMIT');
      } catch(error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return {id,number};
    }
    async function observation(part:{id:string;number:string},options:{legacy?:boolean;path?:string[];mismatch?:boolean;notes?:string;unknown?:string[]}={}) {
      const url='https://example.org/item/'+part.number;
      const page={url,brand:'Synthetic brand',number:options.mismatch?'wrong':part.number,origin:'catalog',
        source_name:'Synthetic catalog',original_name:'Radiator',findings:'This radiator is specified for the exact number.'};
      const run=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version)
        VALUES($1,$2,'Synthetic brand',$3,'classification','ru','test',$4,$5) RETURNING id`,
        [part.id,brand,part.number,actor,options.legacy?4:11])).rows[0].id;
      const inserted=await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,
        original_name,findings,recorded_by,run_id) VALUES($1,$2,'Synthetic brand',$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(part_id,url) DO NOTHING RETURNING id,revision`,
        [part.id,brand,part.number,url,page.source_name,page.original_name,page.findings,actor,run]);
      const source=inserted.rows[0]??(await db.query(
        'SELECT id,revision FROM evidence.part_sources WHERE part_id=$1 AND url=$2',[part.id,url])).rows[0];
      const result={
        part_type:'Synthetic radiator',category_paths:[options.path??['Cooling','Radiators']],changes:[],
        uncertainty:options.notes??'',unknown:options.unknown??[],
        type_anchor:{id:type,name:'Synthetic radiator',revision:'1'},
        anchors:options.path?[]:[{id:leaf,names:['Cooling','Radiators'],revision:'1'}],
        sources:[page],
        ...(!options.legacy && {basis:'The product entry identifies the radiator.',source_url:url,certainty:'confirmed',
          source_revisions:[{id:source.id,revision:source.revision,url}]}),
      };
      await db.query("UPDATE enrichment.runs SET result=$2,status='completed',finished_at=clock_timestamp() WHERE id=$1",[run,result]);
      return {run,source:source.id};
    }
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
    const assignment=async(part:string)=>(await db.query(`SELECT a.type_id,a.revision,
      ARRAY(SELECT category_id FROM taxonomy.part_categories WHERE part_id=a.part_id ORDER BY category_id) AS categories,
      (SELECT category_id FROM taxonomy.part_categories WHERE part_id=a.part_id AND is_primary) AS primary_id
      FROM taxonomy.part_type_assignments a WHERE part_id=$1`,[part])).rows[0];
    const progress=async(run:string)=>(await db.query('SELECT applied,attempts FROM taxonomy.jobs WHERE run_id=$1',[run])).rows[0];

    const automatic=await makePart(),automaticRun=await observation(automatic);
    await db.query('REVOKE INSERT ON taxonomy.changes FROM partsmarket_app');
    assert.equal(await processClassificationJob(runtime),true);
    assert.deepEqual(await progress(automaticRun.run),{applied:null,attempts:1});
    assert.equal(await assignment(automatic.id),undefined);
    assert.equal((await db.query('SELECT FROM taxonomy.actions')).rowCount,0);
    await db.query('GRANT INSERT ON taxonomy.changes TO partsmarket_app');
    await db.query('UPDATE taxonomy.jobs SET retry_at=now() WHERE run_id=$1',[automaticRun.run]);
    assert.ok((await Promise.all([processClassificationJob(runtime),processClassificationJob(runtime)])).includes(true));
    assert.deepEqual(await progress(automaticRun.run),{applied:1,attempts:2});
    assert.deepEqual(await assignment(automatic.id),{type_id:type,revision:'1',categories:[leaf],primary_id:leaf});
    assert.equal((await transaction(c=>classificationHistory(c,automatic.id))).items[0].result.applied,1);

    const superseded=await makePart(),first=await observation(superseded),latest=await observation(superseded,{legacy:true});
    assert.equal(await processClassificationJob(runtime),true);
    assert.equal(await processClassificationJob(runtime),true);
    assert.equal((await progress(first.run)).applied,0);
    assert.equal((await progress(latest.run)).applied,0);
    assert.equal(await assignment(superseded.id),undefined);

    const a=await makePart(),b=await makePart(),clear=await makePart(),stale=await makePart();
    const unknown=await makePart(),mismatch=await makePart();
    await observation(a);
    await observation(b);
    await observation(clear);
    await db.query('INSERT INTO taxonomy.part_type_assignments(part_id,type_id,created_by) VALUES($1,NULL,$2)',[clear.id,actor]);
    const outdated=await observation(stale);
    await db.query('UPDATE evidence.part_sources SET revision=revision+1 WHERE id=$1',[outdated.source]);
    await observation(unknown,{path:['Cooling','Missing leaf']});
    await observation(mismatch,{mismatch:true});
    const parts=[a,b,clear,stale,unknown,mismatch].map(p=>p.id).sort();
    const plan=await transaction(c=>planClassification(c,parts));
    assert.equal(plan.summary.ready,3);
    assert.equal(plan.summary.review,3);
    assert.deepEqual(plan.items.filter(item=>item.outcome==='ready').map(item=>item.part_id).sort(),[a.id,b.id,unknown.id].sort());
    const command={command_id:randomUUID(),parts,token:plan.token,reason:'Synthetic classified batch'};
    const applied=await transaction(c=>applyClassification(c,command,actor,fail));
    assert.deepEqual(applied,{action_id:command.command_id,applied:3,skipped:3});
    assert.deepEqual(await transaction(c=>applyClassification(c,command,actor,fail)),applied);
    assert.deepEqual(await assignment(a.id),{type_id:type,revision:'1',categories:[leaf],primary_id:leaf});
    // A later manager save has its own revision, even if the visible type
    // and categories still equal the automatically selected ones.
    await db.query('UPDATE taxonomy.part_type_assignments SET revision=revision+1 WHERE part_id=$1',[b.id]);
    const undo={command_id:randomUUID(),action_id:applied.action_id,reason:'Synthetic rollback'};
    const restored=await transaction(c=>undoClassification(c,undo,actor,fail));
    assert.deepEqual(restored,{action_id:undo.command_id,restored:2,skipped:1});
    assert.deepEqual(await transaction(c=>undoClassification(c,undo,actor,fail)),restored);
    assert.deepEqual(await assignment(a.id),{type_id:null,revision:'2',categories:[],primary_id:null});
    assert.deepEqual(await assignment(b.id),{type_id:type,revision:'2',categories:[leaf],primary_id:leaf});
    assert.equal((await assignment(clear.id)).type_id,null);
    assert.equal(await assignment(stale.id),undefined);
    assert.equal((await transaction(c=>planClassification(c,[a.id]))).summary.ready,0);

    const grouped=await makePart();
    const groupedRun=await observation(grouped);
    await db.query(`UPDATE enrichment.runs SET result=result || '{"part_type":"Synthetic cooler","type_anchor":null}'::jsonb WHERE id=$1`,[groupedRun.run]);
    const {acceptGroupRule}=await import('../src/taxonomy/group-rule.js');
    const groupInput={proposed_type:'Synthetic cooler',type_id:type,category_id:leaf};
    assert.deepEqual(await transaction(c=>acceptGroupRule(c,groupInput,actor,fail)),{type_id:type,category_id:leaf,parts:1});
    assert.equal((await transaction(c=>planClassification(c,[grouped.id]))).summary.ready,1);
    const fresh=await makePart();
    const freshRun=await observation(fresh);
    await db.query(`UPDATE enrichment.runs SET result=result || '{"part_type":"New type","type_anchor":null}'::jsonb WHERE id=$1`,[freshRun.run]);
    const newRule={proposed_type:'New type',type_id:null,type_name:'New type',category_id:null,category_path:['Cooling','New group']};
    const accepted=await transaction(c=>acceptGroupRule(c,newRule,actor,fail));
    assert.equal(accepted.parts,1);
    const reassessed=await transaction(c=>planClassification(c,[fresh.id]));
    assert.deepEqual(reassessed.items[0]?.category_ids,[accepted.category_id]);
    assert.equal(reassessed.items[0]?.type_id,accepted.type_id);
    assert.equal(reassessed.summary.ready,1);
    const separate=await makePart(),conflicting=await makePart();
    const unknownCheck='Сверить комплектность и применяемость по VIN. Права на изображения не проверены.';
    const unrelatedNote='Не установлено — '+unknownCheck;
    await observation(separate,{notes:unrelatedNote,unknown:[unknownCheck]});
    await observation(conflicting,{notes:'В каталогах встречаются два назначения детали.\n'+unrelatedNote,unknown:[unknownCheck]});
    const notesPlan=await transaction(c=>planClassification(c,[separate.id,conflicting.id]));
    assert.deepEqual(notesPlan.items.find(item=>item.part_id===separate.id)?.reasons,[]);
    assert.equal(notesPlan.items.find(item=>item.part_id===separate.id)?.outcome,'ready');
    assert.ok(notesPlan.items.find(item=>item.part_id===conflicting.id)?.reasons.includes('conflicting'));
    assert.equal(notesPlan.items.find(item=>item.part_id===conflicting.id)?.outcome,'review');

    const groupReady=await makePart(),groupReview=await makePart();
    const groupReadyRun=await observation(groupReady),groupReviewRun=await observation(groupReview);
    await db.query(`UPDATE enrichment.runs SET result=result || '{"part_type":"Combined group","type_anchor":null}'::jsonb
      WHERE id=ANY($1::uuid[])`,[[groupReadyRun.run,groupReviewRun.run]]);
    await db.query(`UPDATE enrichment.runs SET result=result || '{"certainty":"uncertain","basis":"Two sources report different functions."}'::jsonb
      WHERE id=$1`,[groupReviewRun.run]);
    const groupSelection={parts:[groupReady.id,groupReview.id],rule:{proposed_type:'Combined group',type_id:null,type_name:'Combined type',
      categories:[{category_id:null,category_path:['Cooling','Combined path A']},{category_id:null,category_path:['Cooling','Combined path B']}]}};
    const groupPreview=await transaction(c=>previewGroupClassification(c,groupSelection,actor,fail));
    assert.deepEqual(groupPreview.summary,{parts:2,ready:1,review:1,none:0});
    const reviewItem=groupPreview.items.find(item=>item.part_id===groupReview.id);
    assert.deepEqual(reviewItem?.reasons,['conflicting']);
    assert.equal(reviewItem?.review_context?.basis,'Two sources report different functions.');
    assert.equal(reviewItem?.review_context?.certainty,'uncertain');
    assert.equal((await db.query("SELECT FROM taxonomy.part_types WHERE name='Combined type'")).rowCount,0);
    assert.equal((await db.query("SELECT FROM taxonomy.categories WHERE name LIKE 'Combined path %'")).rowCount,0);
    assert.equal((await transaction(c=>previewGroupClassification(c,groupSelection,actor,fail))).token,groupPreview.token);
    const oldCommand={...groupSelection,command_id:randomUUID(),token:groupPreview.token,reason:'Combined approval'};
    await db.query("INSERT INTO taxonomy.part_types(name,created_by) VALUES('Concurrent type',$1)",[actor]);
    await assert.rejects(transaction(c=>applyGroupClassification(c,oldCommand,actor,fail)),{status:409});
    assert.equal((await db.query("SELECT FROM taxonomy.part_types WHERE name='Combined type'")).rowCount,0);
    const newPreview=await transaction(c=>previewGroupClassification(c,groupSelection,actor,fail));
    const groupCommand={...oldCommand,command_id:randomUUID(),token:newPreview.token};
    const groupApply=await transaction(c=>applyGroupClassification(c,groupCommand,actor,fail));
    assert.deepEqual(groupApply,{action_id:groupCommand.command_id,applied:1,skipped:1});
    assert.deepEqual(await transaction(c=>applyGroupClassification(c,groupCommand,actor,fail)),groupApply);
    assert.equal((await assignment(groupReady.id)).categories.length,2);
    assert.equal(await assignment(groupReview.id),undefined);
    assert.equal((await transaction(c=>classificationHistory(c,groupReady.id))).items[0].id,groupCommand.command_id);
    const ruleOnly=await makePart(),ruleOnlyRun=await observation(ruleOnly);
    await db.query(`UPDATE enrichment.runs SET result=result || '{"part_type":"Rule only","type_anchor":null,
      "certainty":"uncertain","basis":"Specific function remains uncertain."}'::jsonb WHERE id=$1`,[ruleOnlyRun.run]);
    const ruleOnlyInput={parts:[ruleOnly.id],rule:{proposed_type:'Rule only',type_id:null,type_name:'Rule only',
      categories:[{category_id:leaf}]}};
    const ruleOnlyPreview=await transaction(c=>previewGroupClassification(c,ruleOnlyInput,actor,fail));
    assert.deepEqual(ruleOnlyPreview.summary,{parts:1,ready:0,review:1,none:0});
    const ruleOnlyCommand={...ruleOnlyInput,command_id:randomUUID(),token:ruleOnlyPreview.token,reason:'Approve directory only'};
    const ruleOnlyResult=await transaction(c=>applyGroupClassification(c,ruleOnlyCommand,actor,fail));
    assert.deepEqual(ruleOnlyResult,{action_id:ruleOnlyCommand.command_id,applied:0,skipped:1});
    assert.deepEqual(await transaction(c=>applyGroupClassification(c,ruleOnlyCommand,actor,fail)),ruleOnlyResult);
    assert.equal((await db.query("SELECT FROM taxonomy.part_types WHERE name='Rule only'")).rowCount,1);
    assert.equal(await assignment(ruleOnly.id),undefined);
    assert.deepEqual((await transaction(c=>classificationHistory(c,ruleOnly.id))).items,[]);
    await assert.rejects(transaction(c=>acceptGroupRule(c,{...groupInput,category_id:root},actor,fail)),{status:409});
    const drift=await makePart();
    await observation(drift);
    const before=await transaction(c=>planClassification(c,[drift.id]));
    assert.equal(before.summary.ready,1);
    await db.query("UPDATE taxonomy.categories SET name='Renamed radiators' WHERE id=$1",[leaf]);
    await assert.rejects(transaction(c=>applyClassification(c,
      {command_id:randomUUID(),parts:[drift.id],token:before.token,reason:'Synthetic stale preview'},actor,fail)),{status:409});
    assert.equal(await assignment(drift.id),undefined);

    // A stored exact-path anchor remains current when only publication changes.
    // A type rule is deliberately absent so assessment must validate the anchor.
    const exactType=(await db.query("INSERT INTO taxonomy.part_types(name,created_by) VALUES('Publication radiator',$1) RETURNING id",[actor])).rows[0].id;
    const publicationRoot=(await db.query("INSERT INTO taxonomy.categories(name,created_by) VALUES('Publication branch',$1) RETURNING id",[actor])).rows[0].id;
    const publicationLeaf=(await db.query(`INSERT INTO taxonomy.categories(name,parent_id,created_by)
      VALUES('Exact leaf',$1,$2) RETURNING id`,[publicationRoot,actor])).rows[0].id;
    const exactPart=await makePart(),exactRun=await observation(exactPart,{path:['Publication branch','Exact leaf']});
    const stored=(await db.query('SELECT result FROM enrichment.runs WHERE id=$1',[exactRun.run])).rows[0].result;
    const anchored=matchDraft(await dictionary(runtime),{...stored,part_type:'Publication radiator'});
    assert.deepEqual(anchored.anchors,[{id:publicationLeaf,names:['Publication branch','Exact leaf'],revision:'1'}]);
    await db.query('UPDATE enrichment.runs SET result=$2 WHERE id=$1',[exactRun.run,anchored]);
    const expectReady=async()=>{
      const item=(await transaction(c=>planClassification(c,[exactPart.id]))).items[0];
      assert.equal(item?.outcome,'ready');
      assert.equal(item?.resolution,'exact');
      assert.deepEqual(item?.category_ids,[publicationLeaf]);
      assert.deepEqual(await classificationHints(runtime,exactPart.id),{type:exactType,categories:[publicationLeaf]});
    };
    const revisions=async(id:string)=>(await db.query('SELECT revision,classification_revision FROM taxonomy.categories WHERE id=$1',[id])).rows[0];
    await expectReady();
    await db.query('UPDATE taxonomy.categories SET unpublished=true WHERE id=$1',[publicationLeaf]);
    assert.deepEqual(await revisions(publicationLeaf),{revision:'2',classification_revision:'1'});
    await expectReady();
    await db.query('UPDATE taxonomy.categories SET unpublished=true WHERE id=$1',[publicationRoot]);
    await db.query('UPDATE taxonomy.categories SET unpublished=false WHERE id=$1',[publicationLeaf]);
    await expectReady();
    await db.query('UPDATE taxonomy.categories SET unpublished=false WHERE id=$1',[publicationRoot]);
    assert.deepEqual(await revisions(publicationLeaf),{revision:'3',classification_revision:'1'});
    assert.deepEqual(await revisions(publicationRoot),{revision:'3',classification_revision:'1'});
    await expectReady();
    // A real category edit must still invalidate the old stored anchor, even
    // when the path itself has not changed and publication changes alongside it.
    await db.query("UPDATE taxonomy.categories SET unpublished=true,description='Edited' WHERE id=$1",[publicationLeaf]);
    assert.deepEqual(await revisions(publicationLeaf),{revision:'4',classification_revision:'4'});
    const revised=(await transaction(c=>planClassification(c,[exactPart.id]))).items[0];
    assert.equal(revised?.outcome,'review');
    assert.ok(revised?.reasons.includes('changed_path'));
    assert.deepEqual(await classificationHints(runtime,exactPart.id),{type:exactType,categories:[]});
    await db.query('UPDATE taxonomy.categories SET sort_order=sort_order WHERE id=$1',[publicationLeaf]);
    assert.deepEqual(await revisions(publicationLeaf),{revision:'5',classification_revision:'5'});
    await db.query('UPDATE taxonomy.categories SET revision=revision+1 WHERE id=$1',[publicationLeaf]);
    assert.deepEqual(await revisions(publicationLeaf),{revision:'6',classification_revision:'6'});
  } finally {
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
