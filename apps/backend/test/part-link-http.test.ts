import { retailOffers } from '../src/suppliers/preview-price.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { hashPassword } from '../src/password.js';
import { processNextCatalogJob } from '../src/suppliers/catalog-jobs.js';

type Json = Record<string, any>;
type Result = { status: number; data: Json; text: string };
const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const password = randomBytes(16).toString('hex');
const writePermissions = ['admin.access', 'suppliers.read', 'suppliers.import', 'catalog.read', 'catalog.manage'];
let admin: pg.Client, db: pg.Client, pool: pg.Pool, server: Server, origin: string;
let created = false, connected = false;
let ownerId: string, passwordHash: string, owner: Browser;

class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  async request(path: string, method = 'GET', body?: Json, options: { csrf?: boolean } = {}): Promise<Result> {
    const headers: Record<string, string> = { cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json'; headers.origin = origin;
      if (options.csrf !== false) headers['x-csrf-token'] = this.csrf;
    }
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]!, index = pair.indexOf('=');
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text(); let data: Json = {};
    try { data = JSON.parse(text); } catch { /* Assertions include non-JSON errors. */ }
    return { status: response.status, data, text };
  }
  async login(login: string) {
    this.csrf = ok(await this.request('/api/auth/csrf')).csrfToken;
    ok(await this.request('/api/auth/login', 'POST', { login, password }));
  }
}
function ok(result: Result): Json { assert.equal(result.status, 200, result.text); return result.data; }
function status(result: Result, expected: number) { assert.equal(result.status, expected, result.text); }
async function employee(permissions: string[]) {
  const login = `links_${randomUUID().replaceAll('-', '')}`;
  const id = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
    VALUES($1,'Synthetic links operator',$2) RETURNING id`, [login, passwordHash])).rows[0].id;
  const group = (await db.query('INSERT INTO staff.groups(code,name) VALUES($1,$2) RETURNING id', [login, 'Synthetic links group'])).rows[0].id;
  await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES($1,$2)', [id, group]);
  for (const permission of permissions) await db.query('INSERT INTO staff.group_permissions(group_id,permission_code) VALUES($1,$2)', [group, permission]);
  const browser = new Browser(); await browser.login(login); return { id, group, browser };
}
async function brand() { return ok(await owner.request('/api/catalog/brands', 'POST', { name: `Links brand ${randomUUID()}` })).brand as Json; }
async function part(b: Json, number = '00123', variants: string[] = []) {
  return ok(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Canonical catalog title', number, variants })).part as Json;
}
async function source() {
  const supplier = (await db.query("INSERT INTO supply.suppliers(name) VALUES('Synthetic links supplier') RETURNING id")).rows[0].id;
  const id = (await db.query(`INSERT INTO supply.sources(supplier_id,name,identity_mode,update_mode)
    VALUES($1,$2,'supplier_id','merge') RETURNING id`, [supplier, `Synthetic links source ${randomUUID()}`])).rows[0].id;
  const file = (await db.query("INSERT INTO supply.files(content,sha256) VALUES($1,'synthetic') RETURNING id", [Buffer.from('Synthetic links fixture')])).rows[0].id;
  const run = (await db.query(`INSERT INTO supply.imports(source_id,file_id,filename,status,created_by,source_revision,update_mode)
    VALUES($1,$2,'synthetic.csv','published',$3,0,'merge') RETURNING id`, [id, file, ownerId])).rows[0].id;
  return { id, run, supplier };
}
async function row(s: Json, b: Json | string, article: string, extra: Json = {}) {
  const data = { brand: typeof b === 'string' ? b : b.name, article, article_with_separators: null,
    name: 'Synthetic bumper', purchase_price: '10', currency: 'USD', category: 'Synthetic', ...extra };
  return (await db.query(`INSERT INTO supply.draft_rows(source_id,identity,raw_fields,data,brand,category,article_search,purchase_price,currency,last_import_id)
    VALUES($1,$2,'[]',$3,$4,$5,$6,10,'USD',$7) RETURNING *`, [s.id, randomUUID(), data,
    data.brand, data.category, article.normalize('NFC').trim().toUpperCase(), s.run])).rows[0] as Json;
}
async function inspect(id: string, browser = owner) { return ok(await browser.request(`/api/supplier-rows/${id}/catalog`)); }
async function link(r: Json, p: Json, browser = owner) {
  return ok(await browser.request(`/api/supplier-rows/${r.id}/part-link`, 'POST', { expected: (await inspect(r.id, browser)).expected, part_id: p.id }));
}
async function create(r: Json, extra: Json = {}) {
  return ok(await owner.request(`/api/supplier-rows/${r.id}/catalog-part`, 'POST', { expected: (await inspect(r.id)).expected, ...extra }));
}
async function job(s: Json, mode = 'create', filters: Json = {}, browser = owner) {
  return ok(await browser.request(`/api/supplier-sources/${s.id}/catalog-jobs`, 'POST', { mode, filters }));
}
async function drain() {
  for (let i = 0; i < 1000; i++) if (!await processNextCatalogJob(pool)) return;
  assert.fail('Synthetic job queue did not drain within its fixed fixture bound.');
}
async function report(id: string) { return ok(await owner.request(`/api/catalog-jobs/${id}`)); }
async function linkedCount(sourceId: string) {
  return Number((await db.query('SELECT count(*) FROM supply.part_links l JOIN supply.draft_rows d ON d.id=l.draft_row_id WHERE d.source_id=$1', [sourceId])).rows[0].count);
}

describe('persistent supplier/catalog links and filtered background jobs', { concurrency: false, timeout: 180_000 }, () => {
  before(async () => {
    assert.match(database, /^partsmarket_test_[0-9a-f]{32}$/); assert.notEqual(database, process.env.POSTGRES_DB);
    admin = createClient('postgres'); await admin.connect(); await admin.query(`CREATE DATABASE "${database}"`); created = true;
    db = createClient(database); await db.connect(); connected = true; await applyMigrations(db);
    assert.match(process.env.APP_DB_PASSWORD ?? '', /^[a-f0-9]{48}$/);
    await db.query('BEGIN');
    try { await provisionRuntimeRole(db, process.env.APP_DB_PASSWORD!); await db.query('COMMIT'); }
    catch (error) { await db.query('ROLLBACK'); throw error; }
    pool = new pg.Pool(runtimeDatabaseConfig(database)); passwordHash = await hashPassword(password);
    ownerId = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('links_owner','Synthetic links owner',$1) RETURNING id`, [passwordHash])).rows[0].id;
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='super_admin'", [ownerId]);
    server = (await createApp(pool)).listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string'); origin = `http://127.0.0.1:${address.port}`;
    owner = new Browser(); await owner.login('links_owner');
  });
  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (pool) await pool.end(); if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`); if (admin) await admin.end();
  });

  it('limits the shared USD rate to administrators and checks revision, format, CSRF and audit',async()=>{
    const path='/api/configuration/usd-rate';
    const staff=await employee(writePermissions);
    const initial=ok(await owner.request(path));
    assert.equal(initial.rate,'48.21');
    const body={revision:initial.revision,rate:'49,125'};
    status(await staff.browser.request(path),403);
    status(await staff.browser.request(path,'PUT',body),403);
    status(await owner.request('/api/groups/'+staff.group,'PATCH',{permissions:['admin.access','configuration.manage']}),403);
    status(await owner.request(path,'PUT',body,{csrf:false}),403);
    for(const rate of ['','0','0.000000','-1','NaN','4e1','10,1.1','48.1234567','10000'])
      status(await owner.request(path,'PUT',{...body,rate}),400);
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='administrators'",[staff.id]);
    const saved=ok(await staff.browser.request(path,'PUT',body));
    assert.equal(saved.rate,'49.125');
    assert.equal(saved.author,'Synthetic links operator');
    status(await owner.request(path,'PUT',body),409);
    const log=await db.query("SELECT details FROM staff.audit_events WHERE event_code='configuration.rate.updated' AND actor_user_id=$1",[staff.id]);
    assert.deepEqual(log.rows[0].details,{before:'48.21',after:'49.125',revision:saved.revision});
    ok(await owner.request(path,'PUT',{rate:'48.21',revision:saved.revision}));
  });

  it('keeps the public price independent of stock and exposes only availability bands',async()=>{
    const b=await brand(),p=await part(b),first=await source(),second=await source();
    const a=await row(first,b,'00123'),v=await row(second,b,'00123');
    await link(a,p);await link(v,p);
    const c=await pool.connect();
    try {
      const check=async(stock:number|null,availability:string)=>{
        await db.query("UPDATE supply.draft_rows SET rrp=100,currency='UAH',stock=$2 WHERE id=$1",[a.id,stock]);
        assert.deepEqual((await retailOffers(c,[p.id])).get(p.id),{price_uah:'100.00',availability});
      };
      await check(0,'unknown');
      await db.query('UPDATE supply.draft_rows SET stock=0 WHERE id=$1',[v.id]);
      await check(null,'unknown');
      await check(0,'out_of_stock');
      await check(1,'low');
      await check(2,'low');
      await check(3,'in_stock');
      await db.query('UPDATE supply.draft_rows SET stock=2 WHERE id=$1',[v.id]);
      await check(2,'low');
      await check(10,'in_stock');
      await db.query("UPDATE supply.sources SET stock_semantics='upper_bound' WHERE id=$1",[first.id]);
      await check(10,'low');
      await db.query('UPDATE supply.draft_rows SET active=false WHERE id=$1',[v.id]);
      await check(10,'unknown');
      await check(0,'out_of_stock');
    } finally { c.release(); }
  });

  it('shows only the lowest eligible RRP in UAH and applies the current rate on every preview',async()=>{
    const b=await brand(),p=await part(b),first=await source(),second=await source();
    const reader=await employee(['admin.access','catalog.read']);
    const path='/api/preview/parts/'+p.id;
    const price=async()=>ok(await reader.browser.request(path)).card.price_uah;
    assert.equal(await price(),null);
    const a=await row(first,b,'00123'),v=await row(second,b,'00123');
    await link(a,p);await link(v,p);
    const setPrice=async(r:Json,rrp:string,currency:string)=>db.query(
      'UPDATE supply.draft_rows SET rrp=$2,currency=$3 WHERE id=$1',[r.id,rrp,currency]);
    await setPrice(a,'0','USD');
    assert.equal(await price(),null);
    await setPrice(a,'20','USD');
    await setPrice(v,'10.5','USD');
    assert.equal(await price(),'506.21');
    const rate='/api/configuration/usd-rate';
    const config=ok(await owner.request(rate));
    const next=ok(await owner.request(rate,'PUT',{rate:'50',revision:config.revision}));
    assert.equal(await price(),'525.00');
    await setPrice(a,'600','UAH');
    assert.equal(await price(),'525.00');
    await setPrice(a,'499.999','UAH');
    assert.equal(await price(),'500.00');
    await db.query("UPDATE supply.sources SET status='disabled' WHERE id=$1",[first.id]);
    assert.equal(await price(),'525.00');
    const response=await reader.browser.request(path);
    assert.doesNotMatch(response.text,/purchase_price|Synthetic links supplier|uah_per_unit|rrp|10\.5"/);
    await setPrice(v,'1','EUR');
    assert.equal(await price(),null);
    await setPrice(v,'20','USD');
    await db.query('UPDATE supply.draft_rows SET active=false WHERE id=$1',[v.id]);
    assert.equal(await price(),null);
    ok(await owner.request(rate,'PUT',{rate:config.rate,revision:next.revision}));
  });

  it('requires combined supplier/catalog permissions and CSRF for link writes and jobs', async () => {
    const b = await brand(), p = await part(b), s = await source(), r = await row(s, b, '00123');
    status(await new Browser().request(`/api/supplier-rows/${r.id}/catalog`), 401);
    const supplierOnly = await employee(['admin.access', 'suppliers.read', 'suppliers.import']);
    status(await supplierOnly.browser.request(`/api/supplier-rows/${r.id}/catalog`), 403);
    const reader = await employee(['admin.access', 'suppliers.read', 'catalog.read']);
    const expected = (await inspect(r.id, reader.browser)).expected;
    status(await reader.browser.request(`/api/supplier-rows/${r.id}/part-link`, 'POST', { expected, part_id: p.id }), 403);
    status(await reader.browser.request(`/api/supplier-sources/${s.id}/catalog-jobs`, 'POST', { mode: 'create', filters: {} }), 403);
    status(await owner.request(`/api/supplier-rows/${r.id}/part-link`, 'POST', { expected, part_id: p.id }, { csrf: false }), 403);
    status(await owner.request(`/api/supplier-sources/${s.id}/catalog-jobs`, 'POST', { mode: 'create', filters: {} }, { csrf: false }), 403);
    assert.equal(await linkedCount(s.id), 0);
  });

  it('keeps many rows in one or several price sources linked to one part and exposes reverse listings', async () => {
    const b = await brand(), p = await part(b), a = await source(), other = await source();
    const rows = [await row(a, b, '00123'), await row(a, b, '00123'), await row(other, b, '00123')];
    for (const r of rows) assert.equal((await link(r, p)).part_id, p.id);
    const first = ok(await owner.request(`/api/supplier-sources/${a.id}/rows?link_state=linked`));
    assert.equal(first.total, 2);
    for (const r of first.rows) {
      assert.equal(r.part_id, p.id); assert.equal(r.part_name, p.name); assert.equal(r.part_brand_name, b.name);
      assert.equal(r.part_number, '00123'); assert.equal(Number(r.other_sources_count), 1);
    }
    assert.equal(ok(await owner.request(`/api/supplier-sources/${a.id}/rows?link_state=unlinked`)).total, 0);
    const reverse = ok(await owner.request(`/api/catalog/parts/${p.id}/supplier-rows?page=1&page_size=2`));
    assert.equal(reverse.total, 3); assert.equal(reverse.rows.length, 2);
    assert.ok(reverse.rows.every((r: Json) => r.source_name && r.supplier_name && r.data.article === '00123'));
    const reopened = new Browser(); await reopened.login('links_owner');
    assert.ok(ok(await reopened.request(`/api/supplier-sources/${a.id}/rows`)).rows.every((r: Json) => r.part_id === p.id));
  });

  it('summarizes catalog links across all pages and distinguishes source counts from row counts', async () => {
    const b = await brand(), p = await part(b), unlinked = await part(b, 'NO-LINKS'), a = await source(), other = await source();
    const rows = [await row(a, b, '00123'), await row(a, b, '00123'), await row(other, b, '00123')];
    for (const r of rows) await link(r, p);
    const summary = { link_count: 3, linked_sources_count: 2, linked_suppliers_count: 2, eligible_link_count: 3 };
    const listed = ok(await owner.request(`/api/catalog/parts?brand_id=${b.id}`));
    const linked = listed.parts.find((value: Json) => value.id === p.id), empty = listed.parts.find((value: Json) => value.id === unlinked.id);
    for (const [key, value] of Object.entries(summary)) assert.equal(linked[key], value);
    for (const key of Object.keys(summary)) assert.equal(empty[key], 0);
    const reverse = ok(await owner.request(`/api/catalog/parts/${p.id}/supplier-rows?page_size=1`));
    assert.equal(reverse.rows.length, 1); assert.deepEqual(reverse.summary, summary);
    const linkedRow = reverse.rows[0];
    assert.equal(linkedRow.linked_by, ownerId); assert.equal(linkedRow.linked_by_login, 'links_owner');
    assert.ok(linkedRow.linked_by_name); assert.ok(linkedRow.linked_at);
    assert.equal(linkedRow.basis.brand, b.name); assert.equal(linkedRow.basis.article, '00123');
    assert.equal(linkedRow.method, 'manual'); assert.equal(linkedRow.stock_semantics, 'reported');
    await db.query("UPDATE supply.sources SET status='disabled' WHERE id=$1", [a.id]);
    const disabled = ok(await owner.request(`/api/catalog/parts/${p.id}/supplier-rows?page_size=1`));
    assert.deepEqual(disabled.summary, { ...summary, eligible_link_count: 1 });
    const disabledRow = ok(await owner.request(`/api/catalog/parts/${p.id}/supplier-rows?page_size=10`)).rows.find((r: Json) => r.source_id === a.id);
    assert.equal(disabledRow.blocked_by, 'source'); assert.equal(disabledRow.eligible, false);
    ok(await owner.request(`/api/supplier-sources/${a.id}`, 'DELETE', {}));
    const after = ok(await owner.request(`/api/catalog/parts?brand_id=${b.id}`)).parts.find((value: Json) => value.id === p.id);
    assert.equal(after.link_count, 1); assert.equal(after.linked_sources_count, 1); assert.equal(after.linked_suppliers_count, 1);
  });

  it('keeps supplier link summaries private from catalog readers without supplier access', async () => {
    const b = await brand(), p = await part(b), s = await source(), r = await row(s, b, '00123'); await link(r, p);
    const { browser } = await employee(['admin.access', 'catalog.read']);
    const listed = ok(await browser.request(`/api/catalog/parts?brand_id=${b.id}`));
    assert.equal(listed.parts.length, 1);
    for (const key of ['link_count', 'linked_sources_count', 'linked_suppliers_count', 'eligible_link_count']) assert.equal(key in listed.parts[0], false);
    status(await browser.request(`/api/catalog/parts/${p.id}/supplier-rows`), 403);
  });

  it('never silently replaces an existing link and supports explicit removal', async () => {
    const b = await brand(), p = await part(b, 'ONE'), another = await part(b, 'TWO'), s = await source(), r = await row(s, b, 'ONE');
    await link(r, p);
    const again = await link(r, another);
    assert.equal(again.outcome, 'conflict'); assert.equal(again.part_id, p.id);
    const inspection = await inspect(r.id);
    ok(await owner.request(`/api/supplier-rows/${r.id}/part-link`, 'DELETE', { expected: inspection.expected, part_id: p.id }));
    assert.equal((await inspect(r.id)).link, null); assert.equal(await linkedCount(s.id), 0);
  });

  it('matches canonical brand and an existing alias without overwriting curated catalog data', async () => {
    const b = await brand(), p = await part(b, 'MAIN-001', ['000ALIAS']), s = await source();
    const r = await row(s, ` \t${b.name.toUpperCase()}\r\n`, '000alias', { name: 'Supplier title', article_with_separators: 'Unknown-extra' });
    const result = await create(r); assert.equal(result.outcome, 'linked'); assert.equal(result.part_id, p.id);
    const detail = ok(await owner.request(`/api/catalog/parts/${p.id}`)).part;
    assert.equal(detail.name, 'Canonical catalog title');
    assert.deepEqual(detail.numbers.map((n: Json) => n.number).sort(), ['000ALIAS', 'MAIN-001']);
  });

  it('creates a new part with raw main/extra codes and links atomically', async () => {
    const b = await brand(), s = await source(), r = await row(s, b, '000123', { article_with_separators: '00-0123', name: 'New supplier bumper' });
    const result = await create(r); assert.equal(result.outcome, 'created');
    const p = ok(await owner.request(`/api/catalog/parts/${result.part_id}`)).part;
    assert.equal(p.name, 'New supplier bumper'); assert.equal(p.created_by, ownerId);
    assert.equal(p.numbers.find((n: Json) => n.is_primary).number, '000123');
    assert.deepEqual(p.numbers.map((n: Json) => n.number).sort(), ['00-0123', '000123']);
    assert.equal((await inspect(r.id)).link.part_id, p.id);
  });

  it('reports unknown brands, conflicting exact codes and relaxed candidates without creating parts', async () => {
    const b = await brand(), s = await source();
    const unknown = await row(s, `Missing ${randomUUID()}`, 'UNKNOWN');
    assert.equal((await create(unknown)).outcome, 'unknown_brand');
    const one = await part(b, 'ONE-1'), two = await part(b, 'TWO-2');
    const conflict = await row(s, b, 'ONE-1', { article_with_separators: 'TWO-2' });
    assert.equal((await create(conflict)).outcome, 'conflict');
    const candidate = await row(s, b, 'ONE1'); assert.equal((await create(candidate)).outcome, 'candidate');
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 2);
    assert.equal(await linkedCount(s.id), 0); assert.notEqual(one.id, two.id);
  });

  it('rejects stale source snapshots and cannot link a disabled source', async () => {
    const b = await brand(), p = await part(b), s = await source(), r = await row(s, b, '00123');
    const expected = (await inspect(r.id)).expected;
    await db.query("UPDATE supply.draft_rows SET data=jsonb_set(data,'{article}','\"REPLACED\"') WHERE id=$1", [r.id]);
    const response = await owner.request(`/api/supplier-rows/${r.id}/part-link`, 'POST', { expected, part_id: p.id });
    assert.ok(response.status === 409 || response.data.outcome === 'changed', response.text);
    await db.query("UPDATE supply.sources SET status='disabled' WHERE id=$1", [s.id]);
    const disabled = await owner.request(`/api/supplier-rows/${r.id}/part-link`, 'POST', { expected: (await inspect(r.id)).expected, part_id: p.id });
    assert.ok(disabled.status === 409 || disabled.data.outcome === 'unavailable', disabled.text);
    assert.equal(await linkedCount(s.id), 0);
  });

  it('preserves links for commercial/source title changes and all variant edits, removing them for main identity changes', async () => {
    const b = await brand(), p = await part(b, 'MAIN', ['ALIAS']), s = await source(), r = await row(s, b, 'ALIAS');
    await link(r, p);
    await db.query("UPDATE supply.draft_rows SET purchase_price=12,stock=99,data=data || '{\"name\":\"New supplier title\",\"purchase_price\":\"12\",\"stock\":\"99\"}'::jsonb WHERE id=$1", [r.id]);
    assert.equal(await linkedCount(s.id), 1);
    let current = ok(await owner.request(`/api/catalog/parts/${p.id}`)).part;
    current = ok(await owner.request(`/api/catalog/parts/${p.id}`, 'PUT', { brand_id: b.id, name: 'Changed name', number: 'MAIN', variants: ['NEW-ALIAS'], revision: current.revision })).part;
    assert.equal(await linkedCount(s.id), 1, 'Removing the alias used for matching must preserve the explicit link.');
    ok(await owner.request(`/api/catalog/parts/${p.id}`, 'PUT', { brand_id: b.id, name: current.name, number: 'CHANGED-MAIN', variants: [], revision: current.revision }));
    assert.equal(await linkedCount(s.id), 0);
  });

  it('removes links when a supplier reuses its stable row ID for another identity', async () => {
    const b = await brand(), p = await part(b), s = await source(), r = await row(s, b, '00123');
    await link(r, p);
    await db.query("UPDATE supply.draft_rows SET data=jsonb_set(data,'{article_with_separators}','\"NEW-CODE\"') WHERE id=$1", [r.id]);
    assert.equal(await linkedCount(s.id), 0); assert.equal((await db.query('SELECT id FROM catalog.parts WHERE id=$1', [p.id])).rowCount, 1);
  });

  it('processes every filtered row beyond the visible page and creates one part for repeated offers', async () => {
    const b = await brand(), s = await source();
    for (let i = 0; i < 57; i++) await row(s, b, 'BULK-001', { name: `Synthetic bumper ${i}` });
    await row(s, b, 'OTHER-002', { name: 'Synthetic mirror' });
    const listed = ok(await owner.request(`/api/supplier-sources/${s.id}/rows?name=bumper`)); assert.equal(listed.total, 57); assert.equal(listed.rows.length, 50);
    const scheduled = await job(s, 'create', { name: 'bumper' }); assert.equal(scheduled.total, 57);
    await drain();
    const result = await report(scheduled.job.id); assert.equal(result.job.status, 'completed');
    assert.equal(Number(result.counts.created), 1); assert.equal(Number(result.counts.linked), 56);
    assert.equal(await linkedCount(s.id), 57);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 1);
    const repeated = await job(s, 'create', { name: 'bumper' }); await drain();
    assert.equal(Number((await report(repeated.job.id)).counts.already_linked), 57);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 1);
  });

  it('combines integer price, strict stock and change filters and queues exactly selected rows', async () => {
    const b = await brand(), s = await source(), outside = await source();
    const [a, other, border, high, missing, zero] = await Promise.all([
      row(s,b,'SEL-A'), row(s,b,'SEL-B'), row(s,b,'SEL-C'), row(s,b,'SEL-D'), row(s,b,'SEL-E'), row(s,b,'SEL-F'),
    ]);
    const foreign = await row(outside,b,'FOREIGN');
    const values = [[a.id,'10','3','increased'],[other.id,'20','5','new'],[border.id,'15','2','decreased'],
      [high.id,'20.01','8','increased'],[missing.id,'17','0','missing'],[zero.id,'15','0','decreased']];
    for (const [id,price,stock,change] of values) {
      await db.query('UPDATE supply.draft_rows SET purchase_price=$2,stock=$3,import_change=$4 WHERE id=$1',[id,price,stock,change]);
    }
    const query = (filters: Json) => `/api/supplier-sources/${s.id}/rows?${new URLSearchParams(filters)}`;
    const filters = {price_min:'10',price_max:'20',stock_gt:'2'};
    const filtered = ok(await owner.request(query(filters)));
    assert.deepEqual(new Set(filtered.rows.map((r: Json)=>r.id)),new Set([a.id,other.id]));
    assert.equal(filtered.change_summary.missing,1);
    assert.equal(filtered.change_summary.zero,1);
    assert.equal(ok(await owner.request(query({ ...filters,change:'increased' }))).total,1);
    assert.equal(ok(await owner.request(query({change:'zero'}))).rows[0].id,zero.id);
    status(await owner.request(query({price_min:'20',price_max:'10'})),400);
    status(await owner.request(query({price_min:'10.5'})),400);
    status(await owner.request(query({stock_gt:'-1'})),400);

    const endpoint = `/api/supplier-sources/${s.id}/catalog-jobs`;
    status(await owner.request(endpoint,'POST',{mode:'create',filters,row_ids:[]}),400);
    status(await owner.request(endpoint,'POST',{mode:'create',filters,row_ids:[a.id,foreign.id]}),409);
    status(await owner.request(endpoint,'POST',{mode:'create',filters,row_ids:[border.id]}),409);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM supply.catalog_jobs WHERE source_id=$1',[s.id])).rows[0].n,0);
    const selected = ok(await owner.request(endpoint,'POST',{mode:'create',filters,row_ids:[other.id,other.id]}));
    assert.equal(selected.total,1);
    assert.equal(selected.job.filters.selected_count,1);
    await drain();
    const outcome = await report(selected.job.id);
    assert.equal(outcome.items[0].draft_row_id,other.id);
    assert.equal(outcome.counts.created,1);
    assert.equal((await inspect(a.id)).link,null);
    const all = await job(s,'create',filters);
    assert.equal(all.total,2);
    await drain();
    assert.equal(await linkedCount(s.id),2);
  });

  it('supports link-only jobs and records skipped reasons with unchanged source/catalog data', async () => {
    const b = await brand(), p = await part(b, 'EXISTS'), s = await source();
    const exact = await row(s, b, 'EXISTS'); await row(s, b, 'ABSENT'); await row(s, `Missing ${randomUUID()}`, 'UNKNOWN');
    const scheduled = await job(s, 'link'); await drain(); const result = await report(scheduled.job.id);
    assert.equal(Number(result.counts.linked), 1); assert.equal(Number(result.counts.not_found), 1); assert.equal(Number(result.counts.unknown_brand), 1);
    assert.equal((await inspect(exact.id)).link.part_id, p.id); assert.equal(await linkedCount(s.id), 1);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 1);
    assert.ok(result.items.filter((i: Json) => ['not_found', 'unknown_brand'].includes(i.outcome)).every((i: Json) => i.reason));
  });

  it('excludes each case-insensitive literal stop word or phrase from lists and both bulk modes', async () => {
    const b = await brand(), s = await source(), otherSource = await source();
    const existingPart = await part(b, 'KEEP-LINK');
    await part(b, 'STOP-LINK');
    const existing = await row(s, b, 'KEEP-LINK', { name: 'Насос масляный топливный' });
    const fresh = await row(s, b, 'KEEP-CREATE', { name: 'Кронштейн 100xQOEM/A' });
    const blockedLink = await row(s, b, 'STOP-LINK', { name: 'Правая ОПОРА двигателя' });
    const blockedPhrase = await row(s, b, 'STOP-CREATE', { name: 'Насос ТОПЛИВНЫЙ в сборе' });
    const blockedLiteral = await row(s, b, 'STOP-LITERAL', { name: 'Кронштейн 100%_OEM\\A' });
    await row(s, b, 'OTHER-CATEGORY', { name: 'Опора', category: 'Other' });
    await row(otherSource, b, 'OTHER-SOURCE', { name: 'ОПОРА' });

    const base = { brand: b.name, category: 'Synthetic', price_min: '10', price_max: '10' };
    const filters = { ...base, stop_words: ' \r\n опора \r\nнасос топливный\n%_OEM\\A\nопора \n' };
    const normalized = 'опора\nнасос топливный\n%_OEM\\A';
    const list = (query: Json) => owner.request(`/api/supplier-sources/${s.id}/rows?${new URLSearchParams(query)}`);
    const filtered = ok(await list(filters));
    assert.equal(filtered.total, 2);
    assert.equal(filtered.stop_words_excluded, 3);
    assert.deepEqual(new Set(filtered.rows.map((r: Json) => r.id)), new Set([existing.id, fresh.id]));
    const byName = ok(await list({ ...filters, name: 'насос' }));
    assert.equal(byName.total, 1);
    assert.equal(byName.stop_words_excluded, 1);
    assert.equal(byName.rows[0].id, existing.id);
    const noStops = ok(await list({ ...base, stop_words: '\n  \r\n' }));
    assert.equal(noStops.total, 5);
    assert.equal(noStops.stop_words_excluded, 0);
    status(await list({ ...base, stop_words: 'a'.repeat(1001) }), 400);

    const linkJob = await job(s, 'link', filters);
    assert.equal(linkJob.total, 2);
    assert.equal(linkJob.job.filters.stop_words, normalized);
    await drain();
    const linked = await report(linkJob.job.id);
    assert.equal(linked.counts.linked, 1);
    assert.equal(linked.counts.not_found, 1);
    assert.equal((await inspect(existing.id)).link.part_id, existingPart.id);
    assert.equal((await inspect(blockedLink.id)).link, null);

    const endpoint = `/api/supplier-sources/${s.id}/catalog-jobs`;
    status(await owner.request(endpoint, 'POST', { mode: 'create', filters, row_ids: [fresh.id, blockedPhrase.id] }), 409);
    status(await owner.request(endpoint, 'POST', { mode: 'create', filters: { stop_words: 'a'.repeat(1001) } }), 400);
    const createJob = await job(s, 'create', filters);
    assert.equal(createJob.total, 2);
    await drain();
    const created = await report(createJob.job.id);
    assert.equal(created.counts.created, 1);
    assert.equal(created.counts.already_linked, 1);
    assert.deepEqual(new Set(created.items.map((item: Json) => item.draft_row_id)), new Set([existing.id, fresh.id]));
    for (const blocked of [blockedLink, blockedPhrase, blockedLiteral]) assert.equal((await inspect(blocked.id)).link, null);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 3);
    const selected = ok(await owner.request(endpoint, 'POST', { mode: 'create', filters, row_ids: [fresh.id] }));
    assert.equal(selected.total, 1);
    await drain();
    assert.equal((await report(selected.job.id)).counts.already_linked, 1);
  });

  it('flags conflicting new code chains before processing and keeps every affected row unlinked', async () => {
    const b = await brand(), s = await source();
    await row(s, b, 'CHAIN-X', { article_with_separators: 'CHAIN-Y' });
    await row(s, b, 'CHAIN-Y', { article_with_separators: 'CHAIN-Z' });
    const scheduled = await job(s); await drain();
    const result = await report(scheduled.job.id);
    assert.equal(result.job.status, 'completed'); assert.equal(Number(result.counts.conflict), 2);
    assert.equal(await linkedCount(s.id), 0);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
    const listed = ok(await owner.request(`/api/supplier-sources/${s.id}/catalog-jobs`));
    const saved = listed.jobs.find((j: Json) => j.id === scheduled.job.id);
    assert.equal(saved.status, 'completed'); assert.equal(saved.total, 2); assert.equal(saved.counts.conflict, 2);
    const filtered = ok(await owner.request(`/api/catalog-jobs/${scheduled.job.id}?outcome=conflict&page_size=1`));
    assert.equal(filtered.items_total, 2); assert.equal(filtered.items.length, 1);
  });

  it('accepts repeated existing primary/alias representations of the same catalog part', async () => {
    const b = await brand(), p = await part(b, 'PRIMARY-X', ['ALIAS-Y']), s = await source();
    const first = await row(s, b, 'PRIMARY-X', { article_with_separators: 'ALIAS-Y' });
    const second = await row(s, b, 'ALIAS-Y', { article_with_separators: 'PRIMARY-X' });
    const scheduled = await job(s); await drain(); const result = await report(scheduled.job.id);
    assert.equal(Number(result.counts.linked), 2); assert.equal(Number(result.counts.conflict ?? 0), 0);
    assert.equal((await inspect(first.id)).link.part_id, p.id); assert.equal((await inspect(second.id)).link.part_id, p.id);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 1);
  });

  it('enqueues a large selection promptly with a large history and preserves strict conflict rules', async () => {
    const b = await brand(), s = await source();
    const history = (await db.query(`INSERT INTO supply.catalog_jobs(source_id,created_by,mode,filters,status)
      VALUES($1,$2,'create','{}','completed') RETURNING id`, [s.id, ownerId])).rows[0].id;
    await db.query(`INSERT INTO supply.catalog_job_items(job_id,draft_row_id,expected,outcome)
      SELECT $1,gen_random_uuid(),'{}','not_found' FROM generate_series(1,70000)`, [history]);
    await db.query('ANALYZE supply.catalog_job_items');
    await db.query(`INSERT INTO supply.draft_rows(source_id,identity,raw_fields,data,brand,category,article_search,purchase_price,currency,last_import_id)
      SELECT $1,gen_random_uuid()::text,'[]',jsonb_build_object('brand',$2::text,'article','BULK-'||n,
        'name','Synthetic bumper','article_with_separators',NULL),$2,'Synthetic','BULK-'||n,10,'USD',$3
      FROM generate_series(1,1880) n`, [s.id, b.name, s.run]);
    await row(s, b, 'NEW-X', { article_with_separators: 'NEW-Y' });
    await row(s, b, 'NEW-Y', { article_with_separators: 'NEW-Z' });
    const existing = await part(b, 'KNOWN-X', ['KNOWN-Y']);
    const linked = await row(s, b, 'KNOWN-X', { article_with_separators: 'KNOWN-Y' });
    await link(linked, existing);
    await row(s, b, 'KNOWN-Y', { article_with_separators: 'KNOWN-X' });

    const start = performance.now();
    const scheduled = await job(s);
    assert.ok(performance.now() - start < 15_000, 'Enqueue must promptly return a persisted job');
    assert.equal(scheduled.total, 1884);
    assert.equal(scheduled.counts.conflict, 2);
    assert.equal(scheduled.counts.pending, 1882);
    await db.query('ANALYZE supply.catalog_job_items');
    const listed = ok(await owner.request(`/api/supplier-sources/${s.id}/catalog-jobs`));
    assert.equal(listed.jobs.find((j: Json) => j.id === history).total, 70000);
    assert.equal(await linkedCount(s.id), 1);
    ok(await owner.request(`/api/catalog-jobs/${scheduled.job.id}/cancel`, 'POST', {}));
  });

  it('freezes selected rows, skips changed/deleted rows, and resumes unfinished work using persisted state', async () => {
    const b = await brand(), s = await source();
    const unchanged = await row(s, b, 'FROZEN-ONE'), changed = await row(s, b, 'FROZEN-TWO'), removed = await row(s, b, 'FROZEN-THREE');
    const scheduled = await job(s, 'create', { name: 'bumper' }); assert.equal(scheduled.total, 3);
    const later = await row(s, b, 'LATER');
    await db.query("UPDATE supply.draft_rows SET data=jsonb_set(data,'{article}','\"AFTER-SNAPSHOT\"') WHERE id=$1", [changed.id]);
    await db.query('DELETE FROM supply.draft_rows WHERE id=$1', [removed.id]);
    assert.equal(await processNextCatalogJob(pool), true);
    await drain();
    const result = await report(scheduled.job.id); assert.equal(result.job.status, 'completed'); assert.equal(result.total, 3);
    assert.equal((await inspect(unchanged.id)).link?.part_id != null, true);
    assert.equal((await inspect(later.id)).link, null); assert.equal((await inspect(changed.id)).link, null);
    assert.equal(Number(result.counts.created), 1);
    assert.equal(result.items.filter((i: Json) => i.outcome === 'changed' || i.outcome === 'unavailable').length, 2);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 1);
  });

  it('cancels pending work and preserves the results already committed', async () => {
    const b = await brand(), s = await source();
    for (let i = 0; i < 4; i++) await row(s, b, `CANCEL-${i}`);
    const scheduled = await job(s); assert.equal(await processNextCatalogJob(pool), true);
    const before = await linkedCount(s.id); assert.equal(before, 1);
    ok(await owner.request(`/api/catalog-jobs/${scheduled.job.id}/cancel`, 'POST', {}));
    await drain(); const result = await report(scheduled.job.id);
    assert.equal(result.job.status, 'cancelled'); assert.equal(await linkedCount(s.id), before);
  });

  it('rechecks the initiating employee permissions before continuing a job', async () => {
    const operator = await employee(writePermissions), b = await brand(), s = await source(); await row(s, b, 'REVOKED');
    const scheduled = await job(s, 'create', {}, operator.browser);
    await db.query("DELETE FROM staff.group_permissions WHERE group_id=$1 AND permission_code='catalog.manage'", [operator.group]);
    await drain(); const result = await report(scheduled.job.id);
    assert.ok(['failed', 'cancelled'].includes(result.job.status)); assert.equal(await linkedCount(s.id), 0);
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
  });

  it('keeps catalog identities when a whole source is removed', async () => {
    const b = await brand(), s = await source(), r = await row(s, b, 'KEEP-CATALOG');
    const result = await create(r);
    ok(await owner.request(`/api/supplier-sources/${s.id}`, 'DELETE', {}));
    assert.equal((await db.query('SELECT draft_row_id FROM supply.part_links WHERE draft_row_id=$1', [r.id])).rowCount, 0);
    assert.equal(ok(await owner.request(`/api/catalog/parts/${result.part_id}`)).part.id, result.part_id);
  });

  it('rolls back a new part, its numbers, and link if the audit cannot be written', async () => {
    const b = await brand(), s = await source(), r = await row(s, b, 'AUDIT-ROLLBACK');
    const expected = (await inspect(r.id)).expected;
    await db.query(`CREATE FUNCTION public.reject_link_creation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_code='catalog.part.created' THEN RAISE EXCEPTION 'Synthetic link audit failure' USING ERRCODE='55000'; END IF; RETURN NEW; END; $$`);
    await db.query('CREATE TRIGGER reject_link_creation BEFORE INSERT ON staff.audit_events FOR EACH ROW EXECUTE FUNCTION public.reject_link_creation()');
    try {
      status(await owner.request(`/api/supplier-rows/${r.id}/catalog-part`, 'POST', { expected }), 500);
      assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM catalog.part_numbers WHERE brand_id=$1', [b.id])).rowCount, 0);
      assert.equal(await linkedCount(s.id), 0);
    } finally {
      await db.query('DROP TRIGGER reject_link_creation ON staff.audit_events'); await db.query('DROP FUNCTION public.reject_link_creation()');
    }
  });
});
