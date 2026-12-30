import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { insertPart } from '../src/catalog/store.js';
import { createClient, databaseConfig } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { drainResearch, startResearchWorker, type ResearchOptions } from '../src/enrichment/queue.js';
import { hashPassword } from '../src/password.js';
import { createApp } from '../src/app.js';

const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const brand = 'Synthetic Queue Brand';
let admin: pg.Client;
let db: pg.Client;
let pool: pg.Pool;
let created = false;
let connected = false;
let owner: string;
let brandId: string;

async function addRun(number: string, dispatched = false) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const part = await insertPart(c, { brand_id: brandId, number, name: 'Synthetic part' }, owner);
    const run = (await c.query<{id: string}>(`INSERT INTO enrichment.runs
      (part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,dispatched_at)
      VALUES($1,$2,$3,$4,'text','ru','gpt-5.4-mini',$5,2,CASE WHEN $6 THEN clock_timestamp() ELSE NULL END)
      RETURNING id`, [part, brandId, brand, number, owner, dispatched])).rows[0]!;
    await c.query('COMMIT');
    return run.id;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  } finally { c.release(); }
}

async function state(id: string) {
  return (await db.query<{status: string; dispatched_at: Date | null; error: string | null}>(
    'SELECT status,dispatched_at,error FROM enrichment.runs WHERE id=$1', [id])).rows[0]!;
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 3000;
  while (!await check() && Date.now() < deadline) await delay(20);
  assert.ok(await check(), 'the research worker did not make progress');
}

function provider(calls: string[]): ResearchOptions {
  return { credentials: {read: async () => 'synthetic-key'}, request: async (_url, init) => {
    const body=JSON.parse(String(init?.body));
    const {part_number:number}=JSON.parse(body.input);
    calls.push(number);
    const documented=body.text.format.schema.properties.sources.items.required.includes('brand');
    const source = {url: 'https://example.org/part', source_name: 'Synthetic catalog', original_name: 'Filter', findings: 'Filter',
      ...(documented?{brand,number,origin:'catalog'}:{})};
    return Response.json({status: 'completed', output: [
      {type: 'web_search_call', status: 'completed', action: {url: source.url}},
      {type: 'message', content: [{type: 'output_text', text: JSON.stringify({name: 'Фильтр', aliases: [], short_description: 'Фильтр',
        description: '', sources: [source], uncertainty: ''})}]},
    ]});
  }};
}

describe('isolated paid research queue recovery', { timeout: 30000 }, () => {
  before(async () => {
    assert.match(database, /^partsmarket_test_[0-9a-f]{32}$/);
    assert.notEqual(database, process.env.POSTGRES_DB);
    admin = createClient('postgres');
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    db = createClient(database);
    await db.connect();
    connected = true;
    await applyMigrations(db);
    owner = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('queue_owner','Synthetic queue owner',$1) RETURNING id`, [await hashPassword('synthetic-password')])).rows[0].id;
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='super_admin'", [owner]);
    brandId = (await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id', [brand])).rows[0].id;
    await db.query('UPDATE enrichment.settings SET enabled=true');
    pool = new pg.Pool(databaseConfig(database));
  });

  after(async () => {
    if (pool) await pool.end();
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('recovers waiting runs after both previously dispatched slots expire without sending them twice', async () => {
    const sent = await Promise.all([addRun('RESTART-A', true), addRun('RESTART-B', true)]);
    const waiting = await addRun('RESTART-C');
    const calls: string[] = [];
    const worker = startResearchWorker(pool, provider(calls), 20);
    try {
      await delay(100);
      assert.deepEqual(calls, []);
      assert.equal((await state(waiting)).dispatched_at, null);
      // Simulate the passage of five minutes after a quick process restart.
      await db.query("UPDATE enrichment.runs SET dispatched_at=clock_timestamp()-interval '6 minutes' WHERE id=ANY($1::uuid[])", [sent]);
      await until(async () => (await state(waiting)).status !== 'running');
      assert.equal((await state(waiting)).status, 'completed');
      for (const old of sent) {
        const row = await state(old);
        assert.equal(row.status, 'failed');
        assert.match(row.error ?? '', /Время ожидания/);
        assert.ok(row.dispatched_at);
      }
      assert.deepEqual(calls, ['RESTART-C']);
    } finally { await worker.stop(); }
  });

  it('limits concurrent calls to two, waits for them to finish and leaves unclaimed work for the next start', async () => {
    const first = await addRun('STOP-A');
    const second = await addRun('STOP-B');
    const waiting = await addRun('STOP-C');
    const calls: string[] = [];
    const mock = provider(calls);
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const worker = startResearchWorker(pool, {...mock, request: async (url, init) => {
      const result = await mock.request!(url, init);
      await gate;
      return result;
    }}, 20);
    try {
      await until(async () => calls.length >= 2);
      worker.wake();
      await delay(100);
      assert.deepEqual([...calls].sort(), ['STOP-A', 'STOP-B']);
      assert.equal((await state(waiting)).dispatched_at, null);
      let stopped = false;
      const stoppedPromise = worker.stop().then(() => { stopped = true; });
      worker.wake();
      await delay(50);
      assert.equal(stopped, false);
      release();
      await stoppedPromise;
      assert.equal((await state(first)).status, 'completed');
      assert.equal((await state(second)).status, 'completed');
      assert.equal((await state(waiting)).dispatched_at, null);
      assert.deepEqual([...calls].sort(), ['STOP-A', 'STOP-B']);

      const restarted = startResearchWorker(pool, mock, 20);
      try {
        await until(async () => (await state(waiting)).status !== 'running');
        assert.equal((await state(waiting)).status, 'completed');
        assert.deepEqual([...calls].sort(), ['STOP-A', 'STOP-B', 'STOP-C']);
      } finally { await restarted.stop(); }
    } finally {
      release();
      await worker.stop();
    }
  });

  it('does not time out live provider calls when an independent worker recovers expired runs', async () => {
    const first = await addRun('LIVE-A');
    const second = await addRun('LIVE-B');
    const waiting = await addRun('LIVE-C');
    const calls: string[] = [];
    const mock = provider(calls);
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const worker = startResearchWorker(pool, {...mock, request: async (url, init) => {
      const result = await mock.request!(url, init);
      await gate;
      return result;
    }}, 20);
    let recovery: ReturnType<typeof startResearchWorker>|undefined;
    try {
      await until(async () => calls.length >= 2);
      await db.query("UPDATE enrichment.runs SET dispatched_at=clock_timestamp()-interval '6 minutes' WHERE id=ANY($1::uuid[])", [[first,second]]);
      recovery = startResearchWorker(pool, mock, 20);
      await delay(150);
      assert.deepEqual([...calls].sort(), ['LIVE-A','LIVE-B']);
      assert.equal((await state(first)).status, 'running');
      assert.equal((await state(second)).status, 'running');
      assert.equal((await state(waiting)).dispatched_at, null);
      release();
      await until(async () => (await state(waiting)).status === 'completed');
      assert.equal((await state(first)).status,'completed');
      assert.equal((await state(second)).status,'completed');
      assert.deepEqual([...calls].sort(), ['LIVE-A','LIVE-B','LIVE-C']);
    } finally {
      release();
      await Promise.all([worker.stop(), recovery?.stop()]);
    }
  });

  it('cancels the provider call on connection loss and later fails its reservation without repeating it', async () => {
    const lostRun = await addRun('LOST-A');
    const calls: string[] = [];
    const mock = provider(calls);
    let aborted = false;
    let release: () => void = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const worker = startResearchWorker(pool, {...mock, request: async (url, init) => {
      const result = await mock.request!(url, init);
      const number = JSON.parse(JSON.parse(String(init?.body)).input).part_number;
      if (number !== 'LOST-A') return result;
      assert.ok(init?.signal);
      const signal = init.signal;
      await Promise.race([gate,new Promise<never>((_resolve,reject) => {
        const abort = () => { aborted = true; reject(signal.reason); };
        if (signal.aborted) abort();
        else signal.addEventListener('abort',abort,{once:true});
      })]);
      return result;
    }},20);
    try {
      await until(async () => calls.length === 1);
      const holders = await db.query<{pid: number}>(`WITH key AS (
        SELECT hashtextextended('research-run:'||$1::uuid::text,742011) AS k
      ) SELECT l.pid FROM pg_locks l CROSS JOIN key
      WHERE l.locktype='advisory' AND l.objsubid=1 AND l.granted
        AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND l.classid::bigint=((key.k>>32)&4294967295)
        AND l.objid::bigint=(key.k&4294967295)`,[lostRun]);
      assert.equal(holders.rowCount,1);
      const ended=await db.query<{terminated: boolean}>('SELECT pg_terminate_backend($1) AS terminated',[holders.rows[0]!.pid]);
      assert.equal(ended.rows[0]!.terminated,true);
      await until(async () => aborted);
      assert.equal((await state(lostRun)).status,'running');
      await db.query("UPDATE enrichment.runs SET dispatched_at=clock_timestamp()-interval '6 minutes' WHERE id=$1",[lostRun]);
      const waiting=await addRun('LOST-B');
      await until(async () => (await state(waiting)).status==='completed');
      const old=await state(lostRun);
      assert.equal(old.status,'failed');
      assert.match(old.error??'',/Время ожидания/);
      assert.deepEqual(calls,['LOST-A','LOST-B']);
    } finally {
      release();
      await worker.stop();
    }
  });

  it('parks ordinary orders deferred after enqueue and dispatches them only after restoration', async () => {
    const parked = await addRun('DEFER-A');
    const other = await addRun('DEFER-B');
    await db.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
      SELECT part_id,clock_timestamp(),$2,'Synthetic deferral' FROM enrichment.runs WHERE id=$1`,[parked,owner]);
    const calls:string[]=[];
    const worker=startResearchWorker(pool,provider(calls),20);
    try {
      await until(async()=>(await state(other)).status==='completed');
      assert.equal((await state(parked)).dispatched_at,null);
      assert.deepEqual(calls,['DEFER-B']);
      await db.query(`UPDATE catalog.part_deferrals SET deferred_at=NULL,deferred_by=NULL,reason=NULL,revision=revision+1
        WHERE part_id=(SELECT part_id FROM enrichment.runs WHERE id=$1)`,[parked]);
      await until(async()=>(await state(parked)).status==='completed');
      assert.deepEqual(calls,['DEFER-B','DEFER-A']);
    } finally { await worker.stop(); }
  });

  it('releases an ordinary reservation if the card is deferred during preparation before any provider call', async () => {
    const id=await addRun('PREPARE-DEFER');
    let prepare=false;
    let release:()=>void=()=>{};
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const calls:string[]=[];
    const worker=startResearchWorker(pool,{...provider(calls),credentials:{read:async()=>{
      prepare=true;
      await gate;
      return 'synthetic-key';
    }}},20);
    try {
      await until(async()=>prepare);
      assert.ok((await state(id)).dispatched_at);
      await db.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
        SELECT part_id,clock_timestamp(),$2,'Synthetic deferral in preparation' FROM enrichment.runs WHERE id=$1`,[id,owner]);
      release();
      await until(async()=>(await state(id)).dispatched_at===null);
      assert.equal((await state(id)).status,'running');
      assert.deepEqual(calls,[]);
      await db.query(`UPDATE catalog.part_deferrals SET deferred_at=NULL,deferred_by=NULL,reason=NULL,revision=revision+1
        WHERE part_id=(SELECT part_id FROM enrichment.runs WHERE id=$1)`,[id]);
      await until(async()=>(await state(id)).status==='completed');
      assert.deepEqual(calls,['PREPARE-DEFER']);
    } finally {
      release();
      await worker.stop();
    }
  });

  it('keeps the paid result and its original sources if the manager defers the card after dispatch', async () => {
    const id=await addRun('SENT-DEFER');
    const calls:string[]=[];
    const mock=provider(calls);
    let release:()=>void=()=>{};
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const worker=startResearchWorker(pool,{...mock,request:async(url,init)=>{
      const response=await mock.request!(url,init);
      await gate;
      return response;
    }},20);
    try {
      await until(async()=>calls.length===1);
      await db.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
        SELECT part_id,clock_timestamp(),$2,'Synthetic deferral after dispatch' FROM enrichment.runs WHERE id=$1`,[id,owner]);
      release();
      await until(async()=>(await state(id)).status==='completed');
      assert.deepEqual(calls,['SENT-DEFER']);
      assert.ok((await state(id)).dispatched_at);
      assert.equal((await db.query('SELECT FROM evidence.part_sources WHERE run_id=$1',[id])).rowCount,1);
      assert.equal((await db.query(`SELECT FROM catalog.part_deferrals d JOIN enrichment.runs r ON r.part_id=d.part_id
        WHERE r.id=$1 AND d.deferred_at IS NOT NULL`,[id])).rowCount,1);
    } finally {
      release();
      await worker.stop();
    }
  });

  it('continues other paid work while an earlier card is locked by an editor', async () => {
    const locked=await addRun('LOCKED-EDIT');
    const waiting=await addRun('LOCKED-NEXT');
    const calls:string[]=[];
    await db.query('BEGIN');
    await db.query('SELECT p.id FROM catalog.parts p JOIN enrichment.runs r ON r.part_id=p.id WHERE r.id=$1 FOR UPDATE OF p',[locked]);
    const worker=startResearchWorker(pool,provider(calls),20);
    try {
      await until(async()=>(await state(waiting)).status==='completed');
      assert.equal((await state(locked)).dispatched_at,null);
      assert.deepEqual(calls,['LOCKED-NEXT']);
      await db.query('COMMIT');
      await until(async()=>(await state(locked)).status==='completed');
      assert.deepEqual(calls,['LOCKED-NEXT','LOCKED-EDIT']);
    } finally {
      await db.query('ROLLBACK');
      await worker.stop();
    }
  });

  it('reauthorizes only the same paused order through a specific-card request, and preserves active aged calls', async () => {
    const live=await addRun('HTTP-LIVE');
    const calls:string[]=[];
    const mock=provider(calls);
    let release:()=>void=()=>{};
    const gate=new Promise<void>(resolve=>{release=resolve;});
    let active=true;
    const drain=drainResearch(pool,{...mock,request:async(url,init)=>{
      const result=await mock.request!(url,init);
      await gate;
      return result;
    }},()=>active);
    const app=await createApp(pool,{research:{...mock,wake:()=>{}}});
    const server=app.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const origin='http://127.0.0.1:'+address.port;
    const cookies=new Map<string,string>();
    let csrf='';
    async function request(path:string,method='GET',body?:object) {
      const response=await fetch(origin+path,{method,headers:{
        cookie:[...cookies].map(([name,value])=>name+'='+value).join('; '),
        ...(method==='GET'?{}:{'content-type':'application/json','x-csrf-token':csrf,origin}),
      },...(body?{body:JSON.stringify(body)}:{})});
      for(const cookie of response.headers.getSetCookie()) {
        const item=cookie.split(';')[0]!;
        const i=item.indexOf('=');
        cookies.set(item.slice(0,i),item.slice(i+1));
      }
      const data=await response.json();
      return {status:response.status,data};
    }
    async function partInfo(id:string) {
      return (await db.query(`SELECT p.id,p.revision part_revision,b.revision brand_revision
        FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id WHERE r.id=$1`,[id])).rows[0];
    }
    async function defer(id:string) {
      await db.query(`INSERT INTO catalog.part_deferrals(part_id,deferred_at,deferred_by,reason)
        SELECT part_id,clock_timestamp(),$2,'Synthetic deferral' FROM enrichment.runs WHERE id=$1`,[id,owner]);
    }
    let same:string|undefined,conflict:string|undefined,fresh:string|undefined;
    try {
      await until(async()=>calls.length===1);
      await db.query("UPDATE enrichment.runs SET dispatched_at=clock_timestamp()-interval '6 minutes' WHERE id=$1",[live]);
      csrf=(await request('/api/auth/csrf')).data.csrfToken;
      assert.equal((await request('/api/auth/login','POST',{login:'queue_owner',password:'synthetic-password'})).status,200);
      same=await addRun('HTTP-SAME');
      conflict=await addRun('HTTP-CONFLICT');
      fresh=await addRun('HTTP-NEW');
      await db.query('UPDATE enrichment.runs SET prompt_version=14,batch_id=gen_random_uuid() WHERE id=ANY($1::uuid[])',[[same,conflict]]);
      await db.query("UPDATE enrichment.runs SET status='failed',finished_at=clock_timestamp(),error='Synthetic prior run' WHERE id=$1",[fresh]);
      for(const id of [same,conflict,fresh]) await defer(id);
      const samePart=await partInfo(same);
      const media=(await db.query<{id:string}>(`INSERT INTO enrichment.runs
        (part_id,brand_id,brand,number,block,language,model,started_by,prompt_version)
        SELECT part_id,brand_id,brand,number,'media','ru',model,started_by,13 FROM enrichment.runs WHERE id=$1 RETURNING id`,[same])).rows[0]!;
      const beforeHistory=(await request('/api/research/parts/'+samePart.id)).data;
      assert.equal(beforeHistory.runs.find((r:{id:string})=>r.id===same).parked,true);
      assert.equal(beforeHistory.parked_runs.find((r:{id:string})=>r.id===same).resume_allowed,true);
      const mediaScope=(await request('/api/research/parts/'+samePart.id+'?scope=media')).data;
      assert.deepEqual(mediaScope.runs,[{id:media.id,block:'media',status:'running',model:'gpt-5.4-mini',
        diagram_id:null,input_revision:null,parked:true,resume_allowed:true}]);
      await db.query('UPDATE enrichment.settings SET daily_limit=1');
      const settings=await request('/api/research/settings');
      const original=(await db.query('SELECT started_at,batch_id FROM enrichment.runs WHERE id=$1',[same])).rows[0];
      async function launch(id:string,revision:string,model='gpt-5.4-mini') {
        const part=await partInfo(id);
        return request('/api/research/parts/'+part.id,'POST',{part_revision:part.part_revision,brand_revision:part.brand_revision,
          settings_revision:revision,block:'text',model});
      }
      const reused=await launch(same,settings.data.revision);
      assert.equal(reused.status,200,JSON.stringify(reused.data));
      assert.equal(reused.data.id,same);
      assert.equal((await request('/api/research/settings')).data.used,settings.data.used);
      const afterHistory=(await request('/api/research/parts/'+samePart.id)).data;
      assert.equal(afterHistory.runs.find((r:{id:string})=>r.id===same).parked,false);
      assert.equal(afterHistory.parked_runs.some((r:{id:string})=>r.id===same),false);
      const reauthorized=(await db.query('SELECT started_at,batch_id,deferred_revision FROM enrichment.runs WHERE id=$1',[same])).rows[0];
      assert.deepEqual(reauthorized,{...original,deferred_revision:'1'});
      assert.equal((await launch(conflict,settings.data.revision,'gpt-6-luna')).status,409);
      assert.equal((await state(conflict)).dispatched_at,null);
      const livePart=await partInfo(live);
      const history=(await request('/api/research/parts/'+livePart.id)).data;
      assert.equal(history.runs[0].status,'running');
      assert.equal(history.runs[0].expired,false);
      assert.deepEqual(history.failures,[]);
      assert.equal((await db.query('SELECT state FROM enrichment.research_progress WHERE part_id=$1',[livePart.id])).rows[0].state,'running');

      await db.query('UPDATE enrichment.settings SET daily_limit=1000');
      const ordered=await launch(fresh,settings.data.revision);
      assert.equal(ordered.status,200,JSON.stringify(ordered.data));
      assert.notEqual(ordered.data.id,fresh);
      const newRun=ordered.data.id as string;
      assert.equal((await db.query('SELECT deferred_revision FROM enrichment.runs WHERE id=$1',[newRun])).rows[0].deferred_revision,'1');

      active=false;
      release();
      await drain;
      assert.equal((await state(live)).status,'completed');
      const worker=startResearchWorker(pool,mock,20);
      try {
        await until(async()=>(await state(same!)).status==='completed'&&(await state(newRun)).status==='completed');
        assert.equal((await state(conflict!)).dispatched_at,null);
        assert.deepEqual([...calls].sort(),['HTTP-LIVE','HTTP-NEW','HTTP-SAME']);
        await db.query(`UPDATE catalog.part_deferrals SET deferred_at=NULL,deferred_by=NULL,reason=NULL,revision=revision+1
          WHERE part_id=(SELECT part_id FROM enrichment.runs WHERE id=$1)`,[conflict]);
        await until(async()=>(await state(conflict!)).status==='completed');
      } finally { await worker.stop(); }
    } finally {
      active=false;
      release();
      await drain;
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  });

  it('rolls back a claim if shutdown begins while its database update is blocked', async () => {
    const waiting = await addRun('CLAIM-RACE');
    const calls: string[] = [];
    // Hold a test-only lock during the reservation update. Unlike locking
    // the run directly this reaches the UPDATE despite SKIP LOCKED.
    await db.query(`CREATE FUNCTION enrichment.test_pause_claim() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id='${waiting}'::uuid AND OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL THEN
          PERFORM pg_advisory_xact_lock(742099,1);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_pause_claim BEFORE UPDATE OF dispatched_at ON enrichment.runs
        FOR EACH ROW EXECUTE FUNCTION enrichment.test_pause_claim()`);
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(742099,1)');
    const worker = startResearchWorker(pool, provider(calls),20);
    try {
      await until(async () => (await db.query(`SELECT EXISTS (SELECT FROM pg_locks
        WHERE locktype='advisory' AND classid=742099 AND objid=1 AND NOT granted) AS waiting`)).rows[0].waiting);
      const stopped=worker.stop();
      await db.query('COMMIT');
      await stopped;
      assert.equal((await state(waiting)).dispatched_at,null);
      assert.deepEqual(calls,[]);
    } finally {
      await db.query('ROLLBACK');
      await worker.stop();
      await db.query('DROP TRIGGER test_pause_claim ON enrichment.runs; DROP FUNCTION enrichment.test_pause_claim()');
    }
  });
});
