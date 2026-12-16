import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { hashPassword } from '../src/password.js';

type Json = Record<string, any>;
type Result = { status: number; data: Json; text: string; headers: Headers };
const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const password = randomBytes(16).toString('hex');
let admin: pg.Client;
let db: pg.Client;
let pool: pg.Pool;
let server: Server;
let origin: string;
let created = false;
let connected = false;
let ownerId: string;
let passwordHash: string;
let owner: Browser;

class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  async request(path: string, method = 'GET', body?: Json, options: { csrf?: boolean; origin?: string } = {}): Promise<Result> {
    const headers: Record<string, string> = { cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers.origin = options.origin ?? origin;
      if (options.csrf !== false) headers['x-csrf-token'] = this.csrf;
    }
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]!;
      const index = pair.indexOf('=');
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    let data: Json = {};
    try { data = JSON.parse(text); } catch { /* Static responses are asserted as text. */ }
    return { status: response.status, data, text, headers: response.headers };
  }
  async login(login: string) {
    this.csrf = ok(await this.request('/api/auth/csrf')).csrfToken;
    ok(await this.request('/api/auth/login', 'POST', { login, password }));
  }
}

function ok(result: Result): Json {
  assert.equal(result.status, 200, result.text);
  return result.data;
}

function status(result: Result, expected: number) {
  assert.equal(result.status, expected, result.text);
}

async function employee(permissions: string[]) {
  const login = `catalog_${randomUUID().replaceAll('-', '')}`;
  const userId = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
    VALUES($1,'Synthetic catalog operator',$2) RETURNING id`, [login, passwordHash])).rows[0].id;
  const groupId = (await db.query(`INSERT INTO staff.groups(code,name)
    VALUES($1,'Synthetic catalog group') RETURNING id`, [login])).rows[0].id;
  await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES($1,$2)', [userId, groupId]);
  for (const permission of permissions) {
    await db.query('INSERT INTO staff.group_permissions(group_id,permission_code) VALUES($1,$2)', [groupId, permission]);
  }
  const browser = new Browser();
  await browser.login(login);
  return { browser, userId, groupId };
}

async function brand(name = `Brand ${randomUUID()}`, browser = owner): Promise<Json> {
  return ok(await browser.request('/api/catalog/brands', 'POST', { name })).brand;
}

async function detail(id: string, browser = owner): Promise<Json> {
  return ok(await browser.request(`/api/catalog/parts/${id}`)).part;
}

async function part(brandId?: string, number = '00123', name = 'Synthetic catalog part', variants: string[] = []): Promise<Json> {
  return ok(await owner.request('/api/catalog/parts', 'POST', {
    brand_id: brandId ?? (await brand()).id, number, name, variants,
  })).part;
}

function updateBody(row: Json, changes: Json = {}): Json {
  return {
    brand_id: row.brand_id, name: row.name,
    number: row.numbers.find((n: Json) => n.is_primary).number,
    variants: row.numbers.filter((n: Json) => !n.is_primary).map((n: Json) => n.number),
    revision: row.revision, ...changes,
  };
}

async function save(row: Json, changes: Json = {}): Promise<Json> {
  return ok(await owner.request(`/api/catalog/parts/${row.id}`, 'PUT', updateBody(row, changes))).part;
}

async function list(query: Record<string, string | number> = {}) {
  return ok(await owner.request('/api/catalog/parts?' + new URLSearchParams(
    Object.entries(query).map(([key, value]) => [key, String(value)]),
  )));
}

async function successes(event?: string): Promise<number> {
  return Number((await db.query(`SELECT count(*) FROM staff.audit_events
    WHERE event_code LIKE 'catalog.%' AND outcome='success' AND ($1::text IS NULL OR event_code=$1)`, [event ?? null])).rows[0].count);
}

describe('isolated catalog editing through authenticated HTTP and restricted PostgreSQL role', { concurrency: false, timeout: 120_000 }, () => {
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
    assert.match(process.env.APP_DB_PASSWORD ?? '', /^[a-f0-9]{48}$/);
    await db.query('BEGIN');
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,3)');
      // The existing runtime password is reused; real local credentials are never replaced.
      await provisionRuntimeRole(db, process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    pool = new pg.Pool(runtimeDatabaseConfig(database));
    assert.equal((await pool.query('SELECT current_user')).rows[0].current_user, 'partsmarket_app');
    passwordHash = await hashPassword(password);
    ownerId = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('catalog_owner','Synthetic catalog owner',$1) RETURNING id`, [passwordHash])).rows[0].id;
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='super_admin'", [ownerId]);
    server = (await createApp(pool)).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    origin = `http://127.0.0.1:${address.port}`;
    owner = new Browser();
    await owner.login('catalog_owner');
  });

  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (pool) await pool.end();
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });
  it('requires catalog permissions and rechecks grants before writing', async () => {
    status(await new Browser().request('/api/catalog/parts'), 401);
    const unrelated = await employee(['admin.access', 'suppliers.read', 'suppliers.manage']);
    status(await unrelated.browser.request('/api/catalog/brands'), 403);
    status(await unrelated.browser.request('/api/catalog/parts'), 403);
    const reader = await employee(['admin.access', 'catalog.read']);
    const b = await brand(), p = await part(b.id);
    ok(await reader.browser.request('/api/catalog/brands'));
    ok(await reader.browser.request(`/api/catalog/parts/${p.id}`));
    status(await reader.browser.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Denied', number: 'DENIED' }), 403);
    status(await reader.browser.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, { name: 'Denied' })), 403);
    const manager = await employee(['admin.access', 'catalog.read', 'catalog.manage']);
    const managed = await brand(`Managed ${randomUUID()}`, manager.browser);
    await db.query("DELETE FROM staff.group_permissions WHERE group_id=$1 AND permission_code='catalog.manage'", [manager.groupId]);
    status(await manager.browser.request(`/api/catalog/brands/${managed.id}`, 'PUT', { name: 'Revoked', revision: managed.revision }), 403);
    assert.equal(ok(await owner.request(`/api/catalog/brands/${managed.id}`)).brand.name, managed.name);
    await assert.rejects(pool.query('DELETE FROM catalog.parts WHERE id=$1', [p.id]));
    await assert.rejects(pool.query('CREATE TABLE catalog.forbidden_runtime_table(id int)'));
  });

  it('checks CSRF and Origin before changing catalog data', async () => {
    const before = await successes(), name = `CSRF ${randomUUID()}`;
    status(await owner.request('/api/catalog/brands', 'POST', { name }, { csrf: false }), 403);
    status(await owner.request('/api/catalog/brands', 'POST', { name }, { origin: 'https://untrusted.invalid' }), 403);
    assert.equal((await db.query('SELECT id FROM catalog.brands WHERE name=$1', [name])).rowCount, 0);
    assert.equal(await successes(), before);
  });

  it('orders authorization after an in-flight permission revocation', async () => {
    const operator = await employee(['admin.access', 'catalog.read', 'catalog.manage']);
    const name = `Permission race ${randomUUID()}`;
    let pending: Promise<Result> | undefined;
    let open = false;
    await db.query('BEGIN');
    open = true;
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,2)');
      pending = operator.browser.request('/api/catalog/brands', 'POST', { name });
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        waiting = (await db.query(`SELECT EXISTS(SELECT 1 FROM pg_locks
          WHERE locktype='advisory' AND classid=742001 AND objid=2 AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting`)).rows[0].waiting;
        if (waiting) break;
        await delay(10);
      }
      assert.equal(waiting, true);
      await db.query("DELETE FROM staff.group_permissions WHERE group_id=$1 AND permission_code='catalog.manage'", [operator.groupId]);
      await db.query('COMMIT');
      open = false;
      status(await pending, 403);
      assert.equal((await db.query('SELECT id FROM catalog.brands WHERE name=$1', [name])).rowCount, 0);
    } finally {
      if (open) await db.query('ROLLBACK');
      if (pending) await pending;
    }
  });

  it('creates one part with a main number and optional variants, preserving zeros and raw spelling', async () => {
    const b = await brand(' Brand ' + randomUUID() + ' ');
    const raw = ' \t00Ab-12\r\n';
    const p = await part(b.id, raw, ' Original title ', ['00AB12', '00 AB 12']);
    assert.equal(p.name, ' Original title ');
    assert.equal(p.created_by, ownerId);
    assert.equal(typeof p.revision, 'string');
    assert.ok(p.created_at && p.updated_at && p.creator_name);
    assert.equal(p.brand_name, b.name);
    assert.equal(p.numbers.length, 3);
    const main = p.numbers.find((n: Json) => n.is_primary);
    assert.equal(main.id, p.primary_number_id);
    assert.equal(main.number, raw);
    assert.equal(main.strict_key, '00ab-12');
    assert.equal(main.search_key, '00ab12');
    assert.equal(p.numbers.filter((n: Json) => n.is_primary).length, 1);
    assert.deepEqual(new Set(p.numbers.map((n: Json) => n.number)), new Set([raw, '00AB12', '00 AB 12']));
    const response = await owner.request(`/api/catalog/parts/${p.id}`);
    assert.ok(!response.text.includes(passwordHash));
    assert.ok(!response.text.includes('password_hash'));
    const events = (await db.query("SELECT actor_user_id,actor_session_id FROM staff.audit_events WHERE event_code='catalog.part.created' AND resource_id=$1", [p.id])).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, ownerId);
    assert.ok(events[0].actor_session_id);
    const withoutVariants = ok(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Just main', number: 'SECOND' })).part;
    assert.equal(withoutVariants.numbers.length, 1);
  });

  it('creates brands through the normal endpoint and prevents strict duplicate canonical names', async () => {
    const b = await brand(` BrAnD-${randomUUID()} `);
    status(await owner.request('/api/catalog/brands', 'POST', { name: b.name.toUpperCase().trim() }), 409);
    const edited = ok(await owner.request(`/api/catalog/brands/${b.id}`, 'PUT', { name: 'Renamed ' + randomUUID(), revision: b.revision })).brand;
    assert.notEqual(edited.revision, b.revision);
    status(await owner.request(`/api/catalog/brands/${b.id}`, 'PUT', { name: 'Stale overwrite', revision: b.revision }), 409);
    const p = await part(edited.id);
    assert.equal(p.brand_id, edited.id);
    assert.equal(p.brand_name, edited.name);
  });

  it('rejects forged metadata, blank or oversized fields and invalid list filters without partial creation', async () => {
    const b = await brand();
    for (const extra of [{ created_by: randomUUID() }, { created_at: '2000-01-01' }, { revision: '99' }, { unexpected: true }]) {
      status(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Forged', number: 'FORGED', ...extra }), 400);
    }
    for (const name of ['', ' \t\n', 'B'.repeat(201)]) status(await owner.request('/api/catalog/brands', 'POST', { name }), 400);
    for (const changes of [{ name: 'N'.repeat(501) }, { name: ' \t' }, { number: 'A'.repeat(201) }, { number: '' }, { variants: [''] }, { variants: ['V'.repeat(201)] }, { brand_id: randomUUID() }]) {
      const result = await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Valid', number: 'VALID', ...changes });
      assert.ok(result.status >= 400 && result.status < 500, result.text);
    }
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
    status(await owner.request('/api/catalog/parts/not-a-uuid'), 400);
    status(await owner.request(`/api/catalog/parts/${randomUUID()}`), 404);
    for (const query of ['page=0', 'page_size=101', 'number_mode=fuzzy', 'unexpected=true']) status(await owner.request('/api/catalog/parts?' + query), 400);
  });

  it('shares strict uniqueness across main numbers and variants and separates different brands', async () => {
    const b = await brand();
    const first = await part(b.id, '001-AB', 'First', ['001AB']);
    const beforeParts = (await db.query('SELECT count(*) FROM catalog.parts')).rows[0].count;
    const beforeAudit = await successes();
    for (const payload of [
      { number: ' 001-ab ' }, { number: '001ab' },
      { number: 'NEW', variants: ['001AB'] },
      { number: 'DUP', variants: [' dup '] }, { number: 'NEW', variants: ['Alias', ' ALIAS '] },
    ]) {
      const result = await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Conflicting', ...payload });
      assert.ok(result.status >= 400 && result.status < 500, result.text);
    }
    assert.equal((await db.query('SELECT count(*) FROM catalog.parts')).rows[0].count, beforeParts);
    assert.equal(await successes(), beforeAudit);
    assert.deepEqual(await detail(first.id), first);
    await part((await brand()).id, '001AB');
  });

  it('updates brand, name, main spelling and the complete variant list atomically while retaining main UUID', async () => {
    const initial = await part(undefined, '001-AB', 'Initial', ['001AB', 'OLD']);
    const aliasId = initial.numbers.find((n: Json) => n.strict_key === '001ab').id;
    const nextBrand = await brand();
    const updated = await save(initial, {
      brand_id: nextBrand.id, name: 'Revised title', number: '0099-XX', variants: [' 001ab ', 'NEW-1'],
    });
    assert.equal(updated.id, initial.id);
    assert.equal(updated.primary_number_id, initial.primary_number_id);
    assert.equal(updated.brand_id, nextBrand.id);
    assert.equal(updated.name, 'Revised title');
    assert.equal(updated.created_by, initial.created_by);
    assert.equal(updated.created_at, initial.created_at);
    assert.ok(BigInt(updated.revision) > BigInt(initial.revision));
    assert.deepEqual(new Set(updated.numbers.map((n: Json) => n.number)), new Set(['0099-XX', ' 001ab ', 'NEW-1']));
    assert.equal(updated.numbers.find((n: Json) => n.strict_key === '001ab').id, aliasId);
    assert.deepEqual((await db.query('SELECT DISTINCT brand_id FROM catalog.part_numbers WHERE part_id=$1', [initial.id])).rows, [{ brand_id: nextBrand.id }]);
    const withoutVariants = await save(updated, { variants: [] });
    assert.equal(withoutVariants.numbers.length, 1);
    assert.equal(withoutVariants.primary_number_id, initial.primary_number_id);
  });

  it('promotes an existing spelling to main through a full edit while keeping the stable main UUID', async () => {
    const initial = await part(undefined, 'A-1', 'Main spelling swap', ['A1', 'ALT']);
    const unchangedAlias = initial.numbers.find((n: Json) => n.number === 'ALT');
    const updated = await save(initial, { number: 'A1', variants: ['A-1', 'ALT'] });
    assert.equal(updated.primary_number_id, initial.primary_number_id);
    assert.equal(updated.numbers.find((n: Json) => n.is_primary).number, 'A1');
    assert.equal(updated.numbers.find((n: Json) => n.number === 'ALT').id, unchangedAlias.id);
    assert.deepEqual(new Set(updated.numbers.map((n: Json) => n.number)), new Set(['A1', 'A-1', 'ALT']));
  });

  it('allows a brand correction when only discarded old spellings conflict in the target brand', async () => {
    const initial = await part(undefined, 'OLD-MAIN', 'Final-set validation', ['OLD-ALIAS']);
    const target = await brand();
    await part(target.id, 'OLD-MAIN', 'Existing main');
    await part(target.id, 'OLD-ALIAS', 'Existing alias spelling');
    const updated = await save(initial, { brand_id: target.id, number: 'NEW-MAIN', variants: [] });
    assert.equal(updated.brand_id, target.id);
    assert.equal(updated.primary_number_id, initial.primary_number_id);
    assert.deepEqual(updated.numbers.map((n: Json) => n.number), ['NEW-MAIN']);
  });

  it('rolls back the entire update when a new main or variant conflicts in the target brand', async () => {
    const p = await part(undefined, 'MAIN', 'Before', ['ALIAS']);
    const target = await brand();
    await part(target.id, 'TARGET', 'Other part', ['CLASH']);
    const beforeAudit = await successes(), before = await detail(p.id);
    for (const changes of [
      { brand_id: target.id, name: 'Should roll back', number: 'CLASH', variants: [] },
      { brand_id: target.id, name: 'Should roll back', number: 'FREE', variants: ['CLASH'] },
      { number: 'DUP', variants: [' dup '] },
    ]) {
      const result = await owner.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, changes));
      assert.ok(result.status >= 400 && result.status < 500, result.text);
      assert.deepEqual(await detail(p.id), before);
    }
    assert.equal(await successes(), beforeAudit);
  });

  it('rejects stale full edits and commits one of two concurrent saves with the same revision', async () => {
    const p = await part();
    const current = await save(p, { name: 'Current title', variants: ['CURRENT'] });
    const beforeAudit = await successes();
    status(await owner.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, { name: 'Stale title', variants: ['STALE'] })), 409);
    assert.deepEqual(await detail(p.id), current);
    assert.equal(await successes(), beforeAudit);
    const results = await Promise.all(['First editor', 'Second editor'].map(name => owner.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(current, { name }))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.ok(['First editor', 'Second editor'].includes((await detail(p.id)).name));
  });

  it('paginates and filters literal title fragments and strict or candidate numbers without duplicating parts', async () => {
    const b = await brand();
    const exact = await part(b.id, '00-A B', 'Rare % Valve Blue', ['00 A-B']);
    await part(b.id, '00AB', 'Rare X Valve Blue');
    await part(b.id, 'C3', 'Another blue valve');
    await part(b.id, 'D4', 'Different name');
    await part(b.id, 'E5', 'Another name');
    const first = await list({ brand_id: b.id, page: 1, page_size: 2 });
    const second = await list({ brand_id: b.id, page: 2, page_size: 2 });
    const third = await list({ brand_id: b.id, page: 3, page_size: 2 });
    assert.equal(first.total, 5);
    assert.equal(first.page_size, 2);
    assert.deepEqual([first.parts.length, second.parts.length, third.parts.length], [2, 2, 1]);
    assert.equal(new Set([...first.parts, ...second.parts, ...third.parts].map((p: Json) => p.id)).size, 5);
    const title = await list({ brand_id: b.id, name: 'valve % RARE' });
    assert.equal(title.total, 1);
    assert.equal(title.parts[0].id, exact.id);
    assert.equal((await list({ brand_id: b.id, number: ' 00-a b ' })).parts[0].id, exact.id);
    assert.equal((await list({ brand_id: b.id, number: '00AB', number_mode: 'candidate' })).total, 2);
    assert.equal((await list({ brand_id: b.id, number: '00AB' })).total, 1);
    assert.equal((await list({ brand_id: b.id, number: ' \t00-A\nB\r\f\v ', number_mode: 'candidate' })).total, 2);
    const updated = await save(await detail(exact.id), { variants: ['00 A-B', '00/A.B\u00a0'] });
    assert.equal((await list({ brand_id: b.id, number: '00/A.B\u00a0' })).parts[0].id, updated.id);
    assert.equal((await list({ brand_id: b.id, number: '00/AB', number_mode: 'candidate' })).total, 0);
    assert.equal((await list({ brand_id: b.id, number: '00/A.B', number_mode: 'candidate' })).total, 0);
  });

  it('keeps ordinary catalog writes independent of supplier data and permissions', async () => {
    const operator = await employee(['admin.access', 'catalog.read', 'catalog.manage']);
    const b = await brand(`Independent ${randomUUID()}`, operator.browser);
    const before = await db.query(`SELECT 'supplier' AS kind,count(*)::int AS n FROM supply.suppliers
      UNION ALL SELECT 'source',count(*)::int FROM supply.sources
      UNION ALL SELECT 'row',count(*)::int FROM supply.draft_rows ORDER BY kind`);
    const p = ok(await operator.browser.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Independent part', number: '001', variants: ['00-1'] })).part;
    assert.equal(p.created_by, operator.userId);
    ok(await operator.browser.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, { name: 'Independent edit' })));
    assert.deepEqual((await db.query(`SELECT 'supplier' AS kind,count(*)::int AS n FROM supply.suppliers
      UNION ALL SELECT 'source',count(*)::int FROM supply.sources
      UNION ALL SELECT 'row',count(*)::int FROM supply.draft_rows ORDER BY kind`)).rows, before.rows);
  });

  it('does not expose removed lifecycle, deletion or legacy supplier-link endpoints', async () => {
    const p = await part();
    for (const operation of ['verify', 'unverify', 'archive', 'restore', 'numbers']) {
      status(await owner.request(`/api/catalog/parts/${p.id}/${operation}`, 'POST', {}), 404);
    }
    status(await owner.request(`/api/catalog/parts/${p.id}`, 'DELETE'), 404);
    assert.equal(ok(await owner.request(`/api/catalog/parts/${p.id}/supplier-rows`)).total, 0);
    status(await owner.request(`/api/supplier-rows/${randomUUID()}/catalog`), 404);
    status(await owner.request(`/api/supplier-rows/${randomUUID()}/catalog-link`, 'PUT', {}), 404);
    status(await owner.request(`/api/supplier-rows/${randomUUID()}/create-part`, 'POST', {}), 404);
  });

  it('rolls back creation with all variants if the audit insert fails', async () => {
    const b = await brand();
    await db.query(`CREATE FUNCTION public.reject_catalog_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_code='catalog.part.created' THEN RAISE EXCEPTION 'Synthetic audit failure' USING ERRCODE='55000'; END IF; RETURN NEW; END; $$`);
    await db.query('CREATE TRIGGER reject_catalog_audit BEFORE INSERT ON staff.audit_events FOR EACH ROW EXECUTE FUNCTION public.reject_catalog_audit()');
    try {
      const before = await successes('catalog.part.created');
      status(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Audit rollback', number: 'AUDIT-MAIN', variants: ['AUDIT-ALIAS'] }), 500);
      assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM catalog.part_numbers WHERE brand_id=$1', [b.id])).rowCount, 0);
      assert.equal(await successes('catalog.part.created'), before);
    } finally {
      await db.query('DROP TRIGGER reject_catalog_audit ON staff.audit_events');
      await db.query('DROP FUNCTION public.reject_catalog_audit()');
    }
  });
});
