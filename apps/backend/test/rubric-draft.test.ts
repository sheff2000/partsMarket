import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp,rmdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { it } from 'node:test';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createApp } from '../src/app.js';
import { applyMigrations } from '../src/db/migrations.js';
import { createClient } from '../src/db/client.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { hashPassword } from '../src/password.js';
import { localize } from '../src/preview/translations.js';
import { startBridge } from '../src/mcp/bridge.js';

type Json = Record<string,any>;
const endpoint='/api/taxonomy/snapshots/rubric';
const phraseKey=(ru:string)=>createHash('sha256').update(JSON.stringify([null,'Рубрика',ru])).digest('hex');

it('approves only selected own rubric paths with ancestors and preserves existing categories, translations and card decisions', {timeout:120_000},async()=>{
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,server:Server|undefined,bridge:Server|undefined;
  let dir:string|undefined,mcp:Client|undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    await db.connect();
    await applyMigrations(db);
    await db.query('BEGIN');
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,3)');
      await provisionRuntimeRole(db,process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch(error) {await db.query('ROLLBACK');throw error;}
    pool=new pg.Pool(runtimeDatabaseConfig(database));
    const password=randomUUID();
    await bootstrapOwner(db,{login:'synthetic',displayName:'Synthetic manager',password});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic'")).rows[0].id;
    const readerId=(await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('rubric_reader','Synthetic reader',$1) RETURNING id`,[await hashPassword(password)])).rows[0].id;
    const group=(await db.query("INSERT INTO staff.groups(code,name) VALUES('rubric_read_only','Synthetic readers') RETURNING id")).rows[0].id;
    await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES($1,$2)',[readerId,group]);
    await db.query("INSERT INTO staff.group_permissions(group_id,permission_code) VALUES($1,'admin.access'),($1,'catalog.read')",[group]);
    server=(await createApp(pool)).listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const origin='http://127.0.0.1:'+address.port;
    function browser() {
      const cookies=new Map<string,string>();
      let csrf='';
      const request=async(path:string,method='GET',body?:Json,expected=200,withCsrf=true)=>{
        const headers:Record<string,string>={cookie:[...cookies].map(([k,v])=>k+'='+v).join('; ')};
        if(method!=='GET') {
          Object.assign(headers,{'content-type':'application/json',origin});
          if(withCsrf) headers['x-csrf-token']=csrf;
        }
        const response=await fetch(origin+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
        for(const cookie of response.headers.getSetCookie()) {
          const pair=cookie.split(';')[0]!,index=pair.indexOf('=');
          cookies.set(pair.slice(0,index),pair.slice(index+1));
        }
        const raw=await response.text();
        assert.equal(response.status,expected,raw);
        return JSON.parse(raw) as Json;
      };
      return {request,login:async(login:string)=>{
        csrf=(await request('/api/auth/csrf')).csrfToken;
        await request('/api/auth/login','POST',{login,password});
      }};
    }
    await browser().request(endpoint,'GET',undefined,401);
    const owner=browser(),reader=browser();
    await owner.login('synthetic');
    await reader.login('rubric_reader');
    const request=owner.request;
    const initial=await request(endpoint);
    assert.deepEqual(initial.summary,{total:218,approved:0});
    assert.equal(initial.nodes.length,218);
    assert.ok(initial.nodes.every((row:Json)=>row.category_id===null&&row.category_path===null));
    assert.equal((await reader.request(endpoint)).nodes.length,218);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.categories')).rows[0].n,0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.part_types')).rows[0].n,0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM content.card_translations')).rows[0].n,0);
    const fullDraft=await request(endpoint+'/preview','POST',{codes:initial.nodes.map((row:Json)=>row.code)});
    assert.deepEqual(fullDraft.summary,{selected:218,ancestors:0,create:218,existing:0,approved:0});
    assert.deepEqual(fullDraft.conflicts,[]);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.categories')).rows[0].n,0);
    const node=(data:Json,code:string)=>{
      const found=data.nodes.find((row:Json)=>row.code===code);
      assert.ok(found,code);
      return found as Json;
    };
    const engine=node(initial,'engine'),aux=node(initial,'engine.aux'),belt=node(initial,'engine.aux.belts');
    assert.equal(engine.parent_code,null);
    assert.equal(aux.parent_code,engine.code);
    assert.equal(belt.parent_code,aux.code);
    const codes=[belt.code];
    await request(endpoint+'/preview','POST',{codes:[belt.code,belt.code]},400);
    await request(endpoint+'/preview','POST',{codes:[]},400);
    await request(endpoint+'/preview','POST',{codes:['nonexistent.synthetic.node']},400);
    const sibling=node(initial,'engine.aux.pulleys');
    await request(endpoint+'/'+belt.code,'PUT',{revision:belt.revision,ru:sibling.ru,uk:belt.uk},409);
    await request(endpoint+'/'+belt.code,'PUT',{revision:belt.revision,ru:belt.ru,uk:sibling.uk},409);
    const readPlan=await reader.request(endpoint+'/preview','POST',{codes:[engine.code,belt.code]});
    assert.equal(readPlan.summary.selected,2);
    assert.equal(readPlan.summary.ancestors,1);
    assert.equal(readPlan.summary.create,3);
    await reader.request(endpoint+'/'+belt.code,'PUT',{revision:belt.revision,ru:belt.ru,uk:belt.uk},403);
    await request(endpoint+'/'+belt.code,'PUT',{revision:belt.revision,ru:belt.ru,uk:belt.uk},403,false);

    // A real category already exists, with an independently approved translation.
    const root=(await request('/api/taxonomy/categories','POST',{
      name:engine.ru,parent_id:null,description:'Manually reviewed category',sort_order:91,
    })).category;
    const oldRoot=(await db.query('SELECT * FROM taxonomy.categories WHERE id=$1',[root.id])).rows[0];
    const existingUa='Силовий агрегат';
    assert.notEqual(engine.uk,existingUa);
    await db.query(`INSERT INTO content.card_translations(phrase_key,context,source,value,updated_by)
      VALUES($1,'Рубрика',$2,$3,$4)`,[phraseKey(engine.ru),engine.ru,existingUa,actor]);
    const oldTranslation=(await db.query('SELECT * FROM content.card_translations WHERE phrase_key=$1',[phraseKey(engine.ru)])).rows[0];

    // Existing classification and unclassified cards must be left entirely alone.
    const type=(await request('/api/taxonomy/types','POST',{name:'Synthetic type',category_ids:[root.id]})).type;
    const brand=(await request('/api/catalog/brands','POST',{name:'Synthetic brand'})).brand;
    const classified=(await request('/api/catalog/parts','POST',{brand_id:brand.id,name:'Synthetic classified part',number:'RB-01',variants:[]})).part;
    const untouched=(await request('/api/catalog/parts','POST',{brand_id:brand.id,name:'Synthetic unclassified part',number:'RB-02',variants:[]})).part;
    await request('/api/taxonomy/parts/'+classified.id,'PUT',{revision:'0',part_revision:classified.revision,
      type_id:type.id,category_ids:[root.id],primary_id:root.id});
    const catalogState=async()=> (await db.query(`SELECT
      (SELECT coalesce(jsonb_agg(x ORDER BY id),'[]') FROM catalog.parts x) AS parts,
      (SELECT coalesce(jsonb_agg(x ORDER BY id),'[]') FROM taxonomy.part_types x) AS types,
      (SELECT coalesce(jsonb_agg(x ORDER BY part_id),'[]') FROM taxonomy.part_type_assignments x) AS assignments,
      (SELECT coalesce(jsonb_agg(x ORDER BY part_id,category_id),'[]') FROM taxonomy.part_categories x) AS part_categories,
      (SELECT coalesce(jsonb_agg(x ORDER BY type_id,category_id),'[]') FROM taxonomy.type_categories x) AS type_categories,
      (SELECT coalesce(jsonb_agg(x),'[]') FROM enrichment.runs x) AS runs`)).rows[0];
    const before=await catalogState();
    const categoryCount=async()=> (await db.query('SELECT count(*)::int AS n FROM taxonomy.categories')).rows[0].n;

    const conflicted=await request(endpoint+'/preview','POST',{codes});
    assert.equal(conflicted.summary.selected,1);
    assert.equal(conflicted.summary.ancestors,2);
    assert.ok(conflicted.conflicts.length>0);
    assert.equal(conflicted.items.find((item:Json)=>item.code===engine.code).status,'existing');
    await request(endpoint+'/approve','POST',{codes,token:conflicted.token},409);
    assert.equal(await categoryCount(),1);
    assert.deepEqual((await db.query('SELECT * FROM content.card_translations WHERE phrase_key=$1',[oldTranslation.phrase_key])).rows[0],oldTranslation);

    const changedRoot=(await request(endpoint+'/'+engine.code,'PUT',{revision:engine.revision,ru:engine.ru,uk:existingUa})).node;
    assert.equal(changedRoot.uk,existingUa);
    assert.notEqual(changedRoot.revision,engine.revision);
    await request(endpoint+'/'+engine.code,'PUT',{revision:engine.revision,ru:engine.ru,uk:'Застаріле редагування'},409);
    const beforeEdit=await request(endpoint+'/preview','POST',{codes});
    assert.deepEqual(beforeEdit.conflicts,[]);
    assert.deepEqual(beforeEdit.summary,{selected:1,ancestors:2,create:2,existing:1,approved:0});
    const byCode=(preview:Json,code:string)=>preview.items.find((item:Json)=>item.code===code) as Json;
    assert.equal(byCode(beforeEdit,engine.code).implicit,true);
    assert.equal(byCode(beforeEdit,aux.code).implicit,true);
    assert.equal(byCode(beforeEdit,belt.code).implicit,false);
    const changedBelt=(await request(endpoint+'/'+belt.code,'PUT',{revision:belt.revision,
      ru:'Ремни вспомогательных агрегатов',uk:'Ремені допоміжних агрегатів'})).node;
    assert.notEqual(changedBelt.revision,belt.revision);
    await request(endpoint+'/approve','POST',{codes,token:beforeEdit.token},409);
    assert.equal(await categoryCount(),1);

    // A category created manually between calculation and commit invalidates the preview.
    const beforeExisting=await request(endpoint+'/preview','POST',{codes});
    const middle=(await request('/api/taxonomy/categories','POST',{name:aux.ru,parent_id:root.id,description:'Existing intermediate branch',sort_order:92})).category;
    const oldMiddle=(await db.query('SELECT * FROM taxonomy.categories WHERE id=$1',[middle.id])).rows[0];
    await request(endpoint+'/approve','POST',{codes,token:beforeExisting.token},409);
    assert.equal(await categoryCount(),2);
    const preview=await request(endpoint+'/preview','POST',{codes});
    assert.deepEqual(preview.conflicts,[]);
    assert.deepEqual(preview.summary,{selected:1,ancestors:2,create:1,existing:2,approved:0});
    assert.equal(byCode(preview,engine.code).category_id,root.id);
    assert.equal(byCode(preview,aux.code).category_id,middle.id);
    assert.deepEqual(byCode(preview,belt.code).path,[engine.ru,aux.ru,changedBelt.ru]);
    await reader.request(endpoint+'/approve','POST',{codes,token:preview.token},403);
    await request(endpoint+'/approve','POST',{codes,token:preview.token},403,false);
    assert.equal(await categoryCount(),2);
    const approved=await request(endpoint+'/approve','POST',{codes,token:preview.token});
    assert.deepEqual(approved,{created:1,existing:2,approved:0});
    assert.equal(await categoryCount(),3);
    assert.deepEqual(await catalogState(),before);
    assert.deepEqual((await db.query('SELECT * FROM taxonomy.categories WHERE id=$1',[root.id])).rows[0],oldRoot);
    assert.deepEqual((await db.query('SELECT * FROM taxonomy.categories WHERE id=$1',[middle.id])).rows[0],oldMiddle);
    assert.deepEqual((await db.query('SELECT * FROM content.card_translations WHERE phrase_key=$1',[oldTranslation.phrase_key])).rows[0],oldTranslation);

    const final=await request(endpoint);
    assert.deepEqual(final.summary,{total:218,approved:3});
    assert.equal(node(final,engine.code).category_id,root.id);
    assert.equal(node(final,aux.code).category_id,middle.id);
    const mapped=node(final,belt.code);
    assert.ok(mapped.category_id);
    assert.equal(mapped.category_path,[engine.ru,aux.ru,changedBelt.ru].join(' / '));
    assert.equal((await db.query('SELECT parent_id FROM taxonomy.categories WHERE id=$1',[mapped.category_id])).rows[0].parent_id,middle.id);
    assert.ok(final.nodes.filter((row:Json)=>!codes.includes(row.code)&&row.code!==engine.code&&row.code!==aux.code)
      .every((row:Json)=>row.category_id===null));
    await request(endpoint+'/'+belt.code,'PUT',{revision:mapped.revision,ru:'Запрещённое изменение',uk:'Заборонена зміна'},409);
    await request(endpoint+'/approve','POST',{codes,token:preview.token},409);

    // Verified dictionary keys are exactly those consumed by the existing Ukrainian card projection.
    const dictionary=(await db.query('SELECT part_id,context,source,value FROM content.card_translations ORDER BY source')).rows;
    assert.deepEqual(dictionary.map(row=>[row.source,row.value]).sort(),[
      [engine.ru,existingUa],[aux.ru,aux.uk],[changedBelt.ru,changedBelt.uk],
    ].sort());
    assert.ok(dictionary.every(row=>row.part_id===null&&row.context==='Рубрика'));
    const c=await pool.connect();
    try {
      const card={brand:brand.name,number:'RB-02',type:null,paths:[{path:[engine.ru,aux.ru,changedBelt.ru]}],
        identification:[],specifications:[],media:[],fitment:[],relations:[]};
      const translated=await localize(c,untouched.id,card,[]);
      assert.deepEqual(translated.uk.paths,[{path:[existingUa,aux.uk,changedBelt.uk]}]);
    } finally {c.release();}
    const again=await request(endpoint+'/preview','POST',{codes});
    assert.deepEqual(again.summary,{selected:1,ancestors:2,create:0,existing:0,approved:3});
    const repeat=await request(endpoint+'/approve','POST',{codes,token:again.token});
    assert.deepEqual(repeat,{created:0,existing:0,approved:3});
    assert.equal(await categoryCount(),3);
    assert.deepEqual(await catalogState(),before);

    // An intentionally empty shared translation is also an existing decision.
    const fuel=node(final,'fuel');
    await db.query(`INSERT INTO content.card_translations(phrase_key,context,source,value,updated_by)
      VALUES($1,'Рубрика',$2,'',$3)`,[phraseKey(fuel.ru),fuel.ru,actor]);
    const emptyDecision=await request(endpoint+'/preview','POST',{codes:[fuel.code]});
    assert.ok(emptyDecision.conflicts.length>0);
    await request(endpoint+'/approve','POST',{codes:[fuel.code],token:emptyDecision.token},409);
    const preserved=await db.query('SELECT value,revision FROM content.card_translations WHERE phrase_key=$1',[phraseKey(fuel.ru)]);
    assert.deepEqual(preserved.rows,[{value:'',revision:'1'}]);
    assert.equal(await categoryCount(),3);
    assert.equal((await request(endpoint)).summary.approved,3);
    assert.deepEqual(await catalogState(),before);

    // A manager can link a project node to an existing actual category with another name.
    const actualOne=(await request('/api/taxonomy/categories','POST',{
      name:'Кузов и Составляющие',parent_id:null,description:'Existing body directory',sort_order:93,
    })).category;
    const actualTwo=(await request('/api/taxonomy/categories','POST',{
      name:'Кузовные элементы тестовые',parent_id:null,description:'Another existing body directory',sort_order:94,
    })).category;
    const projectBeforeLink=await request(endpoint);
    const body=node(projectBeforeLink,'body'), bumpers=node(projectBeforeLink,'body.bumpers'), grilles=node(projectBeforeLink,'body.grilles');
    assert.equal(body.ru,'Кузов');
    assert.equal(body.category_id,null);
    const actualChoice=(id:string,data:Json=projectBeforeLink)=>{
      const choice=data.catalog.find((entry:Json)=>entry.id===id);
      assert.ok(choice,id);
      return choice as Json;
    };
    assert.deepEqual(actualChoice(actualOne.id),{id:actualOne.id,path:actualOne.name,names:[actualOne.name],revision:actualOne.revision});
    const link=(code:string,revision:string,category_id:string,category_revision:string,expected=200)=>
      request(endpoint+'/'+code+'/link','POST',{revision,category_id,category_revision},expected);
    const linkPayload={revision:body.revision,category_id:actualOne.id,category_revision:actualChoice(actualOne.id).revision};
    await reader.request(endpoint+'/'+body.code+'/link','POST',linkPayload,403);
    await request(endpoint+'/'+body.code+'/link','POST',linkPayload,403,false);
    await link(body.code,'999999',actualOne.id,actualOne.revision,409);
    await link(body.code,body.revision,actualOne.id,'999999',409);
    await link(body.code,body.revision,randomUUID(),'1',404);
    const liveDirectory=async()=> (await db.query(`SELECT
      (SELECT coalesce(jsonb_agg(x ORDER BY id),'[]') FROM taxonomy.categories x) AS categories,
      (SELECT coalesce(jsonb_agg(x ORDER BY phrase_key),'[]') FROM content.card_translations x) AS translations`)).rows[0];
    const beforeLink=await liveDirectory();
    const linkedBody=(await link(body.code,body.revision,actualOne.id,actualOne.revision)).node;
    assert.equal(linkedBody.category_id,actualOne.id);
    assert.equal(linkedBody.category_path,actualOne.name);
    assert.equal(linkedBody.ru,body.ru);
    assert.equal(linkedBody.uk,body.uk);
    assert.notEqual(linkedBody.revision,body.revision);
    assert.deepEqual(await liveDirectory(),beforeLink);
    assert.deepEqual(await catalogState(),before);
    // The same actual category cannot be claimed by another recommended node.
    await link(grilles.code,grilles.revision,actualOne.id,actualOne.revision,409);
    assert.equal(node(await request(endpoint),grilles.code).category_id,null);

    const bumperPlan=await request(endpoint+'/preview','POST',{codes:[bumpers.code]});
    assert.deepEqual(bumperPlan.conflicts,[]);
    assert.equal(byCode(bumperPlan,body.code).status,'approved');
    assert.equal(byCode(bumperPlan,body.code).category_id,actualOne.id);
    assert.deepEqual(byCode(bumperPlan,bumpers.code).path,[actualOne.name,bumpers.ru]);
    assert.equal(byCode(bumperPlan,bumpers.code).status,'create');
    assert.deepEqual(await request(endpoint+'/approve','POST',{codes:[bumpers.code],token:bumperPlan.token}),
      {created:1,existing:0,approved:1});
    const linkedBumpers=node(await request(endpoint),bumpers.code);
    assert.ok(linkedBumpers.category_id);
    assert.equal((await db.query('SELECT parent_id FROM taxonomy.categories WHERE id=$1',[linkedBumpers.category_id])).rows[0].parent_id,actualOne.id);

    dir=await mkdtemp('/tmp/pm-rubric-link-');
    const socket=dir+'/test.sock';
    bridge=await startBridge(pool,socket,[]);
    mcp=new Client({name:'partsmarket-rubric-link-test',version:'1'});
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:['--import','tsx','apps/backend/src/mcp/stdio.ts',socket]}));
    async function recommended(query:string) {
      const response=await mcp!.callTool({name:'get_taxonomy_references',arguments:{query,limit:20}});
      const content=response.content[0];
      assert.ok(content?.type==='text');
      assert.equal(!!response.isError,false,content.text);
      return JSON.parse(content.text).recommended_paths as Json[];
    }
    assert.ok((await recommended(bumpers.ru)).some(item=>item.category_id===linkedBumpers.category_id&&
      item.state==='existing'&&JSON.stringify(item.path)===JSON.stringify([actualOne.name,bumpers.ru])));
    assert.ok((await recommended(grilles.ru)).some(item=>item.state==='proposed'&&
      JSON.stringify(item.path)===JSON.stringify([actualOne.name,grilles.ru])));

    // Rebinding the parent preserves all previously approved descendants and their actual card assignments.
    const bodyType=(await request('/api/taxonomy/types','POST',{name:'Synthetic body type',category_ids:[linkedBumpers.category_id]})).type;
    await request('/api/taxonomy/parts/'+untouched.id,'PUT',{revision:'0',part_revision:untouched.revision,
      type_id:bodyType.id,category_ids:[linkedBumpers.category_id],primary_id:linkedBumpers.category_id});
    const beforeRelink=await liveDirectory(),beforeRelinkCards=await catalogState(),beforeRelinkProject=await request(endpoint);
    const previousPlan=await request(endpoint+'/preview','POST',{codes:[grilles.code]});
    assert.deepEqual(byCode(previousPlan,grilles.code).path,[actualOne.name,grilles.ru]);
    await link(body.code,body.revision,actualTwo.id,actualTwo.revision,409);
    const relinked=(await link(body.code,linkedBody.revision,actualTwo.id,actualTwo.revision)).node;
    assert.equal(relinked.category_id,actualTwo.id);
    assert.equal(relinked.category_path,actualTwo.name);
    assert.equal(relinked.ru,body.ru);
    assert.equal(relinked.uk,body.uk);
    const afterRelinkProject=await request(endpoint);
    assert.deepEqual(afterRelinkProject.nodes.filter((row:Json)=>row.code!==body.code),
      beforeRelinkProject.nodes.filter((row:Json)=>row.code!==body.code));
    assert.deepEqual(await liveDirectory(),beforeRelink);
    assert.deepEqual(await catalogState(),beforeRelinkCards);
    await request(endpoint+'/approve','POST',{codes:[grilles.code],token:previousPlan.token},409);
    const grillePlan=await request(endpoint+'/preview','POST',{codes:[grilles.code]});
    assert.deepEqual(grillePlan.conflicts,[]);
    assert.deepEqual(byCode(grillePlan,grilles.code).path,[actualTwo.name,grilles.ru]);
    assert.equal(byCode(grillePlan,grilles.code).status,'create');
    const existingChildPlan=await request(endpoint+'/preview','POST',{codes:[bumpers.code]});
    assert.equal(byCode(existingChildPlan,bumpers.code).category_id,linkedBumpers.category_id);
    assert.deepEqual(byCode(existingChildPlan,bumpers.code).path,[actualOne.name,bumpers.ru]);
    assert.ok((await recommended(grilles.ru)).some(item=>item.state==='proposed'&&
      JSON.stringify(item.path)===JSON.stringify([actualTwo.name,grilles.ru])));
    assert.ok((await recommended(bumpers.ru)).some(item=>item.category_id===linkedBumpers.category_id&&
      JSON.stringify(item.path)===JSON.stringify([actualOne.name,bumpers.ru])));
    await request(endpoint+'/approve','POST',{codes:[grilles.code],token:grillePlan.token});
    const linkedGrilles=node(await request(endpoint),grilles.code);
    assert.equal((await db.query('SELECT parent_id FROM taxonomy.categories WHERE id=$1',[linkedGrilles.category_id])).rows[0].parent_id,actualTwo.id);
    assert.deepEqual(await catalogState(),beforeRelinkCards);
  } finally {
    if(mcp) await mcp.close();
    if(bridge) await new Promise<void>(resolve=>bridge!.close(()=>resolve()));
    if(dir) await rmdir(dir);
    if(server) await new Promise<void>(resolve=>server!.close(()=>resolve()));
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
