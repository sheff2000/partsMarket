import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { before, after, describe, it } from 'node:test';
import pg from 'pg';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { insertPart } from '../src/catalog/store.js';
import { inspectRow, processRow, removeLink, rowSnapshot } from '../src/suppliers/part-links.js';

const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const fakeHash = '$argon2id$v=19$m=19456,t=2,p=1$ZmFrZXNhbHQxMjM0NTY3OA$ZmFrZWhhc2hmb3JzY2hlbWF0ZXN0c29ubHk';
let admin: pg.Client;
let db: pg.Client;
let pool: pg.Pool;
let author: string;
let source: string;
let run: string;
let created = false;
let connected = false;

async function transaction<T>(action: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  await c.query('BEGIN');
  try { const result = await action(c); await c.query('COMMIT'); return result; }
  catch (error) { await c.query('ROLLBACK'); throw error; }
  finally { c.release(); }
}
async function brand(name = `Synthetic link brand ${randomUUID()}`) {
  return (await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING *', [name])).rows[0];
}
async function row(brandName: string, code: string, extra: string | null = null, name = 'Synthetic bumper') {
  const data = { brand: brandName, article: code, article_with_separators: extra, name };
  return (await db.query(`INSERT INTO supply.draft_rows(source_id,identity,raw_fields,data,brand,last_import_id)
    VALUES($1,$2,'[]',$3,$4,$5) RETURNING *`, [source, randomUUID(), data, brandName, run])).rows[0];
}
async function part(brandId: string, code: string, variants: string[] = []) {
  return transaction(c => insertPart(c, { brand_id: brandId, name: 'Synthetic catalog bumper', number: code, variants }, author));
}
async function linked(rowId: string) { return (await db.query('SELECT * FROM supply.part_links WHERE draft_row_id=$1', [rowId])).rows[0]; }
async function match(rowId: string, mode: 'link' | 'create' = 'link') {
  return transaction(c => processRow(c, rowId, author, { mode }));
}
async function waitForLock(pid: number) {
  for (let i = 0; i < 150; i++) {
    if ((await db.query("SELECT wait_event_type='Lock' AS waiting FROM pg_stat_activity WHERE pid=$1", [pid])).rows[0]?.waiting) return;
    await delay(10);
  }
  assert.fail('Expected a database lock before releasing the competing transaction.');
}

describe('supplier to catalog links and identity invalidation on isolated PostgreSQL', { concurrency: false, timeout: 90_000 }, () => {
  before(async () => {
    assert.match(database, /^partsmarket_test_[0-9a-f]{32}$/);
    assert.notEqual(database, process.env.POSTGRES_DB);
    admin = createClient('postgres'); await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`); created = true;
    db = createClient(database); await db.connect(); connected = true;
    await applyMigrations(db);
    await db.query('BEGIN');
    try { await provisionRuntimeRole(db, process.env.APP_DB_PASSWORD!); await db.query('COMMIT'); }
    catch (error) { await db.query('ROLLBACK'); throw error; }
    pool = new pg.Pool(runtimeDatabaseConfig(database));
    author = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('links_owner','Synthetic links owner',$1) RETURNING id`, [fakeHash])).rows[0].id;
    const supplier = (await db.query("INSERT INTO supply.suppliers(name) VALUES('Synthetic link supplier') RETURNING id")).rows[0].id;
    source = (await db.query(`INSERT INTO supply.sources(supplier_id,name,identity_mode,update_mode)
      VALUES($1,'Synthetic link price','supplier_id','merge') RETURNING id`, [supplier])).rows[0].id;
    const file = (await db.query("INSERT INTO supply.files(sha256,content) VALUES($1,$2) RETURNING id", ['f'.repeat(64), Buffer.from('synthetic')])).rows[0].id;
    run = (await db.query(`INSERT INTO supply.imports(source_id,file_id,filename,created_by,source_revision,update_mode)
      VALUES($1,$2,'synthetic.csv',$3,0,'merge') RETURNING id`, [source, file, author])).rows[0].id;
  });
  after(async () => {
    if (pool) await pool.end();
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('links by strict PostgreSQL brand and confirmed variant without changing the catalog', async () => {
    const b = await brand(); const id = await part(b.id, '001-ABC', ['001ABC']);
    const r = await row(` ${b.name.toUpperCase()} `, ' 001abc ');
    const revision = (await db.query('SELECT revision FROM catalog.parts WHERE id=$1', [id])).rows[0].revision;
    assert.deepEqual(await match(r.id), { outcome: 'linked', part_id: id });
    assert.equal((await linked(r.id)).method, 'automatic');
    assert.equal((await db.query('SELECT revision FROM catalog.parts WHERE id=$1', [id])).rows[0].revision, revision);
    assert.equal((await transaction(c => inspectRow(c, r.id)))!.link.part_id, id);
  });

  it('preserves many rows per part while database uniqueness prevents a second part for one row', async () => {
    const b = await brand(); const id = await part(b.id, 'P01');
    const a = await row(b.name, 'P01'); const other = await row(b.name, 'P01');
    await match(a.id); await match(other.id);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM supply.part_links WHERE part_id=$1', [id])).rows[0].n, 2);
    await assert.rejects(pool.query(`INSERT INTO supply.part_links(draft_row_id,part_id,method,created_by,basis)
      VALUES($1,$2,'manual',$3,'{}')`, [a.id, id, author]), (e: any) => e.code === '23505');
    assert.equal((await match(a.id)).outcome, 'already_linked');
  });

  it('creates and links atomically, preserving leading zeros and the second raw spelling', async () => {
    const b = await brand(); const a = await row(b.name, '00012AB', '00012-AB');
    const result = await match(a.id, 'create'); assert.equal(result.outcome, 'created');
    assert.deepEqual((await db.query('SELECT number FROM catalog.part_numbers WHERE part_id=$1 ORDER BY number', [result.part_id])).rows.map(n => n.number), ['00012-AB', '00012AB']);
    const other = await row(b.name, '00012AB', '00012-AB');
    assert.deepEqual(await match(other.id, 'create'), { outcome: 'linked', part_id: result.part_id });
  });

  it('does not create unknown brands or create in link-only mode', async () => {
    const unknown = await row(`Unknown ${randomUUID()}`, 'NO01');
    assert.equal((await match(unknown.id, 'create')).outcome, 'unknown_brand');
    const b = await brand(); const r = await row(b.name, 'NO01');
    assert.equal((await match(r.id)).outcome, 'not_found'); assert.equal(await linked(r.id), undefined);
  });

  it('skips conflicts between two codes and separator-only candidates', async () => {
    const b = await brand(); await part(b.id, 'AA01'); await part(b.id, 'BB02');
    assert.equal((await match((await row(b.name, 'AA01', 'BB02')).id, 'create')).outcome, 'conflict');
    await part(b.id, '00-CC');
    assert.equal((await match((await row(b.name, '00CC')).id, 'create')).outcome, 'candidate');
  });

  it('rejects stale selected data and allows an explicit brand for manual creation', async () => {
    const b = await brand(); const r = await row(`Unknown ${randomUUID()}`, 'NEW01');
    const stale = rowSnapshot(r); await db.query("UPDATE supply.draft_rows SET data=jsonb_set(data,'{name}','\"Changed name\"') WHERE id=$1", [r.id]);
    assert.equal((await transaction(c => processRow(c, r.id, author, { mode: 'create', expected: stale, brandId: b.id }))).outcome, 'changed');
    assert.equal((await transaction(c => processRow(c, r.id, author, { mode: 'create', brandId: b.id }))).outcome, 'created');
  });

  it('manual linking supports explicit selection, but never silently replaces an existing link', async () => {
    const b = await brand(); const first = await part(b.id, 'M01'); const second = await part(b.id, 'M02');
    const r = await row('Unrecognized source brand', 'source-only');
    assert.equal((await transaction(c => processRow(c, r.id, author, { mode: 'link', partId: first }))).outcome, 'linked');
    assert.equal((await transaction(c => processRow(c, r.id, author, { mode: 'link', partId: second }))).outcome, 'conflict');
    assert.equal((await linked(r.id)).part_id, first);
    assert.equal((await transaction(c => removeLink(c, r.id, author, rowSnapshot(r), first))).reason, 'Связь снята.');
    assert.equal(await linked(r.id), undefined);
  });

  it('keeps links for source prices, names, stock and strict-equivalent spelling changes', async () => {
    const b = await brand(); const id = await part(b.id, 'KEEP01'); const r = await row(b.name, 'KEEP01'); await match(r.id);
    await pool.query(`UPDATE supply.draft_rows SET purchase_price=12,stock=3,
      data=data || jsonb_build_object('article',' keep01 ','name','Corrected name','brand',$2::text) WHERE id=$1`, [r.id, b.name.toUpperCase()]);
    assert.equal((await linked(r.id)).part_id, id);
  });

  it('removes source identity changes atomically and records the original basis in independent audit', async () => {
    const b = await brand(); const id = await part(b.id, 'CHANGE01'); const r = await row(b.name, 'CHANGE01'); await match(r.id);
    await pool.query("UPDATE supply.draft_rows SET data=jsonb_set(data,'{article_with_separators}','\"CHANGE-01\"') WHERE id=$1", [r.id]);
    assert.equal(await linked(r.id), undefined);
    const event = (await db.query(`SELECT details FROM staff.audit_events WHERE resource_id=$1 AND event_code='supply.part_link.removed'`, [r.id])).rows[0];
    assert.equal(event.details.part_id, id); assert.equal(event.details.basis.article, 'CHANGE01');
    assert.equal(event.details.reason, 'source_identity_changed');
  });

  it('keeps links after adding, changing and deleting aliases and after changing only a part name', async () => {
    const b = await brand(); const id = await part(b.id, 'MAIN01', ['ALT01']); const r = await row(b.name, 'ALT01'); await match(r.id);
    await pool.query('INSERT INTO catalog.part_numbers(part_id,brand_id,number) VALUES($1,$2,\'ALT02\')', [id, b.id]);
    await pool.query("UPDATE catalog.part_numbers SET number='ALT03' WHERE part_id=$1 AND number='ALT01'", [id]);
    await pool.query("DELETE FROM catalog.part_numbers WHERE part_id=$1 AND number='ALT03'", [id]);
    await pool.query("UPDATE catalog.parts SET name='Corrected catalog name' WHERE id=$1", [id]);
    assert.equal((await linked(r.id)).part_id, id);
  });

  it('removes links for a changed main number but preserves strict-equivalent primary spelling', async () => {
    const b = await brand(); const id = await part(b.id, 'MAIN02'); const r = await row(b.name, 'MAIN02'); await match(r.id);
    await pool.query("UPDATE catalog.part_numbers SET number=' main02 ' WHERE part_id=$1", [id]);
    assert.ok(await linked(r.id));
    await pool.query("UPDATE catalog.part_numbers SET number='MAIN03' WHERE part_id=$1", [id]);
    assert.equal(await linked(r.id), undefined);
  });

  it('removes links on catalog brand correction in the same deferred-FK transaction', async () => {
    const b = await brand(); const replacement = await brand(); const id = await part(b.id, 'BRAND01');
    const r = await row(b.name, 'BRAND01'); await match(r.id);
    await transaction(async c => { await c.query('UPDATE catalog.parts SET brand_id=$2 WHERE id=$1', [id, replacement.id]);
      await c.query('UPDATE catalog.part_numbers SET brand_id=$2 WHERE part_id=$1', [id, replacement.id]); });
    assert.equal(await linked(r.id), undefined);
  });

  it('rolls back part creation, linking and audit as one unit', async () => {
    const b = await brand(); const r = await row(b.name, 'ROLLBACK01');
    await assert.rejects(transaction(async c => { await processRow(c, r.id, author, { mode: 'create' }); throw new Error('Synthetic rollback'); }));
    assert.equal(await linked(r.id), undefined);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM catalog.parts WHERE brand_id=$1', [b.id])).rows[0].n, 0);
  });

  it('serializes concurrent creation of one detail from different price rows without orphan parts', async () => {
    const b = await brand(); const one = await row(b.name, 'RACE01', 'RACE-01'); const two = await row(b.name, 'RACE01', 'RACE-01');
    const first = await pool.connect(), second = await pool.connect();
    try {
      await first.query('BEGIN'); await second.query('BEGIN');
      const a = await processRow(first, one.id, author, { mode: 'create' });
      const pid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pending = processRow(second, two.id, author, { mode: 'create' }).catch(error => error);
      await waitForLock(pid); await first.query('COMMIT');
      const conflict = await pending; assert.equal(conflict.code, '23505'); await second.query('ROLLBACK');
      const retried = await match(two.id, 'create'); assert.deepEqual(retried, { outcome: 'linked', part_id: a.part_id });
      assert.equal((await db.query('SELECT count(*)::int AS n FROM catalog.parts WHERE brand_id=$1', [b.id])).rows[0].n, 1);
    } finally { await first.query('ROLLBACK'); await second.query('ROLLBACK'); first.release(); second.release(); }
  });

  it('removes a just-created binding when a concurrent primary-number edit commits afterwards', async () => {
    const b = await brand(); const id = await part(b.id, 'EDIT01'); const r = await row(b.name, 'EDIT01');
    const binder = await pool.connect(), editor = await pool.connect();
    try {
      await binder.query('BEGIN'); await editor.query('BEGIN');
      assert.equal((await processRow(binder, r.id, author, { mode: 'link' })).outcome, 'linked');
      const pid = (await editor.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pending = editor.query("UPDATE catalog.part_numbers SET number='EDIT02' WHERE part_id=$1", [id]);
      await waitForLock(pid); await binder.query('COMMIT'); await pending; await editor.query('COMMIT');
      assert.equal(await linked(r.id), undefined);
    } finally { await binder.query('ROLLBACK'); await editor.query('ROLLBACK'); binder.release(); editor.release(); }
  });

  it('rechecks exact identity after waiting for an earlier primary-number edit', async () => {
    const b = await brand(); const id = await part(b.id, 'EDIT03'); const r = await row(b.name, 'EDIT03');
    const binder = await pool.connect(), editor = await pool.connect();
    try {
      await editor.query('BEGIN'); await binder.query('BEGIN');
      await editor.query("UPDATE catalog.part_numbers SET number='EDIT04' WHERE part_id=$1", [id]);
      const pid = (await binder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const pending = processRow(binder, r.id, author, { mode: 'link' });
      await waitForLock(pid); await editor.query('COMMIT');
      assert.equal((await pending).outcome, 'changed'); await binder.query('COMMIT');
      assert.equal(await linked(r.id), undefined);
    } finally { await binder.query('ROLLBACK'); await editor.query('ROLLBACK'); binder.release(); editor.release(); }
  });

  it('keeps catalog parts and removal audit when a price is deleted', async () => {
    const b = await brand(); const id = await part(b.id, 'DELETE01'); const r = await row(b.name, 'DELETE01'); await match(r.id);
    await pool.query('DELETE FROM supply.sources WHERE id=$1', [source]);
    assert.equal(await linked(r.id), undefined);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE id=$1', [id])).rowCount, 1);
    assert.equal((await db.query("SELECT id FROM staff.audit_events WHERE resource_id=$1 AND event_code='supply.part_link.removed'", [r.id])).rowCount, 1);
  });
});
