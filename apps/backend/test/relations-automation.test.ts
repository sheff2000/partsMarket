import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import pg from 'pg';
import { applyMigrations } from '../src/db/migrations.js';
import { createClient } from '../src/db/client.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { applyRelations, planRelations, relationHistory, undoRelations,
  applyRelationDecision, planRelationDecision, planRelationRollback } from '../src/relations/automation.js';
import { processRelationJob } from '../src/relations/worker.js';
import { catalog, query } from '../src/storefront/catalog.js';

const fail=(status:number,message?:string):never=>{throw Object.assign(new Error(message),{status});};
type Part={id:string;number:string};

it('publishes supported relations, attaches exact references, prevents cycles and preserves manager decisions', async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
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
    const brandName='Synthetic brand';
    const brand=(await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id',[brandName])).rows[0].id;
    let count=0;
    const nextNumber=()=>String(++count).padStart(5,'0');
    const makePart=async(number=nextNumber()):Promise<Part>=>{
      const id=randomUUID(),numberId=randomUUID();
      await db.query('BEGIN');
      try {
        await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
          VALUES($1,$2,'Synthetic part',$3,$4)`,[id,brand,numberId,actor]);
        await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',[numberId,id,brand,number]);
        await db.query('COMMIT');
      } catch(error) {
        await db.query('ROLLBACK');
        throw error;
      }
      return {id,number};
    };
    async function observation(part:Part,target:string,options:{conditions?:string;legacy?:boolean;uncertain?:boolean;
      kind?:'replaces'|'replaced_by';reverseSource?:boolean}={}) {
      const url='https://example.org/item/'+part.number+'/'+target;
      const findings=options.reverseSource?`Manufacturer catalogue: ${target} replaces ${part.number}.`:
        `Manufacturer catalogue: ${part.number} replaces ${target}.`;
      const page={url,brand:brandName,number:part.number,origin:'manufacturer',source_name:'Synthetic catalog',
        original_name:'Synthetic part',findings};
      const run=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version)
        VALUES($1,$2,$3,$4,'relations','ru','test',$5,$6) RETURNING id`,
        [part.id,brand,brandName,part.number,actor,options.legacy?4:12])).rows[0].id;
      const source=(await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,
        original_name,findings,recorded_by,run_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,revision`,
        [part.id,brand,brandName,part.number,url,page.source_name,page.original_name,findings,actor,run])).rows[0];
      const reason=options.kind==='replaced_by'?'Производитель заменил текущий артикул на '+target+'.':
        'Производитель заменяет артикул '+target+' текущим артикулом.';
      const guidance=options.legacy?{}:{certainty:options.uncertain?'uncertain':'confirmed',basis_kind:'manufacturer_replacement'};
      const claim=(await db.query(`INSERT INTO relations.claims(part_id,source_id,source_revision,run_id,proposal_key,kind,
        brand,number,name,conditions,reason,updated_by,guidance)
        VALUES($1,$2,$3,$4,$5,$12,$6,$7,'Synthetic part',$8,$9,$10,$11) RETURNING id`,
        [part.id,source.id,source.revision,run,randomUUID(),brandName,target,options.conditions??'',reason,actor,guidance,
          options.kind??'replaces'])).rows[0].id;
      await db.query("UPDATE enrichment.runs SET result=$2,status='completed',finished_at=clock_timestamp() WHERE id=$1",
        [run,{sources:[page]}]);
      return {run,source:source.id,claim};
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
    const drain=async()=>{
      for(let i=0;i<40;i++) if(!await processRelationJob(runtime)) return;
      assert.fail('Synthetic queue failed to drain');
    };
    const state=async(claim:string)=>(await db.query('SELECT decision,target_id,revision FROM relations.claims WHERE id=$1',[claim])).rows[0];
    const history=async(part:string)=>(await transaction(c=>relationHistory(c,part))).items;

    const owner=await makePart(),externalNumber=nextNumber();
    const external=await observation(owner,externalNumber);
    await drain();
    assert.deepEqual(await state(external.claim),{decision:'confirmed',target_id:null,revision:'2'});
    assert.equal((await db.query('SELECT count(*)::int AS count FROM catalog.parts')).rows[0].count,1);
    const published=(await history(owner.id))[0];
    assert.equal(published.result.references,1);
    assert.equal(published.method,'api');
    const copy=(await db.query('SELECT public_text FROM relations.changes WHERE claim_id=$1',[external.claim])).rows[0].public_text;
    assert.match(copy.ru,/VIN/);
    assert.match(copy.uk,/VIN/);
    const storefront=async(part:string,lang:'ru'|'uk')=>{
      const result=await transaction(c=>catalog(c,query.parse({part,lang})));
      assert.ok(result && 'card' in result && result.card);
      return result.card;
    };
    for(const lang of ['ru','uk'] as const) {
      const card=await storefront(owner.id,lang);
      assert.deepEqual(card.relations,[{kind:'replaces',brand:brandName,number:externalNumber,
        incoming:false,conditions:copy[lang],quantity:null,part_id:null}]);
    }

    const wrong=await makePart(externalNumber.slice(1));
    await drain();
    assert.equal((await state(external.claim)).target_id,null);
    assert.equal((await db.query('SELECT FROM relations.match_jobs WHERE part_id=$1 AND applied=0 AND finished_at IS NOT NULL',[wrong.id])).rowCount,1);
    await db.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
      VALUES($1,clock_timestamp(),$2,'Synthetic deferred owner')`,[owner.id,actor]);
    const target=await makePart(externalNumber);
    await drain();
    assert.deepEqual(await state(external.claim),{decision:'confirmed',target_id:null,revision:'2'});
    await db.query(`UPDATE catalog.part_deferrals SET deferred_at=NULL,deferred_by=NULL,reason=NULL,revision=revision+1
      WHERE part_id=$1`,[owner.id]);
    await drain();
    assert.deepEqual(await state(external.claim),{decision:'confirmed',target_id:target.id,revision:'3'});
    assert.equal((await storefront(owner.id,'uk')).relations[0]?.part_id,target.id);
    assert.equal((await storefront(target.id,'ru')).relations[0]?.part_id,owner.id);
    const attached=(await history(owner.id))[0];
    assert.equal(attached.method,'attach');
    assert.equal(attached.result.linked,1);
    const detach={command_id:randomUUID(),action_id:attached.id,reason:'Synthetic detach'};
    assert.deepEqual(await transaction(c=>undoRelations(c,detach,actor,fail)),
      {action_id:detach.command_id,restored:1,skipped:0});
    assert.deepEqual(await state(external.claim),{decision:'confirmed',target_id:null,revision:'4'});
    // A later match job must not silently undo an explicit detachment.
    await db.query('UPDATE catalog.part_numbers SET number=number WHERE part_id=$1',[target.id]);
    await drain();
    assert.deepEqual(await state(external.claim),{decision:'confirmed',target_id:null,revision:'4'});
    const old={command_id:randomUUID(),action_id:published.id,reason:'Synthetic history'};
    assert.deepEqual(await transaction(c=>undoRelations(c,old,actor,fail)),{action_id:old.command_id,restored:0,skipped:1});

    const inversePart=await makePart(),replacementPart=await makePart();
    const inverse=await observation(inversePart,nextNumber(),{kind:'replaced_by'});
    const replacement=await observation(replacementPart,nextNumber(),{kind:'replaced_by',reverseSource:true});
    const directionPlan=await transaction(c=>planRelations(c,[inversePart.id,replacementPart.id]));
    assert.equal(directionPlan.items.find(item=>item.id===inverse.claim)?.outcome,'review');
    assert.ok(directionPlan.items.find(item=>item.id===inverse.claim)?.reasons.includes('evidence'));
    assert.equal(directionPlan.items.find(item=>item.id===replacement.claim)?.outcome,'ready');
    await drain();
    assert.equal((await state(inverse.claim)).decision,'pending');
    assert.equal((await state(replacement.claim)).decision,'confirmed');

    const a=await makePart(),b=await makePart(),d=await makePart();
    const one=await observation(a,b.number),two=await observation(b,d.number),three=await observation(d,a.number);
    const cycle=await transaction(c=>planRelations(c,[a.id,b.id,d.id]));
    assert.equal(cycle.summary.ready,0);
    assert.equal(cycle.summary.review,3);
    assert.ok(cycle.items.every(item=>item.reasons.includes('cycle')));
    // Even separate automatic jobs must not close a confirmed cycle.
    await drain();
    const decisions=await Promise.all([one,two,three].map(item=>state(item.claim)));
    assert.equal(decisions.filter(item=>item.decision==='confirmed').length,2);

    const editable=await makePart(),plain=await makePart(),conditional=await makePart();
    const edited=await observation(editable,nextNumber(),{legacy:true});
    const untouched=await observation(plain,nextNumber());
    const limited=await observation(conditional,nextNumber(),{conditions:'Только для двигателя 1.6'});
    const parts=[editable.id,plain.id,conditional.id].sort();
    const plan=await transaction(c=>planRelations(c,parts));
    assert.equal(plan.summary.ready,2);
    assert.equal(plan.summary.review,1);
    assert.ok(plan.items.find(item=>item.id===limited.claim)?.reasons.includes('conditions'));
    const apply={command_id:randomUUID(),parts,token:plan.token,reason:'Synthetic batch'};
    const applied=await transaction(c=>applyRelations(c,apply,actor,fail));
    assert.deepEqual(applied,{action_id:apply.command_id,applied:2,linked:0,references:2,skipped:1});
    assert.deepEqual(await transaction(c=>applyRelations(c,apply,actor,fail)),applied);
    await db.query("UPDATE relations.claims SET conditions='Только для двигателя 1.6',revision=revision+1 WHERE id=$1",[edited.claim]);
    const undo={command_id:randomUUID(),action_id:applied.action_id,reason:'Synthetic rollback'};
    const restored=await transaction(c=>undoRelations(c,undo,actor,fail));
    assert.deepEqual(restored,{action_id:undo.command_id,restored:1,skipped:1});
    assert.deepEqual(await transaction(c=>undoRelations(c,undo,actor,fail)),restored);
    assert.deepEqual(await state(edited.claim),{decision:'confirmed',target_id:null,revision:'3'});
    assert.deepEqual(await state(untouched.claim),{decision:'pending',target_id:null,revision:'3'});
    await drain();
    assert.equal((await state(untouched.claim)).decision,'pending');

    // One explicit bilingual decision may cover matching restrictions across
    // exact own-source claims. Uncertain findings always remain separate.
    const conditional2=await makePart(),uncertainPart=await makePart();
    const limited2=await observation(conditional2,nextNumber(),{conditions:'Только для двигателя 1.6'});
    const uncertain=await observation(uncertainPart,nextNumber(),{conditions:'Только для двигателя 1.6',uncertain:true});
    const managerSelection={ids:[limited.claim,limited2.claim,uncertain.claim],action:'confirm' as const,
      copy:{ru:'Только для двигателя 1.6.',uk:'Лише для двигуна 1.6.'},reason:'Сверка условий по страницам'};
    await assert.rejects(transaction(c=>planRelationDecision(c,{...managerSelection,
      copy:{ru:'Только для двигателя.',uk:'Лише для двигуна.'}},fail)),{status:400});
    const managerPlan=await transaction(c=>planRelationDecision(c,managerSelection,fail));
    assert.deepEqual(managerPlan.counts,{selected:3,ready:2,skipped:1,linked:0,references:2});
    assert.equal(managerPlan.items.find(item=>item.id===uncertain.claim)?.eligible,false);
    const managerApply={...managerSelection,command_id:randomUUID(),token:managerPlan.token};
    const grouped=await transaction(c=>applyRelationDecision(c,managerApply,actor,fail));
    assert.deepEqual(grouped,{action_id:managerApply.command_id,applied:2,linked:0,references:2,skipped:1});
    assert.deepEqual(await transaction(c=>applyRelationDecision(c,managerApply,actor,fail)),grouped);
    assert.equal((await state(uncertain.claim)).decision,'pending');
    const publishedCopy=(await db.query('SELECT public_text FROM relations.changes WHERE action_id=$1 ORDER BY claim_id',
      [grouped.action_id])).rows;
    assert.deepEqual(publishedCopy.map(row=>row.public_text),[managerSelection.copy,managerSelection.copy]);
    assert.equal((await history(conditional.id))[0].method,'review');
    assert.match((await storefront(conditional.id,'uk')).relations[0]?.conditions??'',/1\.6/);

    // A rejected proposal retains its source wording and can be restored by
    // explicit rollback, but automation will not overwrite that decision.
    const rejection={ids:[uncertain.claim],action:'reject' as const,reason:'Недостаточное основание'};
    const rejectPlan=await transaction(c=>planRelationDecision(c,rejection,fail));
    assert.equal(rejectPlan.counts.ready,1);
    const rejected=await transaction(c=>applyRelationDecision(c,{...rejection,command_id:randomUUID(),token:rejectPlan.token},actor,fail));
    assert.deepEqual(await state(uncertain.claim),{decision:'rejected',target_id:null,revision:'2'});
    assert.equal((await history(uncertainPart.id))[0].method,'reject');
    const rejectUndo=await transaction(c=>planRelationRollback(c,rejected.action_id,fail));
    assert.deepEqual(rejectUndo.plan.counts,{total:1,restorable:1,skipped:0});
    await transaction(c=>undoRelations(c,{command_id:randomUUID(),action_id:rejected.action_id,
      token:rejectUndo.plan.token,reason:'Повторная сверка'},actor,fail));
    assert.deepEqual(await state(uncertain.claim),{decision:'pending',target_id:null,revision:'3'});

    const noReasonPart=await makePart(),noReason=await observation(noReasonPart,nextNumber(),{uncertain:true});
    await db.query("UPDATE relations.claims SET reason='' WHERE id=$1",[noReason.claim]);
    const emptyReason={ids:[noReason.claim],action:'reject' as const,reason:'Основание отсутствует'};
    const emptyPlan=await transaction(c=>planRelationDecision(c,emptyReason,fail));
    const emptyResult=await transaction(c=>applyRelationDecision(c,{...emptyReason,command_id:randomUUID(),
      token:emptyPlan.token},actor,fail));
    assert.equal((await db.query('SELECT reason FROM relations.claims WHERE id=$1',[noReason.claim])).rows[0].reason,emptyReason.reason);
    await transaction(c=>undoRelations(c,{command_id:randomUUID(),action_id:emptyResult.action_id,
      reason:'Отмена отклонения'},actor,fail));
    assert.equal((await db.query('SELECT reason FROM relations.claims WHERE id=$1',[noReason.claim])).rows[0].reason,'');

    await db.query("UPDATE relations.claims SET conditions='Ручное уточнение',revision=revision+1 WHERE id=$1",[limited.claim]);
    const groupUndo=await transaction(c=>planRelationRollback(c,grouped.action_id,fail));
    assert.deepEqual(groupUndo.plan.counts,{total:2,restorable:1,skipped:1});
    await transaction(c=>undoRelations(c,{command_id:randomUUID(),action_id:grouped.action_id,
      token:groupUndo.plan.token,reason:'Отмена группы'},actor,fail));
    assert.equal((await state(limited.claim)).decision,'confirmed');
    assert.equal((await state(limited2.claim)).decision,'pending');

    const newerPart=await makePart();
    const previous=await observation(newerPart,nextNumber());
    const latest=await observation(newerPart,nextNumber(),{uncertain:true});
    await drain();
    assert.equal((await state(previous.claim)).decision,'pending');
    assert.equal((await state(latest.claim)).decision,'pending');
    assert.equal((await state(limited2.claim)).decision,'pending');
    await db.query('UPDATE relations.claims SET proposal_key=NULL WHERE id=$1',[latest.claim]);
    const protectedPlan=await transaction(c=>planRelationDecision(c,{ids:[latest.claim],action:'reject',
      reason:'Сверка ручного предложения'},fail));
    assert.equal(protectedPlan.counts.ready,0);
  } finally {
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
