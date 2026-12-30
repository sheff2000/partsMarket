import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { it } from 'node:test';
import express from 'express';
import pg from 'pg';
import { createClient, databaseConfig } from '../src/db/client.js';
import { listenLocal, observeDatabasePool } from '../src/http-lifecycle.js';

it('rejects startup when the local HTTP port is occupied',async()=>{
  const listener=createServer();
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  try {
    const address=listener.address();
    assert.ok(address && typeof address!=='string');
    await assert.rejects(listenLocal(express(),address.port),{code:'EADDRINUSE'});
  } finally { await new Promise<void>(resolve=>listener.close(()=>resolve())); }
});

it('handles the idle PostgreSQL client error and obtains a fresh connection after backend termination',{timeout:15000},async()=>{
  const database=`partsmarket_test_${randomUUID().replaceAll('-','')}`;
  assert.notEqual(database,process.env.POSTGRES_DB);
  const admin=createClient('postgres');
  let created=false;
  let pool:pg.Pool|undefined;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created=true;
    pool=new pg.Pool({...databaseConfig(database),max:1});
    observeDatabasePool(pool,'Synthetic HTTP');
    assert.ok(pool.listenerCount('error')>0,'the HTTP pool must own its idle error handler');
    const first=(await pool.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const disconnected=once(pool,'error');
    await admin.query('SELECT pg_terminate_backend($1)',[first]);
    await disconnected;
    const second=(await pool.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    assert.notEqual(second,first);
    // A checked-out client can also be idle between application awaits. The
    // pool itself removes its idle error listener as soon as it is acquired.
    const held=await pool.connect();
    try {
      assert.ok(held.listenerCount('error')>0,'a checked-out HTTP client needs its own error listener');
      const lost=once(held,'error');
      await admin.query('SELECT pg_terminate_backend($1)',[second]);
      await lost;
      await assert.rejects(held.query('SELECT 1'));
    } finally { held.release(); }
    const third=(await pool.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    assert.notEqual(third,second);
  } finally {
    if(pool) await pool.end();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
});
