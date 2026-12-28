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
import { applyGeneratedCopies, generatedHistory, planGeneratedCopies, undoGeneratedCopies } from '../src/content/generated.js';
import { processGeneratedJob } from '../src/content/generated-worker.js';
import { saveLeads } from '../src/fitment/claims.js';
import { draftText, draftValues } from '../src/enrichment/drafts.js';
import { catalog, query } from '../src/storefront/catalog.js';
import { renderTypeTemplate, type TemplatePayload } from '../src/content/template-copy.js';
import { readTypeTemplate, saveTypeTemplateDraft, previewTypeTemplate, approveTypeTemplate, withdrawTypeTemplate } from '../src/content/type-templates.js';
import { seedTypeTemplate, wingTemplate } from './type-template-fixture.js';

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
    const expected=renderTypeTemplate(wingTemplate);
    const brand=(await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id',[brandName])).rows[0].id;
    const type=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[typeName,actor])).rows[0].id;
    await seedTypeTemplate(db,type,typeName,actor,wingTemplate);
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
    const makePart=async(partType=typeName):Promise<Part>=>{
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
      const result={part_type:partType,category_paths:[['Кузов']],changes:[],uncertainty:'',basis:'Front fender for '+number,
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
    async function textPair(part:Part,origin:'api'|'codex_mcp',copyFor=oldCopy,findings?:string,uncertainty='') {
      for(const language of ['ru','uk'] as const) {
        const copy=copyFor(language),translating=language==='uk'&&origin==='api';
        const page={url:part.url,source_name:'Synthetic catalog',original_name:'Front fender',findings:findings??'Front fender for '+part.number,
          number:part.number,brand:brandName,origin:'catalog'};
        const result=translating?copy:{...copy,sources:[page],uncertainty};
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

    const visible=async(part:Part,copy=expected)=>{
      for(const lang of ['ru','uk'] as const) {
        const card=await storefront(part,lang);
        assert.deepEqual(card.copy,{name:copy[lang].name,summary:copy[lang].short_description,description:copy[lang].description});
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

    // Type templates are independent of the generation action. Changing the
    // approved version queues the eligible old and new cards, while the old
    // approved text stays visible until its own update has been applied.
    const eligible=await makePart(),unapplied=await makePart(),intervening=await makePart();
    const originalPlan=await transaction(c=>planGeneratedCopies(c,[eligible.id]));
    await transaction(c=>applyGeneratedCopies(c,{command_id:randomUUID(),parts:[eligible.id],token:originalPlan.token,
      reason:'Initial edition before template revision'},actor,fail));
    await visible(eligible);
    const changedTemplate:TemplatePayload=structuredClone(wingTemplate);
    changedTemplate.ru.checks='Проверьте исполнение кузова и сторону перед установкой.';
    changedTemplate.uk.checks='Перевірте виконання кузова та бік перед встановленням.';
    const proposal=await transaction(c=>planGeneratedCopies(c,[eligible.id,unapplied.id,api.id,mcp.id,auto.id],
      {type_id:type,revision:'3',payload:changedTemplate,actor_id:actor}));
    assert.equal(proposal.summary.ready,2);
    assert.equal(proposal.summary.refresh,1);
    assert.ok(proposal.items.find(i=>i.part_id===eligible.id)?.refresh);
    assert.ok(proposal.items.find(i=>i.part_id===mcp.id)?.reasons.includes('protected'));
    assert.ok(proposal.items.find(i=>i.part_id===api.id)?.reasons.includes('rolled_back'));
    await visible(eligible);

    const originalTemplate=await transaction(c=>readTypeTemplate(c,type,fail));
    const draft=await transaction(c=>saveTypeTemplateDraft(c,type,{...changedTemplate,
      type_revision:originalTemplate.type.revision,revision:originalTemplate.revision},actor,fail));
    assert.equal(draft.status,'draft_with_approved');
    assert.equal(draft.approved_revision,'1');
    assert.deepEqual(draft.approved,wingTemplate);
    assert.deepEqual(draft.queue,originalTemplate.queue);
    await visible(eligible);
    const stalePreview=await transaction(c=>previewTypeTemplate(c,type,{type_revision:draft.type.revision,
      revision:draft.revision},actor,fail));
    assert.equal(stalePreview.summary.ready,3);
    await db.query("INSERT INTO content.part_texts(part_id,language,name,short_description,updated_by) VALUES($1,'ru','Ручная правка после расчёта','Редактор выбрал это описание',$2)",[intervening.id,actor]);
    await assert.rejects(transaction(c=>approveTypeTemplate(c,type,{type_revision:draft.type.revision,revision:draft.revision,
      token:stalePreview.token,reason:'Stale preview must not overwrite later edits'},actor,fail)),{status:409});
    const preview=await transaction(c=>previewTypeTemplate(c,type,{type_revision:draft.type.revision,
      revision:draft.revision},actor,fail));
    assert.equal(preview.summary.ready,2);
    assert.equal(preview.summary.refresh,1);
    async function drainCopies() {
      for(let count=0;count<30;count++) if(!await processGeneratedJob(runtime)) return;
      assert.fail('Generation queue did not drain');
    }
    const approved=await transaction(c=>approveTypeTemplate(c,type,{type_revision:draft.type.revision,revision:draft.revision,
      token:preview.token,reason:'Synthetic updated bilingual template'},actor,fail));
    assert.equal(approved.approved_revision,'3');
    assert.ok(approved.queued>=2);
    await visible(eligible);
    await drainCopies();
    const changed=renderTypeTemplate(changedTemplate);
    await visible(eligible,changed);
    await visible(unapplied,changed);
    assert.deepEqual(await state(eligible),{revision:'2',active:true});
    assert.deepEqual(await state(unapplied),{revision:'1',active:true});
    assert.deepEqual(await state(api),{revision:'2',active:false});
    assert.deepEqual(await state(mcp),{revision:'1',active:true});
    assert.equal((await storefront(mcp,'ru')).copy,null);
    assert.equal((await storefront(auto,'ru')).copy,null);
    assert.equal(await state(intervening),undefined);
    const refresh=(await db.query(`SELECT before_state->>'template_revision' AS before_template,
      after_state->>'template_revision' AS after_template FROM content.copy_changes
      WHERE part_id=$1 AND revision_after=2`,[eligible.id])).rows[0];
    assert.deepEqual(refresh,{before_template:'1',after_template:'3'});
    assert.deepEqual(await sourceState(eligible),{revision:'1',decision:'pending'});

    // Withdrawal closes the approval interval; re-approval may only restore
    // publication through a fresh pinned generation of the new version.
    const withdrawn=await transaction(c=>withdrawTypeTemplate(c,type,{type_revision:approved.type.revision,revision:approved.revision,
      reason:'Synthetic withdrawal'},actor,fail));
    assert.equal(withdrawn.status,'withdrawn');
    assert.equal((await storefront(eligible,'ru')).copy,null);
    const reopen=await transaction(c=>previewTypeTemplate(c,type,{type_revision:withdrawn.type.revision,revision:withdrawn.revision},actor,fail));
    assert.equal(reopen.summary.refresh,2);
    const reopened=await transaction(c=>approveTypeTemplate(c,type,{type_revision:withdrawn.type.revision,revision:withdrawn.revision,
      token:reopen.token,reason:'Synthetic second approval'},actor,fail));
    assert.equal(reopened.approved_revision,'5');
    assert.equal((await storefront(unapplied,'uk')).copy,null);
    await drainCopies();
    await visible(eligible,changed);
    await visible(unapplied,changed);
    assert.deepEqual(await state(eligible),{revision:'3',active:true});
    assert.deepEqual(await state(api),{revision:'2',active:false});

    // Arbitrary new types have no built-in fallback. An approved bilingual
    // template allows a previously skipped card and the next classified card
    // of that same type to publish without new per-card review.
    const newName='Синтетическая наружная панель кузова';
    const newType=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[newName,actor])).rows[0].id;
    await db.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[newType,category]);
    const olderNew=await makePart(newName);
    const missing=await transaction(c=>planGeneratedCopies(c,[olderNew.id]));
    assert.equal(missing.summary.ready,0);
    assert.ok(missing.items[0]?.reasons.includes('template'));
    await drainCopies();
    assert.equal(await state(olderNew),undefined);
    const newTemplate=structuredClone(wingTemplate);
    newTemplate.ru.name='Наружная панель кузова';
    newTemplate.uk.name='Зовнішня панель кузова';
    const emptyNew=await transaction(c=>readTypeTemplate(c,newType,fail));
    assert.equal(emptyNew.status,'missing');
    const draftNew=await transaction(c=>saveTypeTemplateDraft(c,newType,{...newTemplate,type_revision:emptyNew.type.revision,
      revision:emptyNew.revision},actor,fail));
    assert.equal(draftNew.status,'draft');
    assert.equal(draftNew.approved,null);
    assert.equal((await storefront(olderNew,'ru')).copy,null);
    const previewNew=await transaction(c=>previewTypeTemplate(c,newType,{type_revision:draftNew.type.revision,
      revision:draftNew.revision},actor,fail));
    assert.equal(previewNew.summary.ready,1);
    assert.equal(previewNew.summary.refresh,0);
    const approvedNew=await transaction(c=>approveTypeTemplate(c,newType,{type_revision:draftNew.type.revision,
      revision:draftNew.revision,token:previewNew.token,reason:'Synthetic arbitrary type'},actor,fail));
    assert.equal(approvedNew.queued,1);
    await drainCopies();
    const newerNew=await makePart(newName);
    await drainCopies();
    const newCopy=renderTypeTemplate(newTemplate);
    await visible(olderNew,newCopy);
    await visible(newerNew,newCopy);

    // Exact bilingual per-article text needs no approved template. Preserve
    // its drafts and augment only current article-specific structured facts.
    const researchType='Рулевая рейка';
    const researchTypeId=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[researchType,actor])).rows[0].id;
    await db.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[researchTypeId,category]);
    const detailed=(language:'ru'|'uk')=>language==='ru'?
      {name:'Рулевая рейка',aliases:['Рейка управления'],short_description:'Рулевая рейка исполнения C-EPS.',
        description:'Устанавливается для Kia Soul. Перед заказом сверьте исполнение по VIN.'}:
      {name:'Рульова рейка',aliases:['Рейка керування'],short_description:'Рульова рейка виконання C-EPS.',
        description:'Встановлюється для Kia Soul. Перед замовленням звірте виконання за VIN.'};
    const withPeriod=await makePart(researchType),apiCopy=await makePart(researchType),
      unsupported=await makePart(researchType),conflicting=await makePart(researchType),polarity=await makePart(researchType);
    const exact='Рулевая рейка, C-EPS, Kia Soul LHD 2014-01–2018-12. Длина 1061 мм.';
    await textPair(withPeriod,'codex_mcp',detailed,exact);
    await textPair(apiCopy,'api',detailed,exact);
    await textPair(unsupported,'codex_mcp',language=>({...detailed(language),description:'999 мм.'}),exact);
    await textPair(conflicting,'codex_mcp',detailed,exact,'Не установлено — противоречие в назначении.');
    await textPair(polarity,'codex_mcp',language=>({...detailed(language),description:language==='ru'?'Левая.':'Права.'}),exact);
    const findings='Kia Soul LHD 2014-01–2018-12, C-EPS LHD';
    const markPage=(part:Part,content:string)=>({url:part.url,source_name:'Synthetic catalog',original_name:'Steering rack',findings:content,
      brand:brandName,number:part.number,origin:'catalog'});
    const reference={make:'Kia',model:'Soul',generation:'',modification:'',year_from:'',year_to:'',
      market:'',verdict:'fits' as const,note:'',production_from:'2014-01',production_to:'2018-12',engine:'',
      body:'',trim:'',transmission:'',drive:'',equipment:'C-EPS LHD',year_basis:'production' as const,
      basis:findings,checks:['oe' as const],source_url:withPeriod.url};
    await transaction(async c=>{
      const observation=await c.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,
        origin,import_key,status,finished_at,result) VALUES($1,$2,$3,$4,'fitment','ru','Codex (MCP)',$5,0,'codex_mcp',$6,
        'completed',clock_timestamp(),$7) RETURNING id`,[withPeriod.id,brand,brandName,withPeriod.number,codex,
        randomUUID().replaceAll('-','')+randomUUID().replaceAll('-',''),{vehicles:[reference],sources:[markPage(withPeriod,findings)]}]);
      assert.equal((await saveLeads(c,{id:observation.rows[0].id,part_id:withPeriod.id,brand_id:brand,
        brand:brandName,number:withPeriod.number,started_by:codex},[reference])).drafted,1);
    });
    const attrs=[{parameter:'Длина',value:'1061',unit:'мм',basis:'Длина 1061 мм',source_urls:[withPeriod.url]}];
    await transaction(async c=>{
      const observation=await c.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,
        origin,import_key,status,finished_at,result) VALUES($1,$2,$3,$4,'specifications','ru','Codex (MCP)',$5,0,'codex_mcp',$6,
        'completed',clock_timestamp(),$7) RETURNING id`,[withPeriod.id,brand,brandName,withPeriod.number,codex,
        randomUUID().replaceAll('-','')+randomUUID().replaceAll('-',''),{attributes:attrs,sources:[markPage(withPeriod,exact)]}]);
      assert.deepEqual(await draftValues(c,{id:observation.rows[0].id,part_id:withPeriod.id,brand_id:brand,
        brand:brandName,number:withPeriod.number,started_by:codex},attrs),['Длина']);
      await c.query(`UPDATE specs.part_values SET reviewed_at=clock_timestamp(),reviewed_by=$2,revision=revision+1 WHERE part_id=$1`,[withPeriod.id,actor]);
    });
    const researchPlan=await transaction(c=>planGeneratedCopies(c,[withPeriod.id,apiCopy.id,unsupported.id,conflicting.id,polarity.id]));
    assert.equal(researchPlan.summary.ready,2,JSON.stringify(researchPlan.items.map(i=>[i.part_id,i.reasons])));
    assert.ok(researchPlan.items.find(i=>i.part_id===unsupported.id)?.reasons.includes('text_evidence'));
    assert.ok(researchPlan.items.find(i=>i.part_id===conflicting.id)?.reasons.includes('text_uncertain'));
    assert.ok(researchPlan.items.find(i=>i.part_id===polarity.id)?.reasons.includes('text_translation'));
    const rich=researchPlan.items.find(i=>i.part_id===withPeriod.id)!;
    assert.equal(rich.mode,'research');
    assert.equal(rich.fitment_refs.length,1);
    assert.equal(rich.specification_refs.length,1);
    assert.match(rich.copy!.ru.description,/Длина — 1061 мм/);
    assert.match(rich.copy!.uk.description,/Довжина — 1061 мм/);
    assert.match(rich.copy!.ru.description,/период выпуска 2014-01–2018-12/);
    assert.match(rich.copy!.uk.description,/період випуску 2014-01–2018-12/);
    await db.query(`UPDATE content.generation_jobs SET finished_at=clock_timestamp(),applied=0,research_pending=true WHERE part_id=$1`,[withPeriod.id]);
    await drainCopies();
    await visible(withPeriod,rich.copy!);
    await visible(apiCopy,{ru:detailed('ru'),uk:detailed('uk')});
    assert.equal((await db.query('SELECT mode FROM content.generated_copies WHERE part_id=$1',[withPeriod.id])).rows[0].mode,'research');
    assert.equal((await db.query('SELECT research_pending FROM content.generation_jobs WHERE part_id=$1',[withPeriod.id])).rows[0].research_pending,false);
    assert.equal((await db.query('SELECT revision FROM content.generated_copies WHERE part_id=$1',[withPeriod.id])).rows[0].revision,'1');
    assert.equal((await transaction(c=>planGeneratedCopies(c,[withPeriod.id]))).summary.none,1);
    assert.equal((await db.query('SELECT count(*)::int AS count FROM fitment.part_links WHERE part_id=$1',[withPeriod.id])).rows[0].count,0);
    await db.query('UPDATE fitment.claims SET revision=revision+1 WHERE part_id=$1',[withPeriod.id]);
    assert.equal((await storefront(withPeriod,'ru')).copy,null);
    assert.equal((await transaction(c=>planGeneratedCopies(c,[withPeriod.id]))).summary.ready,0);
    await db.query("UPDATE content.part_texts SET revision=revision+1 WHERE part_id=$1 AND language='uk'",[apiCopy.id]);
    assert.equal((await storefront(apiCopy,'ru')).copy,null);
    assert.equal((await storefront(apiCopy,'uk')).copy,null);

    // One storefront request must fit its normal SQL deadline even when
    // dozens of bilingual research descriptions need their current proof checked.
    const volume=80, perfAction=randomUUID();
    const perfRU={...detailed('ru'),name:'Контрольная рулевая рейка'};
    const perfUK={...detailed('uk'),name:'Контрольна рульова рейка'};
    await db.query('BEGIN');
    try {
      await db.query(`CREATE TEMP TABLE copy_performance_parts ON COMMIT DROP AS
        SELECT gen_random_uuid() part_id,gen_random_uuid() number_id,gen_random_uuid() source_id,
          gen_random_uuid() ru_run_id,gen_random_uuid() uk_run_id,'PERF-'||i AS number
        FROM generate_series(1,$1::int) i`,[volume]);
      await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
        SELECT part_id,$1,'Synthetic performance part',number_id,$2 FROM copy_performance_parts`,[brand,actor]);
      await db.query(`INSERT INTO catalog.part_numbers(id,part_id,brand_id,number)
        SELECT number_id,part_id,$1,number FROM copy_performance_parts`,[brand]);
      await db.query(`INSERT INTO enrichment.runs(id,part_id,brand_id,brand,number,block,language,model,started_by,status,finished_at,result)
        SELECT l.run_id,p.part_id,$1,$2,p.number,'text',l.language,'test',$3,'completed',clock_timestamp(),l.copy
        FROM copy_performance_parts p CROSS JOIN LATERAL
          (VALUES(p.ru_run_id,'ru',$4::jsonb),(p.uk_run_id,'uk',$5::jsonb)) l(run_id,language,copy)`,[brand,brandName,actor,perfRU,perfUK]);
      await db.query(`INSERT INTO evidence.part_sources(id,part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by,run_id)
        SELECT source_id,part_id,$1,$2,number,'https://example.org/performance/'||number,'Synthetic catalog',$3,$4,ru_run_id
        FROM copy_performance_parts`,[brand,brandName,exact,actor]);
      await db.query(`INSERT INTO content.part_texts(part_id,language,name,aliases,short_description,description,translated_from,updated_by)
        SELECT p.part_id,l.language,l.copy->>'name',ARRAY(SELECT jsonb_array_elements_text(l.copy->'aliases')),
          l.copy->>'short_description',l.copy->>'description',l.source_revision,$1
        FROM copy_performance_parts p CROSS JOIN
          (VALUES('ru',$2::jsonb,NULL::bigint),('uk',$3::jsonb,1::bigint)) l(language,copy,source_revision)`,[actor,perfRU,perfUK]);
      await db.query(`INSERT INTO content.text_sources(part_id,language,source_id,source_revision)
        SELECT p.part_id,l.language,p.source_id,1 FROM copy_performance_parts p CROSS JOIN (VALUES('ru'),('uk')) l(language)`);
      await db.query(`INSERT INTO content.copy_actions(id,method,actor_id,rule,request,result)
        VALUES($1,'batch',$2,'generated-copy-v3','{}','{}')`,[perfAction,actor]);
      await db.query(`INSERT INTO content.generated_copies(part_id,action_id,part_revision,brand_id,brand_revision,brand,number,
        source_id,source_revision,manual_ru_revision,manual_uk_revision,ru,uk,updated_by,mode,research_ru_run_id,research_uk_run_id,source_refs)
        SELECT p.id,$1,p.revision,p.brand_id,b.revision,b.name,f.number,f.source_id,1,1,1,$2,$3,$4,'research',
          f.ru_run_id,f.uk_run_id,jsonb_build_array(jsonb_build_object('id',f.source_id,'revision','1'))
        FROM copy_performance_parts f JOIN catalog.parts p ON p.id=f.part_id JOIN catalog.brands b ON b.id=p.brand_id`,[perfAction,perfRU,perfUK,actor]);
      await db.query('COMMIT');
    } catch(error) {await db.query('ROLLBACK');throw error;}
    await transaction(async c=>{
      await c.query("SET LOCAL statement_timeout='3s'");
      const result=await catalog(c,query.parse({q:perfUK.name,lang:'uk'}));
      assert.ok(result&&'items' in result);
      assert.equal(result.total,volume);
      assert.ok(result.items.every(item=>item.name===perfUK.name));
    });

    const drift=await makePart();
    const before=await transaction(c=>planGeneratedCopies(c,[drift.id]));
    assert.equal(before.summary.ready,1);
    const appliedDrift=await transaction(c=>applyGeneratedCopies(c,{command_id:randomUUID(),parts:[drift.id],token:before.token,reason:'Synthetic type drift'},actor,fail));
    assert.equal(appliedDrift.applied,1);
    await visible(drift,changed);
    await db.query('UPDATE taxonomy.part_types SET name=$2 WHERE id=$1',[type,'Крыло переднее (edited type)']);
    assert.equal((await storefront(drift,'ru')).copy,null);
    const hidden=await transaction(c=>catalog(c,query.parse({q:changed.uk.name,lang:'uk'})));
    assert.ok(hidden && 'items' in hidden && hidden.items?.every(item=>item.id!==drift.id));
  } finally {
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
