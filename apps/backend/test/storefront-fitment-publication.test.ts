import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import type pg from 'pg';
import * as provision from '../src/cli/provision-runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { catalog, image, query } from '../src/storefront/catalog.js';
import { buyerFitment } from '../src/fitment/wording.js';

it('preserves historical and current fitment conditions in the local storefront', { timeout: 90_000 }, async () => {
  const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
  assert.notEqual(database, process.env.POSTGRES_DB);
  const admin = createClient('postgres'), db = createClient(database);
  let created = false, connected = false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await db.connect();
    connected = true;
    await applyMigrations(db);
    await bootstrapOwner(db, { login: 'synthetic', displayName: 'Synthetic owner', password: randomUUID() });
    const user = (await db.query('SELECT id FROM staff.users LIMIT 1')).rows[0].id;
    const brand = (await db.query("INSERT INTO catalog.brands(name) VALUES('Synthetic storefront') RETURNING id")).rows[0].id;
    const id = randomUUID(), number = randomUUID(), hidden=randomUUID(), hiddenNumber=randomUUID();
    await db.query('BEGIN');
    await db.query('INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by) VALUES($1,$2,$3,$4,$5)',[id,brand,'Private title',number,user]);
    await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',[number,id,brand,'SYN-123']);
    await db.query('INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by) VALUES($1,$2,$3,$4,$5)',[hidden,brand,'Hidden title',hiddenNumber,user]);
    await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',[hiddenNumber,hidden,brand,'HIDDEN-999']);
    await db.query('COMMIT');
    const type=(await db.query("INSERT INTO taxonomy.part_types(name,created_by) VALUES('Panel',$1) RETURNING id",[user])).rows[0].id;
    const category=(await db.query("INSERT INTO taxonomy.categories(name,created_by) VALUES('Panels',$1) RETURNING id",[user])).rows[0].id;
    const param=(await db.query("SELECT id FROM specs.parameters WHERE name='Длина'")).rows[0].id;
    const digest=createHash('sha256').update('synthetic image').digest('hex');
    const bytes=Buffer.from('synthetic image');
    await db.query('INSERT INTO media.files(digest,image,thumbnail,width,height) VALUES($1,$2,$2,220,150)',[digest,bytes]);
    let publicMedia='',hiddenMedia='';
    for(const [part,article,title] of [[id,'SYN-123','Published panel'],[hidden,'HIDDEN-999','Hidden published panel']]) {
      const source=(await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by,decision,reviewed_by,reviewed_at)
        VALUES($1,$2,'Synthetic storefront',$3,'https://example.org/catalog','Synthetic catalogue','Panel length 100 mm',$4,'accepted',$4,now()) RETURNING id`,[part,brand,article,user])).rows[0].id;
      await db.query('INSERT INTO content.part_texts(part_id,language,name,short_description,updated_by,reviewed_by,reviewed_at) VALUES($1,\'ru\',$2,\'Panel\',$3,$3,now())',[part,title,user]);
      await db.query("INSERT INTO content.text_sources(part_id,language,source_id,source_revision) VALUES($1,'ru',$2,1)",[part,source]);
      await db.query('INSERT INTO taxonomy.part_type_assignments(part_id,type_id,created_by) VALUES($1,$2,$3)',[part,type,user]);
      await db.query('INSERT INTO taxonomy.part_categories(part_id,category_id,created_by,is_primary) VALUES($1,$2,$3,true)',[part,category,user]);
      await db.query(`INSERT INTO specs.part_values(part_id,parameter_id,kind,state,value,brand_id,brand_name,number,updated_by,reviewed_by,reviewed_at)
        VALUES($1,$2,'number','known','100',$3,'Synthetic storefront',$4,$5,$5,now())`,[part,param,brand,article,user]);
      await db.query('INSERT INTO specs.value_sources(part_id,parameter_id,source_id,source_revision) VALUES($1,$2,$3,1)',[part,param,source]);
      const item=(await db.query(`INSERT INTO media.items(part_id,kind,caption,file_digest,local_brand,local_number,decision,rights,rights_note,updated_by)
        VALUES($1,'photo','Photo',$2,'Synthetic storefront',$3,'exact','allowed','Synthetic rights',$4) RETURNING id`,[part,digest,article,user])).rows[0].id;
      if(part===id) publicMedia=item; else hiddenMedia=item;
      await db.query('INSERT INTO content.card_translations(phrase_key,part_id,context,source,value,updated_by) VALUES($1,$2,\'Подпись к изображению\',\'Photo\',$3,$4)',
        [createHash('sha256').update(JSON.stringify([part,'Подпись к изображению','Photo'])).digest('hex'),part,title,user]);
    }
    // A reviewed ignore exercises dictionary/rules access and conflict suppression in the preview.
    await db.query(`INSERT INTO specs.proposal_ignores(id,type_id,parameter_id,label,term_key,unit,value,actor_id)
      VALUES(gen_random_uuid(),$1,$2,'Длина','длина','мм','200',$3)`,[type,param,user]);
    await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,prompt_version,started_by,status,finished_at,result)
      VALUES($1,$2,'Synthetic storefront','SYN-123','specifications','ru','synthetic',16,$3,'completed',now(),$4)`,
      [id,brand,user,{attributes:[{parameter:'Длина',value:'200',unit:'мм',source_urls:['https://example.org/catalog']}]}]);
    const fitmentSource=(await db.query('SELECT id FROM evidence.part_sources WHERE part_id=$1',[id])).rows[0].id;
    const fitmentRun=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,prompt_version,started_by,status,finished_at,result)
      VALUES($1,$2,'Synthetic storefront','SYN-123','fitment','ru','synthetic',16,$3,'completed',now(),'{}') RETURNING id`,
      [id,brand,user])).rows[0].id;
    const action=(await db.query(`INSERT INTO fitment.actions(id,method,actor_id,rule,request,result)
      VALUES(gen_random_uuid(),'api',$1,'annual-fitment-v7','{}','{}') RETURNING id`,[user])).rows[0].id;
    const historicalCopy={ru:'Ранее утверждённое предупреждение. Сверьте VIN.',
      uk:'Раніше затверджене попередження. Звірте VIN.',needs_review:true};
    const fullCopy={ru:'Полная утверждённая формулировка.',uk:'Повне затверджене формулювання.',needs_review:false};
    const partialDetails={engine:'K20A',transmission:'МКПП',equipment:'Усиленное крепление'};
    const currentCopy=buyerFitment(partialDetails,null);
    for(const entry of [
      {model:'Historical incomplete',details:{...partialDetails,body:'https://private.example/condition',private_note:'PRIVATE-CONDITION'},copy:historicalCopy},
      {model:'Current incomplete',details:partialDetails,copy:currentCopy},
      {model:'Complete',details:{engine:'PRIVATE-FREE-TEXT'},copy:fullCopy},
      {model:'Manual',details:{engine:'K24A'},copy:null},
    ]) {
      const car=(await db.query("SELECT vehicles.register('Synthetic vehicle',$1,2024,$2) AS id",[entry.model,user])).rows[0].id;
      await db.query('INSERT INTO fitment.part_links(part_id,vehicle_id) VALUES($1,$2)',[id,car]);
      const claim=(await db.query(`INSERT INTO fitment.claims(part_id,vehicle_id,make,model,model_year,source_year_from,source_year_to,
        source_id,source_revision,run_id,details,note,verdict,decision,updated_by,revision)
        VALUES($1,$2,'Synthetic vehicle',$3,2024,2024,2024,$4,1,$5,$6,$7,'fits','confirmed',$8,2) RETURNING id`,
      [id,car,entry.model,fitmentSource,entry.copy?fitmentRun:null,entry.details,entry.copy?'PRIVATE-INTERNAL-NOTE':'',user])).rows[0].id;
      if(entry.copy) await db.query(`INSERT INTO fitment.changes(action_id,claim_id,part_id,vehicle_id,run_id,source_id,source_revision,
        revision_after,snapshot,public_text) VALUES($1,$2,$3,$4,$5,$6,1,2,'{}',$7)`,
      [action,claim,id,car,fitmentRun,fitmentSource,entry.copy]);
    }
    await db.query("INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason) VALUES($1,now(),$2,'Private reason')",[hidden,user]);
    await db.query('BEGIN');
    try {
      await provision.provisionRuntimeRole(db, randomBytes(24).toString('hex'));
      await db.query('SET LOCAL ROLE partsmarket_app');
      const c = db as unknown as pg.PoolClient;
      const list = await catalog(c,query.parse({q:'SYN-123'}));
      assert.equal(list?.items?.[0]?.id,id);
      const card = await catalog(c,query.parse({part:id,lang:'ru'}));
      assert.equal(card?.card?.number,'SYN-123');
      assert.equal(card?.card?.copy?.name,'Published panel');
      assert.equal(card?.card?.specifications[0]?.value,'100');
      assert.equal(card?.card?.paths[0]?.path[0],'Panels');
      assert.deepEqual(card?.card?.offer,{price_uah:null,availability:'unknown'});
      for(const lang of ['ru','uk'] as const) {
        const published=(await catalog(c,query.parse({part:id,lang})))?.card?.fitment;
        assert.ok(published);
        const historical=published.find(f=>f.model==='Historical incomplete');
        assert.ok(historical);
        assert.ok(historical.compatibility?.includes('K20A') && historical.compatibility.includes('МКПП'));
        assert.ok(historical.compatibility.includes(historicalCopy[lang]));
        assert.equal(published.find(f=>f.model==='Current incomplete')?.compatibility,currentCopy[lang]);
        assert.equal(published.find(f=>f.model==='Complete')?.compatibility,fullCopy[lang]);
        assert.equal(published.find(f=>f.model==='Manual')?.details.engine,'K24A');
        assert.doesNotMatch(JSON.stringify(published),/PRIVATE|private\.example|Усиленное крепление|known_conditions_rendered/);
      }
      assert.equal(await image(c,id,randomUUID(),true),undefined);
      assert.deepEqual(await image(c,id,publicMedia,true),bytes);
      assert.equal(await image(c,hidden,hiddenMedia,true),undefined);
      assert.equal(await catalog(c,query.parse({part:hidden})),undefined);
      assert.equal((await catalog(c,query.parse({q:'HIDDEN-999'})))?.total,0);
    } finally { await db.query('ROLLBACK'); }
    assert.deepEqual((await db.query('SELECT public_text FROM fitment.changes WHERE action_id=$1 ORDER BY claim_id',[action])).rows
      .map(row=>row.public_text).sort((a,b)=>a.ru.localeCompare(b.ru)),
    [historicalCopy,fullCopy,currentCopy].sort((a,b)=>a.ru.localeCompare(b.ru)));
  } finally {
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
