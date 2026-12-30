import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { basename, dirname } from 'node:path';
import { it } from 'node:test';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { startBridge } from '../src/mcp/bridge.js';
import { partSocket, snapshotSocket, typeSocket } from '../src/mcp/contract.js';

type Json=Record<string,any>;

async function staleSocket(path:string) {
  const child=spawn(process.execPath,['-e',`
    require('node:net').createServer().listen(process.argv[1],()=>process.stdout.write('ready'));
  `,path],{stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');
  try {
    const ready=await Promise.race([
      once(child.stdout,'data').then(([data])=>String(data)),
      exited.then(()=>{throw new Error('Socket process exited before listening');}),
    ]);
    assert.equal(ready,'ready');
    const before=await lstat(path);
    assert.equal(before.isSocket(),true);
    assert.equal(child.kill('SIGKILL'),true);
    assert.deepEqual(await exited,[null,'SIGKILL']);
    const stale=await lstat(path);
    assert.equal(stale.isSocket(),true);
    assert.equal(stale.ino,before.ino);
    return stale.ino;
  } finally {
    if(child.exitCode===null&&child.signalCode===null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
}

async function archives(path:string) {
  return (await readdir(dirname(path))).filter(name=>name.startsWith(basename(path)+'.inactive-'));
}
async function assertArchived(path:string,inode:number) {
  const files=await archives(path);
  assert.equal(files.length,1);
  const archived=await lstat(dirname(path)+'/'+files[0]!);
  assert.equal(archived.isSocket(),true);
  assert.equal(archived.ino,inode);
  assert.notEqual((await lstat(path)).ino,inode);
}
const close=(server:Server)=>new Promise<void>(resolve=>server.close(()=>resolve()));

it('recovers inactive MCP sockets without displacing an active bridge or falling back for writes', {timeout:120_000},async()=>{
  // The production catalog and sockets are never used by this test.
  const database='partsmarket_test_'+randomUUID().replaceAll('-','');
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres'),db=createClient(database);
  let created=false,pool:pg.Pool|undefined,reader:Server|undefined,writer:Server|undefined;
  let dir:string|undefined,client:Client|undefined;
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
    await bootstrapOwner(db,{login:'synthetic',displayName:'MCP Socket Test',password:randomUUID()});
    const actor=(await db.query("SELECT id FROM staff.users WHERE login='synthetic'")).rows[0].id;
    const brand='Synthetic socket brand',number='SOCKET-001',typeName='Synthetic socket type';
    const brandId=(await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id',[brand])).rows[0].id;
    const partId=randomUUID(),numberId=randomUUID();
    await db.query('BEGIN');
    await db.query('INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by) VALUES($1,$2,$3,$4,$5)',
      [partId,brandId,'Synthetic panel',numberId,actor]);
    await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',[numberId,partId,brandId,number]);
    await db.query('COMMIT');
    const typeId=(await db.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id',[typeName,actor])).rows[0].id;
    const sourceUrl='https://example.org/catalog';
    const sourceId=(await db.query('INSERT INTO taxonomy.snapshot_sources(name,url,created_by) VALUES($1,$2,$3) RETURNING id',
      ['Synthetic navigation',sourceUrl,actor])).rows[0].id;
    const snapshotId=(await db.query('INSERT INTO taxonomy.snapshots(source_id,created_by) VALUES($1,$2) RETURNING id',[sourceId,actor])).rows[0].id;

    dir=await mkdtemp('/tmp/pm-stale-');
    const path=dir+'/test.sock';
    const baseStaleInode=await staleSocket(path);
    reader=await startBridge(pool,path,[]);
    await assertArchived(path,baseStaleInode);
    const readerInode=(await lstat(path)).ino;
    await assert.rejects(startBridge(pool,path,[]),/Сокет MCP занят/);
    assert.equal((await lstat(path)).ino,readerInode);
    assert.equal((await archives(path)).length,1);

    client=new Client({name:'partsmarket-stale-socket-test',version:'1'});
    await client.connect(new StdioClientTransport({command:process.execPath,
      args:['--import','tsx','apps/backend/src/mcp/stdio.ts',path]}));
    async function call(name:string,args:Json,error=false) {
      const result=await client!.callTool({name,arguments:args});
      const item=result.content[0];
      assert.ok(item?.type==='text');
      assert.equal(!!result.isError,error,item.text);
      return error?item.text:JSON.parse(item.text);
    }

    const cases=[
      {
        socket:partSocket(path,partId),scope:['--part',brand,number],
        read:'get_part',readArgs:{part_id:partId},write:'save_research_draft',
        payload:(card:Json)=>({
          part_id:card.part_id,brand:card.brand,number:card.number,part_revision:card.part_revision,
          brand_revision:card.brand_revision,snapshot:card.snapshot,block:'text',unknown:[],
          text:{language:'ru',name:'Панель',aliases:[],short_description:'Панель узла.',description:'Синтетическая тестовая панель.'},
          sources:[{url:'https://example.org/part',source_name:'Synthetic catalog',original_name:'Panel',
            brand,number,origin:'catalog',accessed_on:'2025-01-01',findings:'Panel is identified by exact number.'}],
        }),
        verify:(response:Json)=>assert.equal(response.drafted,1),
      },
      {
        socket:typeSocket(path,typeId),scope:['--type',typeName],
        read:'get_type_template',readArgs:{type_id:typeId},write:'save_type_template_draft',
        payload:(template:Json)=>({
          type_id:typeId,type_revision:template.type.revision,revision:template.revision,
          ru:{name:'Тестовая деталь',short_description:'Элемент узла.',purpose:'Служит частью узла.',features:'',checks:''},
          uk:{name:'Тестова деталь',short_description:'Елемент вузла.',purpose:'Слугує частиною вузла.',features:'',checks:''},
        }),
        verify:(response:Json)=>assert.equal(response.revision,'1'),
      },
      {
        socket:snapshotSocket(path,snapshotId),scope:['--snapshot',snapshotId],
        read:'get_taxonomy_snapshot',readArgs:{snapshot_id:snapshotId},write:'save_taxonomy_snapshot_section',
        payload:(snapshot:Json)=>({
          snapshot_id:snapshotId,revision:snapshot.snapshot.revision,scope:[],complete:true,
          coverage:'Синтетический снимок.',
          nodes:[{path:['Cooling'],ru_path:['Охлаждение'],source_url:sourceUrl}],
        }),
        verify:(response:Json)=>assert.equal(response.revision,'2'),
      },
    ];
    for(const target of cases) {
      const before=await call(target.read,target.readArgs);
      assert.equal(before.writable,false);
      const input=target.payload(before);
      const denied=await call(target.write,input,true);
      assert.match(denied,/не разрешена/);

      const inactiveInode=await staleSocket(target.socket);
      assert.deepEqual(await call(target.read,target.readArgs),before);
      const refused=await call(target.write,input,true);
      assert.match(refused,/Нет связи с backend/);
      assert.equal((await lstat(target.socket)).ino,inactiveInode);
      assert.deepEqual(await archives(target.socket),[]);
      assert.deepEqual(await call(target.read,target.readArgs),before);

      writer=await startBridge(pool,path,target.scope);
      await assertArchived(target.socket,inactiveInode);
      const liveInode=(await lstat(target.socket)).ino;
      await assert.rejects(startBridge(pool,path,target.scope),/Сокет MCP занят/);
      assert.equal((await lstat(target.socket)).ino,liveInode);
      assert.equal((await archives(target.socket)).length,1);
      assert.equal((await lstat(path)).ino,readerInode);

      const writable=await call(target.read,target.readArgs);
      assert.equal(writable.writable,true);
      target.verify(await call(target.write,target.payload(writable)));
      await close(writer);
      writer=undefined;
      assert.equal((await call(target.read,target.readArgs)).writable,false);
    }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM enrichment.runs WHERE part_id=$1',[partId])).rows[0].n,1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM content.type_template_versions WHERE type_id=$1',[typeId])).rows[0].n,1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM taxonomy.snapshot_sections WHERE snapshot_id=$1',[snapshotId])).rows[0].n,1);

    const alias='SOCKET001',aliasId=randomUUID();
    await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',
      [aliasId,partId,brandId,alias]);
    const scopedRead=()=>call('get_part',{part_id:partId});
    const draft=(card:Json,label:string)=>({
      part_id:card.part_id,brand:card.brand,number:card.number,part_revision:card.part_revision,
      brand_revision:card.brand_revision,snapshot:card.snapshot,block:'text',unknown:[],
      text:{language:'ru',name:'Панель',aliases:[],short_description:'Панель узла.',description:'Проверка разрешения.'},
      sources:[{url:'https://example.org/scope-'+label,source_name:'Synthetic catalog',original_name:'Panel',
        brand:card.brand,number:card.number,origin:'catalog',accessed_on:'2025-01-01',findings:'Panel is identified by exact number.'}],
    });
    const rejectFreshWrite=async(label:string)=>{
      const card=await scopedRead();
      assert.equal(card.writable,false,label);
      assert.match(await call('save_research_draft',draft(card,label),true),/не разрешена/,label);
    };
    writer=await startBridge(pool,path,['--part',brand,alias]);
    const approved=await scopedRead();
    assert.equal(approved.writable,true);
    // Edits which preserve the strict identity still allow the next block.
    await db.query("UPDATE catalog.parts SET name='Edited synthetic panel' WHERE id=$1",[partId]);
    await db.query('UPDATE catalog.brands SET name=lower(name) WHERE id=$1',[brandId]);
    await db.query('UPDATE catalog.part_numbers SET number=lower(number) WHERE id=$1',[numberId]);
    const ordinary=await scopedRead();
    assert.notEqual(ordinary.part_revision,approved.part_revision);
    assert.equal(ordinary.writable,true);
    assert.ok((await call('save_research_draft',draft(ordinary,'ordinary-revision'))).run_id);

    // Identity changes invalidate the exact permission even with fresh revisions.
    await db.query("UPDATE catalog.part_numbers SET number='SOCKET-002' WHERE id=$1",[numberId]);
    await rejectFreshWrite('primary-changed-with-original-alias');
    await close(writer);writer=undefined;
    writer=await startBridge(pool,path,['--part',brand,alias]);
    assert.equal((await scopedRead()).writable,true);
    await db.query("UPDATE catalog.part_numbers SET number='OTHER-ALIAS' WHERE id=$1",[aliasId]);
    await rejectFreshWrite('alias-changed');
    await db.query('INSERT INTO catalog.part_numbers(part_id,brand_id,number) VALUES($1,$2,$3)',[partId,brandId,alias]);
    await rejectFreshWrite('alias-recreated');
    await close(writer);writer=undefined;
    writer=await startBridge(pool,path,['--part',brand,'SOCKET-002']);
    assert.equal((await scopedRead()).writable,true);
    await db.query("UPDATE catalog.brands SET name='New synthetic brand' WHERE id=$1",[brandId]);
    await rejectFreshWrite('brand-changed');
    await close(writer);writer=undefined;
    assert.equal((await db.query('SELECT count(*)::int AS n FROM enrichment.runs WHERE part_id=$1',[partId])).rows[0].n,2);

    // Explicit UUID permissions keep their established card-based scope.
    await close(reader);reader=undefined;
    writer=await startBridge(pool,path,[partId.toUpperCase()]);
    const explicit=await scopedRead();
    assert.equal(explicit.writable,true);
    assert.ok((await call('save_research_draft',draft(explicit,'explicit-uuid'))).run_id);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM enrichment.runs WHERE part_id=$1',[partId])).rows[0].n,3);
  } finally {
    if(client) await client.close();
    if(writer) await close(writer);
    if(reader) await close(reader);
    if(dir) await rm(dir,{recursive:true,force:true});
    if(pool) await pool.end();
    await db.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
