import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import XLSX from 'xlsx';
import { createApp } from '../src/app.js';
import { createClient } from '../src/db/client.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { applyMigrations } from '../src/db/migrations.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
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
let browser: Browser;
let ownerId: string;
let hash: string;
const defaultMapping = { brand: 0, article: 1, name: 2, purchase_price: 3, stock: 4, currency: 5, category: 6, rrp: 7 };
const headers = ['Brand', 'Article', 'Name', 'Purchase', 'Stock', 'Currency', 'Category', 'RRP'];
const line = (article = '00123', price = '12.340001', stock = '0', brand = 'ACME', category = '') =>
  [brand, article, 'Synthetic part', price, stock, 'USD', category, '15.000001'];

class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  async request(path: string, method = 'GET', body?: Json | Buffer, options: { csrf?: boolean; origin?: string; binary?: boolean; operation?: string; signal?: AbortSignal } = {}): Promise<Result> {
    const requestHeaders: Record<string, string> = { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') };
    if (method !== 'GET') {
      requestHeaders['content-type'] = options.binary ? 'application/octet-stream' : 'application/json';
      requestHeaders.origin = options.origin ?? origin;
      if (options.csrf !== false) requestHeaders['x-csrf-token'] = this.csrf;
      if (options.operation) requestHeaders['x-import-operation'] = options.operation;
    }
    const response = await fetch(origin + path, {
      method, headers: requestHeaders, signal: options.signal,
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? new Uint8Array(body).buffer : JSON.stringify(body),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]!;
      const index = pair.indexOf('=');
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    let data: Json = {};
    try { data = JSON.parse(text); } catch { /* File download is checked as bytes separately. */ }
    return { status: response.status, data, text, headers: response.headers };
  }
  async login(login: string) {
    this.csrf = (await this.request('/api/auth/csrf')).data.csrfToken;
    ok(await this.request('/api/auth/login', 'POST', { login, password }));
  }
  upload(source: string, body: Buffer, filename = 'synthetic.csv', options: { csrf?: boolean; origin?: string; operation?: string } = {}) {
    return this.request(`/api/supplier-sources/${source}/imports/upload?filename=${encodeURIComponent(filename)}`, 'POST', body, { ...options, binary: true });
  }
}
function ok(result: Result): Json {
  assert.equal(result.status, 200, result.text);
  return result.data;
}
function denied(result: Result) { assert.ok(result.status >= 400 && result.status < 500, `${result.status}: ${result.text}`); }
function summary(result: Result) { const d = ok(result); return d.run ?? d; }
function encode(rows: string[][], type: 'csv' | 'xls' | 'xlsx' = 'csv'): Buffer {
  if (type === 'csv') return Buffer.from(rows.map(r => r.map(v => `"${v.replaceAll('"', '""')}"`).join(',')).join('\r\n'), 'utf8');
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: type });
}
async function supplier() { return ok(await browser.request('/api/suppliers', 'POST', { name: `Synthetic ${randomUUID()}` })).id as string; }
async function source(supplierId: string, options: Json = {}) {
  return ok(await browser.request(`/api/suppliers/${supplierId}/sources`, 'POST', {
    name: `Source ${randomUUID()}`, status: 'active', warehouse_id: null,
    ...options,
  })).id as string;
}
async function upload(sourceId: string, rows: string[][], type: 'csv' | 'xls' | 'xlsx' = 'csv') {
  return ok(await browser.upload(sourceId, encode([headers, ...rows], type), `synthetic.${type}`));
}
async function validate(runId: string, options: Json = {}) {
  return summary(await browser.request(`/api/supplier-imports/${runId}/validate`, 'POST', {
    profile_name: 'Synthetic format', sheet: 'Sheet1', header_row: 1,
    mapping: defaultMapping, default_currency: '', decimal_separator: '.',
    encoding: 'utf8', delimiter: ',', supplier_data_at: null, ...options,
  }));
}
async function apply(runId: string, total: number, resetMissingStock?: boolean) {
  return browser.request(`/api/supplier-imports/${runId}/apply`, 'POST', {
    expected_rows: total, ...(resetMissingStock === undefined ? {} : { reset_missing_stock: resetMissingStock }),
  });
}
async function imported(sourceId: string, rows: string[][], type: 'csv' | 'xls' | 'xlsx' = 'csv') {
  const uploaded = await upload(sourceId, rows, type);
  const validated = await validate(uploaded.id);
  assert.equal(validated.status, 'ready', JSON.stringify(validated));
  assert.equal(validated.rejected_rows, 0);
  ok(await apply(uploaded.id, validated.total_rows));
  return uploaded.id as string;
}
async function rows(sourceId: string, query = '') {
  return ok(await browser.request(`/api/supplier-sources/${sourceId}/rows${query ? `?${query}` : ''}`));
}
async function employee(permissions: string[]) {
  const login = `import_${randomUUID().replaceAll('-', '')}`;
  const userId = (await db.query('INSERT INTO staff.users(login,display_name,password_hash) VALUES($1,$2,$3) RETURNING id', [login, 'Import test', hash])).rows[0].id;
  const groupId = (await db.query('INSERT INTO staff.groups(code,name) VALUES($1,$2) RETURNING id', [login, 'Import test group'])).rows[0].id;
  await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES($1,$2)', [userId, groupId]);
  for (const permission of permissions) await db.query('INSERT INTO staff.group_permissions(group_id,permission_code) VALUES($1,$2)', [groupId, permission]);
  const b = new Browser();
  await b.login(login);
  return b;
}

describe('supplier imports through authenticated HTTP and restricted runtime PostgreSQL role', { concurrency: false, timeout: 180_000 }, () => {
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
      // Reuse the existing runtime password; never alter the local application's credentials.
      await provisionRuntimeRole(db, process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    pool = new pg.Pool(runtimeDatabaseConfig(database));
    assert.equal((await pool.query('SELECT current_user')).rows[0].current_user, 'partsmarket_app');
    hash = await hashPassword(password);
    ownerId = (await db.query("INSERT INTO staff.users(login,display_name,password_hash) VALUES('import_owner','Import owner',$1) RETURNING id", [hash])).rows[0].id;
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='super_admin'", [ownerId]);
    server = (await createApp(pool)).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    origin = `http://127.0.0.1:${address.port}`;
    browser = new Browser();
    await browser.login('import_owner');
  });
  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (pool) await pool.end();
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('requires current supplier permissions and checks CSRF/origin on raw uploads', async () => {
    const s = await source(await supplier());
    assert.equal((await new Browser().request('/api/suppliers')).status, 401);
    const staff = await employee(['admin.access', 'staff.users.manage', 'staff.groups.manage', 'staff.sessions.manage', 'staff.audit.read']);
    assert.equal((await staff.request('/api/suppliers')).status, 403);
    assert.equal((await staff.upload(s, encode([headers, line()]))).status, 403);
    const reader = await employee(['admin.access', 'suppliers.read']);
    ok(await reader.request('/api/suppliers'));
    assert.equal((await reader.request('/api/suppliers', 'POST', { name: 'Forbidden' })).status, 403);
    assert.equal((await reader.upload(s, encode([headers, line()]))).status, 403);
    assert.equal((await reader.request(`/api/supplier-import-operations/${randomUUID()}`)).status, 403);
    denied(await browser.upload(s, encode([headers, line()]), 'synthetic.csv', { csrf: false }));
    denied(await browser.upload(s, encode([headers, line()]), 'synthetic.csv', { origin: 'https://other.invalid' }));
    assert.equal((await db.query('SELECT count(*) FROM supply.imports WHERE source_id=$1', [s])).rows[0].count, '0');
  });

  it('reports in-flight import stages without waiting for the importing session transaction', async () => {
    const s = await source(await supplier());
    const otherSession = new Browser();
    await otherSession.login('import_owner');
    async function whileLocked(lock: string, stage: string, start: (operation: string) => Promise<Result>) {
      const operation = randomUUID(), path = `/api/supplier-import-operations/${operation}`;
      await db.query('BEGIN');
      let pending: Promise<Result> | undefined;
      try {
        await db.query(lock);
        pending = start(operation);
        let progress: Json | null = null;
        for (let attempt = 0; attempt < 50; attempt++) {
          progress = ok(await browser.request(path, 'GET', undefined, { signal: AbortSignal.timeout(2000) })).progress;
          if (progress?.stage === stage) break;
          await delay(50);
        }
        assert.equal(progress?.stage, stage);
        assert.equal(typeof progress.updated_at, 'number');
        assert.equal(ok(await otherSession.request(path)).progress, null);
        assert.equal((await new Browser().request(path)).status, 401);
      } finally {
        await db.query('ROLLBACK');
        if (pending) await pending;
      }
      const response = ok(await pending!);
      assert.equal(ok(await browser.request(path)).progress, null);
      return response;
    }
    const uploaded = await whileLocked('LOCK TABLE supply.files IN SHARE MODE', 'storing_file',
      operation => browser.upload(s, encode([headers, line()]), 'progress.csv', { operation }));
    assert.equal(uploaded.status, 'uploaded');
    const checked = await whileLocked('LOCK TABLE supply.import_rows IN SHARE MODE', 'staging_rows',
      operation => browser.request(`/api/supplier-imports/${uploaded.id}/validate`, 'POST', {
        profile_name: 'Progress', sheet: 'Sheet1', header_row: 1, mapping: defaultMapping,
      }, { operation }));
    assert.equal(checked.status, 'ready');
    const saved = await whileLocked('LOCK TABLE supply.draft_rows IN SHARE MODE', 'comparing_stock',
      operation => browser.request(`/api/supplier-imports/${uploaded.id}/apply`, 'POST', { expected_rows: 1 }, { operation }));
    assert.equal(saved.status, 'published');
    assert.equal((await rows(s)).total, 1);
    const operation = randomUUID(), failure = await browser.request(`/api/supplier-imports/${uploaded.id}/apply`, 'POST', { expected_rows: 1 }, { operation });
    assert.equal(failure.status, 409);
    assert.equal(ok(await browser.request(`/api/supplier-import-operations/${operation}`)).progress, null);
  });

  it('keeps warehouse logistics and source ownership explicit without storing API secrets', async () => {
    const a = await supplier(), b = await supplier();
    const warehouse = ok(await browser.request(`/api/suppliers/${a}/warehouses`, 'POST', {
      name: 'Synthetic Kyiv', external_code: 'K01', status: 'active', location: 'Kyiv', delivery_days_min: 1,
      delivery_days_max: 3, delivery_cost: '125.75', delivery_currency: 'UAH', delivery_notes: 'Per parcel',
    }));
    const sourceId = await source(a, { warehouse_id: warehouse.id });
    assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source.warehouse_id, warehouse.id);
    denied(await browser.request(`/api/suppliers/${b}/sources`, 'POST', {
      name: 'Foreign warehouse', warehouse_id: warehouse.id, status: 'active',
    }));
    const detail = ok(await browser.request(`/api/suppliers/${a}`));
    assert.equal(detail.warehouses[0].location, 'Kyiv');
    assert.equal(detail.warehouses[0].delivery_days_max, 3);
    assert.equal(Number(detail.warehouses[0].delivery_cost), 125.75);
    denied(await browser.request(`/api/suppliers/${a}/integration`, 'PUT', { api_url: 'https://supplier.invalid/api', api_key: 'synthetic-secret-must-not-be-stored' }));
    const audit = await db.query("SELECT details::text FROM staff.audit_events WHERE actor_user_id=$1", [ownerId]);
    assert.ok(!JSON.stringify(audit.rows).includes('synthetic-secret-must-not-be-stored'));
  });

  it('accepts each of CSV, XLS and XLSX with leading zeros and exact money while distinguishing unknown stock', async () => {
    for (const type of ['csv', 'xls', 'xlsx'] as const) {
      const s = await source(await supplier());
      const original = encode([headers, line('00123', '12.340001', '0'), line('00009', '1.000009', '')], type);
      const uploaded = ok(await browser.upload(s, original, `synthetic.${type}`));
      const checked = await validate(uploaded.id);
      assert.equal(checked.status, 'ready');
      ok(await apply(uploaded.id, checked.total_rows));
      const run = uploaded.id;
      const fileResponse = await fetch(`${origin}/api/supplier-imports/${run}/file`, {
        headers: { cookie: [...browser.cookies].map(([key, value]) => `${key}=${value}`).join('; ') },
      });
      assert.equal(fileResponse.status, 200);
      assert.equal(Buffer.from(await fileResponse.arrayBuffer()).equals(original), true);
      assert.match(fileResponse.headers.get('content-disposition') ?? '', /attachment/);
      const current = await rows(s);
      assert.equal(current.total, 2, type);
      assert.deepEqual(current.rows.map((r: Json) => r.data.article).sort(), ['00009', '00123']);
      const unknown = current.rows.find((r: Json) => r.data.article === '00009');
      const zero = current.rows.find((r: Json) => r.data.article === '00123');
      assert.equal(unknown.data.stock, null);
      assert.equal(Number(zero.data.stock), 0);
      assert.equal(zero.data.category, null);
      assert.equal(zero.data.currency, 'USD');
      assert.ok(JSON.stringify(zero.raw_fields).includes('00123'));
      const exact = (await db.query('SELECT purchase_price::text,rrp::text,stock::text,currency FROM supply.draft_rows WHERE source_id=$1 AND data->>\'article\'=$2', [s, '00123'])).rows[0];
      assert.deepEqual(exact, { purchase_price: '12.340001', rrp: '15.000001', stock: '0.000000', currency: 'USD' });
      assert.equal((await db.query('SELECT count(*) FROM supply.files f JOIN supply.imports i ON i.file_id=f.id WHERE i.id=$1', [run])).rows[0].count, '1');
      const history = ok(await browser.request(`/api/supplier-sources/${s}/imports?page=1`));
      assert.equal(history.total, 1);
      assert.equal(history.imports[0].status, 'published');
      const sourceDetail = ok(await browser.request(`/api/supplier-sources/${s}`));
      assert.ok(sourceDetail.source.last_success_at);
      assert.ok(sourceDetail.source.last_attempt_at);
      assert.equal(sourceDetail.source.supplier_data_at, null);
    }
  });

  it('updates the same rows after reordered data and an alternative column mapping, preserving sources and brands', async () => {
    const supplierId = await supplier();
    const first = await source(supplierId), second = await source(supplierId);
    await imported(first, [line('0001', '5', '1', 'ACME'), line('0001', '6', '2', 'OTHER')]);
    await imported(second, [line('0001', '99', '9', 'ACME')]);
    const before = await rows(first);
    const uploaded = ok(await browser.upload(first, encode([
      ['Code', 'Maker', 'Description', 'Currency', 'Quantity', 'Cost', 'RRP', 'Category'],
      ['0001', 'OTHER', 'Changed name', 'USD', '7', '8.000001', '10', ''],
      ['0001', 'ACME', 'Other name', 'USD', '4', '7.000001', '10', ''],
    ])));
    const check = await validate(uploaded.id, { profile_name: 'Alternative', mapping: { article: 0, brand: 1, name: 2, currency: 3, stock: 4, purchase_price: 5, rrp: 6, category: 7 } });
    assert.equal(check.new_rows, 0);
    assert.equal(check.updated_rows, 2);
    ok(await apply(uploaded.id, 2));
    const after = await rows(first);
    assert.equal(after.total, 2);
    assert.deepEqual(after.rows.map((r: Json) => r.id).sort(), before.rows.map((r: Json) => r.id).sort());
    assert.equal(Number(after.rows.find((r: Json) => r.data.brand === 'ACME').data.purchase_price), 7.000001);
    assert.equal(Number((await rows(second)).rows[0].data.purchase_price), 99);
    assert.equal((await rows(first, 'brand=OTHER')).total, 1);
    assert.equal((await rows(first, 'article=0001')).total, 2);
    const detail = ok(await browser.request(`/api/supplier-sources/${first}`));
    assert.equal(detail.profiles.length, 2);
  });

  it('prefills a new upload with the last applied profile and clears the previous data date', async () => {
    const sourceId = await source(await supplier());
    const first = await upload(sourceId, [line('001')]);
    const checked = await validate(first.id, { profile_name: 'Original columns', supplier_data_at: '2025-01-01T00:00:00.000Z' });
    assert.equal(checked.status, 'ready');
    ok(await apply(first.id, 1));

    const alternative = await upload(sourceId, [line('002')]);
    assert.deepEqual(alternative.config.mapping, defaultMapping);
    assert.equal(alternative.config.profile_name, 'Original columns');
    assert.equal(alternative.config.supplier_data_at, null);
    assert.equal(alternative.config.delimiter, ',');
    assert.equal(alternative.status, 'uploaded');
    assert.equal((await validate(alternative.id, { profile_name: 'Other checked profile' })).status, 'ready');

    const next = await upload(sourceId, [line('001', '20'), line('003')]);
    assert.equal(next.config.profile_name, 'Original columns');
    const detail = ok(await browser.request(`/api/supplier-sources/${sourceId}`));
    assert.deepEqual(detail.default_profile, next.config);
    const result = summary(await browser.request(`/api/supplier-imports/${next.id}/validate`, 'POST', next.config));
    assert.equal(result.status, 'ready');
    assert.equal(result.updated_rows, 1);
    assert.equal(result.new_rows, 1);
  });

  it('optionally maps separator codes in CSV, XLS and XLSX and can recheck a saved file without changing row identity', async () => {
    const code = ' \t00012-AB / 07.\u00a0 ';
    for (const type of ['csv', 'xls', 'xlsx'] as const) {
      const sourceId = await source(await supplier());
      const original = encode([[...headers, 'Code with separators'], [...line('00123'), code], [...line('00009'), '']], type);
      const uploaded = ok(await browser.upload(sourceId, original, `optional-code.${type}`));
      const ignored = await validate(uploaded.id);
      assert.equal(ignored.status, 'ready');
      ok(await apply(uploaded.id, 2));
      const before = await rows(sourceId);
      assert.ok(before.rows.every((row: Json) => row.data.article_with_separators === null));
      assert.equal(before.rows.find((row: Json) => row.data.article === '00123').raw_fields[8], code);
      assert.ok(before.rows.every((row: Json) => !Object.hasOwn(row, 'catalog_link')));

      const rechecked = summary(await browser.request(`/api/supplier-imports/${uploaded.id}/recheck`, 'POST', {}));
      const mapped = await validate(rechecked.id, { profile_name: 'Separator code', mapping: { ...defaultMapping, article_with_separators: 8 } });
      assert.equal(mapped.status, 'ready');
      assert.equal(mapped.new_rows, 0);
      assert.equal(mapped.updated_rows, 2);
      const preview = ok(await browser.request(`/api/supplier-imports/${rechecked.id}`)).preview;
      assert.equal(preview.find((row: Json) => row.data.article === '00123').data.article_with_separators, code);
      ok(await apply(rechecked.id, 2));
      const after = await rows(sourceId);
      assert.deepEqual(after.rows.map((row: Json) => [row.id, row.identity, row.article_search]).sort(),
        before.rows.map((row: Json) => [row.id, row.identity, row.article_search]).sort());
      assert.equal(after.rows.find((row: Json) => row.data.article === '00123').data.article_with_separators, code);
      assert.equal(after.rows.find((row: Json) => row.data.article === '00009').data.article_with_separators, null);
      const detail = ok(await browser.request(`/api/supplier-sources/${sourceId}`));
      assert.equal(detail.profiles.find((entry: Json) => entry.name === 'Separator code').config.mapping.article_with_separators, 8);

      const unmapped = summary(await browser.request(`/api/supplier-imports/${rechecked.id}/recheck`, 'POST', {}));
      const cleared = await validate(unmapped.id);
      assert.equal(cleared.new_rows, 0);
      assert.equal(cleared.updated_rows, 2);
      ok(await apply(unmapped.id, 2));
      const current = await rows(sourceId);
      assert.ok(current.rows.every((row: Json) => row.data.article_with_separators === null));
      assert.deepEqual(current.rows.map((row: Json) => row.id).sort(), before.rows.map((row: Json) => row.id).sort());
      assert.equal((await db.query('SELECT count(DISTINCT file_id) FROM supply.imports WHERE source_id=$1', [sourceId])).rows[0].count, '1');
    }
  });

  it('updates or remaps only the separator-code value and still rejects duplicate main brand/article keys', async () => {
    const sourceId = await source(await supplier());
    const mapping = { ...defaultMapping, article_with_separators: 8 };
    const first = ok(await browser.upload(sourceId, encode([[...headers, 'Separator code'], [...line('00123'), '00-123']])));
    assert.equal((await validate(first.id, { mapping })).status, 'ready');
    ok(await apply(first.id, 1));
    const before = (await rows(sourceId)).rows[0];

    const changed = ok(await browser.upload(sourceId, encode([
      [...headers, 'Old code column', 'New code column'], [...line('00123'), 'ignored', ' 00 123 '],
    ])));
    const checked = await validate(changed.id, { mapping: { ...defaultMapping, article_with_separators: 9 } });
    assert.equal(checked.status, 'ready');
    assert.equal(checked.new_rows, 0);
    assert.equal(checked.updated_rows, 1);
    ok(await apply(changed.id, 1));
    const after = (await rows(sourceId)).rows[0];
    assert.equal(after.id, before.id);
    assert.equal(after.identity, before.identity);
    assert.equal(after.article_search, before.article_search);
    assert.equal(after.data.article, '00123');
    assert.equal(after.data.article_with_separators, ' 00 123 ');
    assert.equal((await rows(sourceId, 'article=00-')).total, 0);
    assert.equal((await rows(sourceId, 'article=00123')).total, 1);

    const duplicate = ok(await browser.upload(sourceId, encode([
      [...headers, 'Separator code'], [...line('00123'), '00-123'], [...line('00123'), '00 123'],
    ])));
    const rejected = await validate(duplicate.id, { mapping });
    assert.equal(rejected.status, 'invalid');
    assert.equal(rejected.rejected_rows, 2);
    denied(await apply(duplicate.id, 2));
    assert.equal((await rows(sourceId)).rows[0].data.article_with_separators, ' 00 123 ');
  });

  it('preserves numeric zero masks for separator codes and rejects mapped unsafe/formula values without overwriting prior offers', async () => {
    const sourceId = await source(await supplier());
    const mapping = { ...defaultMapping, article_with_separators: 8 };
    const baseline = ok(await browser.upload(sourceId, encode([[...headers, 'Separator code'], [...line('00004', '20'), 'OLD-00004']])));
    assert.equal((await validate(baseline.id, { mapping })).status, 'ready');
    ok(await apply(baseline.id, 1));

    const workbook = XLSX.utils.book_new();
    const sheet = XLSX.utils.aoa_to_sheet([
      [...headers, 'Separator code'], [...line('00001'), ''], [...line('00004', '99'), ''],
      [...line('00005'), ''], [...line('00006'), ''],
    ]);
    sheet.I2 = { t: 'n', v: 123, z: '000000' };
    sheet.I3 = { t: 'n', v: 9007199254740992 };
    sheet.I4 = { t: 'n', v: 123, f: '1+122' };
    XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
    const original = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    const uploaded = ok(await browser.upload(sourceId, original, 'numeric-code.xlsx'));
    const checked = await validate(uploaded.id, { mapping });
    assert.equal(checked.status, 'ready');
    assert.equal(checked.total_rows, 4);
    assert.equal(checked.rejected_rows, 2);
    const detail = ok(await browser.request(`/api/supplier-imports/${uploaded.id}`));
    assert.equal(detail.errors.length, 2);
    assert.ok(detail.errors.every((row: Json) => row.error.includes('article_with_separators')));
    ok(await apply(uploaded.id, 4));
    const current = await rows(sourceId);
    assert.equal(current.total, 3);
    assert.equal(current.rows.find((row: Json) => row.data.article === '00001').data.article_with_separators, '000123');
    assert.equal(current.rows.find((row: Json) => row.data.article === '00006').data.article_with_separators, null);
    const old = current.rows.find((row: Json) => row.data.article === '00004');
    assert.equal(old.data.article_with_separators, 'OLD-00004');
    assert.equal(old.data.purchase_price, '20');

    const rechecked = summary(await browser.request(`/api/supplier-imports/${uploaded.id}/recheck`, 'POST', {}));
    const ignored = await validate(rechecked.id);
    assert.equal(ignored.status, 'ready');
    assert.equal(ignored.rejected_rows, 0);
    assert.equal(ignored.total_rows, 4);
    ok(await apply(rechecked.id, 4));
    assert.ok((await rows(sourceId)).rows.every((row: Json) => row.data.article_with_separators === null));
  });

  it('saves valid rows from a mixed file and reports rows with missing required values', async () => {
    const s = await source(await supplier());
    await imported(s, [line('00001', '10', '2'), line('00002', '20', '3')]);
    const missingName = line('00002', '99', '9');
    missingName[2] = '   ';
    const missingNameRepeated = line('00003', '88');
    missingNameRepeated[2] = '';
    const attempt = await upload(s, [
      line('00001', '11', '4'), missingName, missingNameRepeated, line('00003', '30', ''),
    ]);

    const checked = await validate(attempt.id);
    assert.equal(checked.status, 'ready');
    assert.equal(checked.total_rows, 4);
    assert.equal(checked.new_rows, 1);
    assert.equal(checked.updated_rows, 1);
    assert.equal(checked.rejected_rows, 2);
    const report = ok(await browser.request(`/api/supplier-imports/${attempt.id}`));
    assert.deepEqual(report.errors.map((row: Json) => row.row_number), [3, 4]);
    assert.ok(report.errors.every((row: Json) => row.error.includes('Не указано название')));

    const saved = ok(await apply(attempt.id, 4, false));
    assert.equal(saved.status, 'published');
    assert.equal(saved.rejected_rows, 2);
    const positions = (await rows(s)).rows.map((row: Json) => row.data).sort((a: Json, b: Json) => a.article.localeCompare(b.article));
    assert.deepEqual(positions.map((row: Json) => [row.article, row.purchase_price, row.stock]), [
      ['00001', '11', '4'], ['00002', '20', '3'], ['00003', '30', null],
    ]);
  });

  it('rejects every ambiguous duplicate and invalid price/currency without changing the last published state', async () => {
    const s = await source(await supplier());
    const priorRun = await imported(s, [line()]);
    const prior = await rows(s);
    const duplicate = await upload(s, [line('00123', '20'), line('00123', '30')]);
    const duplicateCheck = await validate(duplicate.id);
    assert.equal(duplicateCheck.status, 'invalid');
    assert.equal(duplicateCheck.rejected_rows, 2);
    denied(await apply(duplicate.id, 2));
    const invalid = await upload(s, [line('00222', '-1'), ['ACME', '00333', 'Part', '1.2345678', '0', 'USD', '', ''], ['ACME', '00444', 'Part', '10', '0', '', '', '']]);
    const invalidCheck = await validate(invalid.id);
    assert.equal(invalidCheck.status, 'invalid');
    assert.equal(invalidCheck.rejected_rows, 3);
    const report = ok(await browser.request(`/api/supplier-imports/${invalid.id}`));
    assert.equal(report.errors.length, 3);
    assert.ok(report.errors.every((r: Json) => r.row_number >= 2 && r.error));
    assert.deepEqual((await rows(s)).rows, prior.rows);
    const detail = ok(await browser.request(`/api/supplier-sources/${s}`));
    assert.equal(detail.source.last_import_id, priorRun);
    assert.equal((await db.query('SELECT count(*) FROM supply.import_rows WHERE run_id=$1', [invalid.id])).rows[0].count, '3');
  });

  it('uses brand and article with optional packaging as the fixed row key', async () => {
    const sourceId = await source(await supplier());
    const packageHeader = [...headers, 'Packaging'];
    const uploaded = ok(await browser.upload(sourceId, encode([packageHeader, [...line('0001'), '1'], [...line('0001'), '10'], [...line('0001', '20', '2', 'OTHER'), '1']])));
    const mapping = { ...defaultMapping, packaging: 8 };
    const checked = await validate(uploaded.id, { mapping });
    assert.equal(checked.status, 'ready');
    ok(await apply(uploaded.id, 3));
    const before = await rows(sourceId);
    assert.equal(before.total, 3);
    const again = ok(await browser.upload(sourceId, encode([packageHeader, [...line('0001', '13', '3', 'OTHER'), '1'], [...line('0001', '15', '4'), '10'], [...line('0001', '17', '5'), '1']])));
    const checkAgain = await validate(again.id, { mapping });
    assert.equal(checkAgain.new_rows, 0);
    assert.equal(checkAgain.updated_rows, 3);
    ok(await apply(again.id, 3));
    assert.deepEqual((await rows(sourceId)).rows.map((r: Json) => r.id).sort(), before.rows.map((r: Json) => r.id).sort());
  });

  it('keeps absent rows and their existing stock when stock reset is unchecked', async () => {
    const sourceId = await source(await supplier());
    await imported(sourceId, [line('001', '10', '7'), line('002', '20', '8')]);
    const next = await upload(sourceId, [line('001', '11', '6')]);
    await validate(next.id);
    denied(await apply(next.id, 2));
    const saved = ok(await apply(next.id, 1, false));
    assert.equal(saved.reset_missing_stock, false);
    assert.equal(saved.zeroed_stock_rows, 0);
    const current = await rows(sourceId);
    assert.equal(current.total, 2);
    const absent = current.rows.find((r: Json) => r.data.article === '002');
    assert.equal(absent.active, true);
    assert.equal(Number(absent.data.stock), 8);
    assert.equal(Number(current.rows.find((r: Json) => r.data.article === '001').data.stock), 6);
  });

  it('resets stock by default for absent and rejected rows only on successful repeat apply', async () => {
    const supplierId = await supplier();
    const s = await source(supplierId), other = await source(supplierId);
    const brandName = `Reset ${randomUUID()}`;
    await imported(s, [line('001', '10', '7', brandName), line('002', '20', '8', brandName), line('003', '30', '6', brandName),
      line('004', '40', '', brandName), line('005', '50', '9', brandName)]);
    await imported(other, [line('002', '99', '11', brandName)]);
    const before = (await rows(s)).rows.find((row: Json) => row.data.article === '002');
    const brand = ok(await browser.request('/api/catalog/brands', 'POST', { name: brandName })).brand;
    const part = ok(await browser.request('/api/catalog/parts', 'POST', { brand_id: brand.id, name: 'Catalog part', number: '002', variants: [] })).part;
    const inspection = ok(await browser.request(`/api/supplier-rows/${before.id}/catalog`));
    assert.equal(ok(await browser.request(`/api/supplier-rows/${before.id}/part-link`, 'POST', { expected: inspection.expected, part_id: part.id })).part_id, part.id);

    const rejected = line('003', '300', '99', brandName); rejected[2] = '';
    const next = await upload(s, [line('001', '11', '4', brandName), rejected, line('005', '51', '', brandName), line('006', '60', '3', brandName)]);
    const check = await validate(next.id);
    assert.equal(check.status, 'ready');
    assert.equal(check.rejected_rows, 1);
    denied(await apply(next.id, 99));
    assert.equal((await rows(s)).rows.find((row: Json) => row.id === before.id).data.stock, '8');
    const saved = ok(await apply(next.id, 4));
    assert.equal(saved.reset_missing_stock, true);
    assert.equal(saved.zeroed_stock_rows, 3);
    const current = (await rows(s)).rows;
    const stocks = Object.fromEntries(current.map((row: Json) => [row.data.article, row.data.stock]));
    assert.deepEqual(stocks, { '001': '4', '002': '0', '003': '0', '004': '0', '005': null, '006': '3' });
    const absent = current.find((row: Json) => row.data.article === '002');
    assert.equal(absent.id, before.id);
    assert.equal(absent.part_id, part.id);
    assert.equal(absent.data.purchase_price, '20');
    assert.equal(absent.last_seen_at, before.last_seen_at);
    assert.deepEqual(absent.raw_fields, before.raw_fields);
    assert.equal(absent.stock, '0.000000');
    assert.equal((await rows(other)).rows[0].data.stock, '11');
    const detail = ok(await browser.request(`/api/supplier-imports/${next.id}`));
    assert.equal(detail.run.zeroed_stock_rows, 3);

    const returned = await upload(s, [line('002', '21', '5', brandName)]);
    assert.equal((await validate(returned.id)).updated_rows, 1);
    ok(await apply(returned.id, 1, false));
    const restored = (await rows(s)).rows.find((row: Json) => row.data.article === '002');
    assert.equal(restored.id, before.id);
    assert.equal(restored.part_id, part.id);
    assert.equal(restored.data.stock, '5');
  });

  it('records exact stock comparison only when apply succeeds, independently of missing-stock reset', async () => {
    const sourceId = await source(await supplier());
    const initial = [line('INC','1','0'),line('DEC','1','5'),line('SAME','1','2'),line('ZERO','1','0'),
      line('KNOWN','1',''),line('LOST','1','4'),line('UNKNOWN','1',''),line('MISSING','1','9'),line('REJECTED','1','6')];
    await imported(sourceId, initial);
    const before = (await rows(sourceId)).rows;
    assert.ok(before.every((row: Json) => row.import_change === 'new' && row.previous_stock === null));
    const rejected = line('REJECTED','1','99'); rejected[2] = '';
    const candidate = await upload(sourceId, [line('INC','1','1'),line('DEC','1','3'),line('SAME','1','2'),line('ZERO','1','0'),
      line('KNOWN','1','4'),line('LOST','1',''),line('UNKNOWN','1',''),rejected,line('NEW','1','0')]);
    assert.equal((await validate(candidate.id)).status, 'ready');
    denied(await apply(candidate.id, 99));
    assert.deepEqual((await rows(sourceId)).rows, before);
    ok(await apply(candidate.id, 9, false));
    const compared = Object.fromEntries((await rows(sourceId)).rows.map((row: Json) => [row.data.article,row]));
    const expected: Record<string,[string,number|null,number|null]> = {
      INC:['increased',0,1], DEC:['decreased',5,3], SAME:['unchanged',2,2], ZERO:['unchanged',0,0],
      KNOWN:['unknown',null,4], LOST:['unknown',4,null], UNKNOWN:['unknown',null,null],
      MISSING:['missing',9,9], REJECTED:['rejected',6,6], NEW:['new',null,0],
    };
    for (const [article,[change,previous,stock]] of Object.entries(expected)) {
      const row = compared[article];
      assert.equal(row.import_change,change,article);
      assert.equal(row.previous_stock === null ? null : Number(row.previous_stock),previous,article);
      assert.equal(row.stock === null ? null : Number(row.stock),stock,article);
    }
    const next = await upload(sourceId,[line('INC','1','0')]); await validate(next.id); ok(await apply(next.id,1));
    let current = Object.fromEntries((await rows(sourceId)).rows.map((row: Json) => [row.data.article,row]));
    assert.equal(current.INC.import_change,'decreased');
    assert.equal(Number(current.INC.previous_stock),1);
    assert.equal(current.MISSING.import_change,'missing');
    assert.equal(Number(current.MISSING.previous_stock),9);
    assert.equal(Number(current.MISSING.stock),0);
    const again = await upload(sourceId,[line('INC','1','0')]); await validate(again.id); ok(await apply(again.id,1));
    current = Object.fromEntries((await rows(sourceId)).rows.map((row: Json) => [row.data.article,row]));
    assert.equal(current.INC.import_change,'unchanged');
    assert.equal(Number(current.INC.previous_stock),0);
    assert.equal(current.MISSING.import_change,'missing');
    assert.equal(Number(current.MISSING.previous_stock),0);
    const broken = await upload(sourceId,[line('INC','-1','9')]); assert.equal((await validate(broken.id)).status,'invalid');
    denied(await apply(broken.id,1));
    assert.deepEqual((await rows(sourceId)).rows,Object.values(current).sort((a: any,b: any)=>a.id.localeCompare(b.id)));
  });

  it('backfills stock comparison from complete import history and leaves incomplete history untracked', async () => {
    const supplierId = await supplier();
    const tracked = await source(supplierId), single = await source(supplierId), incomplete = await source(supplierId);
    const legacyRun = await imported(tracked,[line('A','1','7'),line('B','1','8'),line('C','1','9'),line('D','1','')]);
    await db.query('UPDATE supply.imports SET reset_missing_stock=NULL WHERE id=$1',[legacyRun]);
    await imported(tracked,[line('A','1','5')]); // B,C,D reset to zero after their last observation.
    const bad = line('C','1','99'); bad[2]='';
    const candidate = await upload(tracked,[line('A','1','6'),line('B','1','3'),bad,line('D','1',''),line('NEW','1','0')]);
    await validate(candidate.id); ok(await apply(candidate.id,5,false));
    await imported(single,[line('ONLY','1','0')]);
    const incompleteRun = await imported(incomplete,[line('UNCERTAIN','1','2')]);
    await db.query('UPDATE supply.imports SET total_rows=total_rows+1 WHERE id=$1',[incompleteRun]);
    // Re-run only this new migration in a rolled-back isolated database transaction.
    await db.query('BEGIN');
    try {
      await db.query('ALTER TABLE supply.draft_rows DROP COLUMN import_change, DROP COLUMN previous_stock');
      await db.query('DROP INDEX supply.import_rows_comparison, supply.draft_purchase_price, supply.draft_stock');
      await db.query(await readFile(new URL('../migrations/0050_supplier_import_changes.sql',import.meta.url),'utf8'));
      const recovered = Object.fromEntries((await db.query('SELECT data,import_change,previous_stock FROM supply.draft_rows WHERE source_id=$1',[tracked])).rows.map(row=>[row.data.article,row]));
      for(const [article,change,stock] of [['A','increased',5],['B','increased',0],['C','rejected',0],['D','unknown',0],['NEW','new',null]] as const) {
        assert.equal(recovered[article].import_change,change,article);
        assert.equal(recovered[article].previous_stock===null?null:Number(recovered[article].previous_stock),stock,article);
      }
      assert.equal((await db.query('SELECT import_change FROM supply.draft_rows WHERE source_id=$1',[single])).rows[0].import_change,'new');
      const uncertain = (await db.query('SELECT import_change,previous_stock FROM supply.draft_rows WHERE source_id=$1',[incomplete])).rows[0];
      assert.deepEqual(uncertain,{import_change:'untracked',previous_stock:null});
    } finally { await db.query('ROLLBACK'); }
  });

  it('does not mix competing publications or allow publishing an outdated validation', async () => {
    const s = await source(await supplier());
    const first = await upload(s, [line('001', '1')]);
    const second = await upload(s, [line('001', '2')]);
    await validate(first.id);
    await validate(second.id);
    const outcomes = await Promise.all([apply(first.id, 1), apply(second.id, 1)]);
    const published = outcomes.map(r => r.status === 200 && (r.data.run ?? r.data).status === 'published');
    assert.equal(published.filter(Boolean).length, 1, JSON.stringify(outcomes));
    outcomes.forEach((r, i) => {
      if (!published[i]) {
        if (r.status === 200) assert.equal((r.data.run ?? r.data).status, 'superseded');
        else denied(r);
      }
    });
    const current = await rows(s);
    assert.equal(current.total, 1);
    assert.equal(Number(current.rows[0].data.purchase_price), published[0] ? 1 : 2);
  });

  it('retains file failures and disabled supplier history without changing current drafts', async () => {
    const supplierId = await supplier();
    const s = await source(supplierId);
    await imported(s, [line()]);
    const invalid = await browser.upload(s, Buffer.from('not an xlsx'), 'broken.xlsx');
    if (invalid.status === 200) {
      const check = invalid.data.status === 'invalid' ? invalid.data : await validate(invalid.data.id);
      assert.equal(check.status, 'invalid');
    } else denied(invalid);
    denied(await browser.upload(s, Buffer.from('bad extension'), 'synthetic.exe'));
    denied(await browser.upload(s, Buffer.alloc(0), 'empty.csv'));
    assert.equal((await rows(s)).total, 1);
    ok(await browser.request(`/api/suppliers/${supplierId}`, 'PUT', { name: 'Disabled synthetic', status: 'disabled' }));
    assert.equal((await rows(s)).total, 1);
    denied(await browser.upload(s, encode([headers, line('99999')])));
  });

  it('preserves unknown logistics and accepts an explicit free same-day delivery', async () => {
    const supplierId = await supplier();
    const warehouse = ok(await browser.request(`/api/suppliers/${supplierId}/warehouses`, 'POST', { name: 'Unknown logistics' }));
    const detail = ok(await browser.request(`/api/suppliers/${supplierId}`));
    const unknown = detail.warehouses.find((w: Json) => w.id === warehouse.id);
    for (const key of ['delivery_days_min', 'delivery_days_max', 'delivery_cost', 'delivery_currency']) assert.equal(unknown[key], null, key);
    const free = { name: 'Free collection', external_code: 'UNKNOWN', status: 'active', location: 'Synthetic depot', delivery_days_min: 0, delivery_days_max: 0, delivery_cost: '0', delivery_currency: 'UAH', delivery_notes: 'Collection by agreement' };
    ok(await browser.request(`/api/suppliers/${supplierId}/warehouses/${warehouse.id}`, 'PUT', free));
    const saved = ok(await browser.request(`/api/suppliers/${supplierId}`)).warehouses.find((w: Json) => w.id === warehouse.id);
    assert.equal(saved.delivery_days_min, 0);
    assert.equal(saved.delivery_days_max, 0);
    assert.equal(Number(saved.delivery_cost), 0);
    assert.equal(saved.delivery_currency, 'UAH');
    denied(await browser.request(`/api/suppliers/${supplierId}/warehouses/${warehouse.id}`, 'PUT', { ...free, delivery_days_min: 5, delivery_days_max: 1 }));
    const sourceId = await source(supplierId, { warehouse_id: warehouse.id, stock_semantics: 'upper_bound', stock_note: '20 means at most 20; actual availability may be lower' });
    await imported(sourceId, [line('00001', '1', '20')]);
    const sourceDetail = ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source;
    assert.equal(sourceDetail.stock_semantics, 'upper_bound');
    assert.match(sourceDetail.stock_note, /at most 20/);
    assert.equal((await rows(sourceId)).rows[0].data.stock, '20');
    ok(await browser.request(`/api/supplier-sources/${sourceId}`, 'PUT', { name: 'Edited source', status: 'active', warehouse_id: warehouse.id, stock_semantics: 'upper_bound', stock_note: sourceDetail.stock_note }));
    assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source.name, 'Edited source');
    assert.equal((await rows(sourceId)).total, 1);
  });

  it('uses the explicitly chosen legacy CSV encoding and delimiter during preview and validation', async () => {
    const sourceId = await source(await supplier());
    const original = Buffer.concat([
      Buffer.from('Brand;Article;Name;Purchase;Stock;Currency;Category;RRP\r\nACME;00001;'),
      Buffer.from([0xc0, 0xe1]), // CP1251: Аб
      Buffer.from(';12,34;0;USD;;15,45'),
    ]);
    const path = `/api/supplier-sources/${sourceId}/imports/upload?filename=legacy.csv&encoding=windows-1251&delimiter=%3B`;
    const uploaded = ok(await browser.request(path, 'POST', original, { binary: true }));
    assert.equal(uploaded.status, 'uploaded');
    assert.equal(uploaded.sheets[0].sample[1][2], 'Аб');
    assert.equal(uploaded.sheets[0].columns, 8);
    const checked = await validate(uploaded.id, { encoding: 'windows-1251', delimiter: ';', decimal_separator: ',' });
    assert.equal(checked.status, 'ready');
    ok(await apply(uploaded.id, 1));
    const current = (await rows(sourceId)).rows[0];
    assert.equal(current.data.name, 'Аб');
    assert.equal(current.data.article, '00001');
    assert.equal(current.data.purchase_price, '12.34');
    assert.equal(current.data.rrp, '15.45');
    assert.equal(current.data.stock, '0');
  });

  it('hard-deletes only the chosen source and all its drafts, runs, profiles and orphan files', async () => {
    const supplierId = await supplier();
    const deletedSource = await source(supplierId), keptSource = await source(supplierId);
    const removedRun = await imported(deletedSource, [line('00001')]);
    const keptRun = await imported(keptSource, [line('00002')]);
    const failed = ok(await browser.upload(deletedSource, Buffer.from('synthetic damaged XLSX'), 'broken.xlsx'));
    assert.equal(failed.status, 'invalid');
    const deletedFiles = (await db.query('SELECT file_id FROM supply.imports WHERE source_id=$1', [deletedSource])).rows.map(r => r.file_id);
    assert.equal(deletedFiles.length, 2);
    const keptFile = (await db.query('SELECT file_id FROM supply.imports WHERE id=$1', [keptRun])).rows[0].file_id;
    const importer = await employee(['admin.access', 'suppliers.read', 'suppliers.import']);
    assert.equal((await importer.request(`/api/supplier-sources/${deletedSource}`, 'DELETE', {})).status, 403);
    ok(await browser.request(`/api/supplier-sources/${deletedSource}`, 'DELETE', {}));
    assert.equal((await browser.request(`/api/supplier-sources/${deletedSource}`)).status, 404);
    assert.equal((await browser.request(`/api/supplier-imports/${removedRun}`)).status, 404);
    assert.equal((await browser.request(`/api/supplier-imports/${failed.id}/file`)).status, 404);
    for (const table of ['sources', 'profiles', 'imports', 'draft_rows']) {
      const key = table === 'sources' ? 'id' : 'source_id';
      assert.equal((await db.query(`SELECT count(*) FROM supply.${table} WHERE ${key}=$1`, [deletedSource])).rows[0].count, '0', table);
    }
    assert.equal((await db.query('SELECT count(*) FROM supply.import_rows WHERE run_id=ANY($1::uuid[])', [[removedRun, failed.id]])).rows[0].count, '0');
    assert.equal((await db.query('SELECT count(*) FROM supply.files WHERE id=ANY($1::uuid[])', [deletedFiles])).rows[0].count, '0');
    assert.equal((await rows(keptSource)).total, 1);
    assert.equal((await db.query('SELECT count(*) FROM supply.files WHERE id=$1', [keptFile])).rows[0].count, '1');
    assert.equal(ok(await browser.request(`/api/supplier-sources/${keptSource}/imports`)).total, 1);
    assert.equal(ok(await browser.request(`/api/suppliers/${supplierId}`)).sources.length, 1);
  });

  it('invalidates an already checked candidate after source settings change', async () => {
    const supplierId = await supplier();
    const sourceId = await source(supplierId);
    const previous = await imported(sourceId, [line('00001', '1')]);
    const candidate = await upload(sourceId, [line('00001', '9')]);
    assert.equal((await validate(candidate.id)).status, 'ready');
    const sourceDetail = ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source;
    ok(await browser.request(`/api/supplier-sources/${sourceId}`, 'PUT', { name: `${sourceDetail.name} edited`, status: 'active', warehouse_id: null, stock_semantics: 'upper_bound', stock_note: 'Changed interpretation' }));
    const outcome = await apply(candidate.id, 1);
    if (outcome.status === 200) assert.equal((outcome.data.run ?? outcome.data).status, 'superseded');
    else denied(outcome);
    const current = await rows(sourceId);
    assert.equal(current.total, 1);
    assert.equal(current.rows[0].data.purchase_price, '1');
    assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source.last_import_id, previous);
  });

  it('rereads a run after its source lock so delayed validation cannot overwrite publication', async () => {
    const sourceId = await source(await supplier());
    const candidate = await upload(sourceId, [line('00001', '7')]);
    await validate(candidate.id);
    const validator = new Browser();
    await validator.login('import_owner');
    const waitForSourceWaiters = async (expected: number) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        await db.query('SELECT pg_stat_clear_snapshot()');
        const blocked = Number((await db.query("SELECT count(*) FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE 'SELECT * FROM supply.sources%'", [database])).rows[0].count);
        if (blocked >= expected) return;
        await delay(10);
      }
      assert.fail(`Expected ${expected} operations waiting for the source lock`);
    };
    let publishing: Promise<Result> | undefined;
    let validating: Promise<Result> | undefined;
    await db.query('BEGIN');
    try {
      await db.query('SELECT id FROM supply.sources WHERE id=$1 FOR UPDATE', [sourceId]);
      publishing = apply(candidate.id, 1);
      await waitForSourceWaiters(1);
      validating = validator.request(`/api/supplier-imports/${candidate.id}/validate`, 'POST', {
        profile_name: 'Stale validation', sheet: 'Sheet1', header_row: 1, mapping: defaultMapping,
        default_currency: '', decimal_separator: '.', encoding: 'utf8', delimiter: ',', supplier_data_at: null,
      });
      await waitForSourceWaiters(2);
    } finally { await db.query('COMMIT'); }
    assert.equal(summary(await publishing).status, 'published');
    denied(await validating);
    const final = ok(await browser.request(`/api/supplier-imports/${candidate.id}`)).run;
    assert.equal(final.status, 'published');
    assert.equal(final.config.profile_name, 'Synthetic format');
    assert.equal((await rows(sourceId)).rows[0].data.purchase_price, '7');
  });

  it('uses identical Unicode normalization when storing and filtering articles', async () => {
    const s = await source(await supplier());
    await imported(s, [line('ße\u0301-001')]);
    const result = ok(await browser.request(`/api/supplier-sources/${s}/rows?article=${encodeURIComponent('SSÉ-')}`));
    assert.equal(result.total, 1);
    assert.equal(result.rows[0].data.article, 'ße\u0301-001');
  });

  it('keeps API integration separate from the supplier card and requires its main URL', async () => {
    const supplierId = await supplier();
    assert.equal(ok(await browser.request(`/api/suppliers/${supplierId}/integration`)).integration, null);
    assert.equal(Object.hasOwn(ok(await browser.request(`/api/suppliers/${supplierId}`)).supplier, 'integration'), false);
    denied(await browser.request(`/api/suppliers/${supplierId}/integration`, 'PUT', { documentation_url: 'https://supplier.invalid/docs' }));
    const saved = ok(await browser.request(`/api/suppliers/${supplierId}/integration`, 'PUT', {
      api_url: 'https://supplier.invalid/api', documentation_url: 'https://supplier.invalid/docs',
      auth_method: 'api_key', capabilities: { price_download: 'supported', stock_check: 'unsupported' }, notes: 'Metadata only',
    })).integration;
    assert.equal(saved.api_url, 'https://supplier.invalid/api');
    assert.equal(saved.capabilities.price_download, 'supported');
    assert.equal(saved.capabilities.stock_check, 'unsupported');
    assert.equal(saved.capabilities.price_check, 'unknown');
    ok(await browser.request(`/api/suppliers/${supplierId}`, 'PUT', { name: 'Edited card', notes: 'Ordinary notes' }));
    assert.deepEqual(ok(await browser.request(`/api/suppliers/${supplierId}/integration`)).integration, saved);
    const reader = await employee(['admin.access', 'suppliers.read']);
    assert.equal((await reader.request(`/api/suppliers/${supplierId}/integration`, 'DELETE', {})).status, 403);
    ok(await browser.request(`/api/suppliers/${supplierId}/integration`, 'DELETE', {}));
    assert.equal(ok(await browser.request(`/api/suppliers/${supplierId}/integration`)).integration, null);
    assert.equal(ok(await browser.request(`/api/suppliers/${supplierId}`)).supplier.name, 'Edited card');
  });

  it('assigns stable internal warehouse codes independently of optional supplier codes', async () => {
    const supplierId = await supplier();
    const first = ok(await browser.request(`/api/suppliers/${supplierId}/warehouses`, 'POST', { name: 'First' }));
    const second = ok(await browser.request(`/api/suppliers/${supplierId}/warehouses`, 'POST', { name: 'Second', external_code: 'SUPPLIER-1' }));
    assert.match(first.code, /^W[1-9][0-9]*$/);
    assert.match(second.code, /^W[1-9][0-9]*$/);
    assert.notEqual(first.code, second.code);
    const edited = ok(await browser.request(`/api/suppliers/${supplierId}/warehouses/${first.id}`, 'PUT', { name: 'Renamed', external_code: 'SUPPLIER-2' }));
    assert.equal(edited.code, first.code);
    const warehouses = ok(await browser.request(`/api/suppliers/${supplierId}`)).warehouses;
    assert.equal(warehouses.find((w: Json) => w.id === first.id).external_code, 'SUPPLIER-2');
    denied(await browser.request(`/api/suppliers/${supplierId}/warehouses`, 'POST', { name: 'Caller-assigned internal code', code: 'W999' }));
  });

  it('propagates disabled supplier, warehouse and source state while retaining operational history', async () => {
    const supplierId = await supplier();
    const warehouse = ok(await browser.request(`/api/suppliers/${supplierId}/warehouses`, 'POST', { name: 'Warehouse' }));
    const sourceId = await source(supplierId, { warehouse_id: warehouse.id });
    await imported(sourceId, [line('00001', '1')]);
    const ready = await upload(sourceId, [line('00001', '2')]);
    await validate(ready.id);
    const unvalidated = await upload(sourceId, [line('00001', '3')]);
    assert.equal((await rows(sourceId, 'eligible=true')).total, 1);
    ok(await browser.request(`/api/suppliers/${supplierId}/warehouses/${warehouse.id}`, 'PUT', { name: 'Warehouse', status: 'disabled' }));
    const warehouseBlocked = ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source;
    assert.equal(warehouseBlocked.status, 'active');
    assert.equal(warehouseBlocked.effective_status, 'disabled');
    assert.equal(warehouseBlocked.blocked_by, 'warehouse');
    assert.equal((await rows(sourceId, 'eligible=true')).total, 0);
    assert.equal((await rows(sourceId)).total, 1);
    denied(await browser.upload(sourceId, encode([headers, line('00002')])));
    denied(await browser.request(`/api/supplier-imports/${unvalidated.id}/validate`, 'POST', {
      profile_name: 'Blocked', sheet: 'Sheet1', header_row: 1, mapping: defaultMapping, delimiter: ',',
    }));
    denied(await apply(ready.id, 1));
    ok(await browser.request(`/api/suppliers/${supplierId}/warehouses/${warehouse.id}`, 'PUT', { name: 'Warehouse', status: 'active' }));
    assert.equal((await rows(sourceId, 'eligible=true')).total, 1);
    ok(await browser.request(`/api/suppliers/${supplierId}`, 'PUT', { name: 'Supplier', status: 'disabled' }));
    assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source.blocked_by, 'supplier');
    assert.equal((await rows(sourceId, 'eligible=true')).total, 0);
    ok(await browser.request(`/api/suppliers/${supplierId}`, 'PUT', { name: 'Supplier', status: 'active' }));
    ok(await browser.request(`/api/supplier-sources/${sourceId}`, 'PUT', { name: 'Source', warehouse_id: warehouse.id, status: 'disabled' }));
    assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).source.blocked_by, 'source');
    assert.equal((await rows(sourceId)).total, 1);
    assert.equal((await rows(sourceId, 'eligible=true')).total, 0);
  });

  it('rechecks the same original into a new run without duplicating source or file and rejects stale original data', async () => {
    const supplierId = await supplier();
    const sourceId = await source(supplierId);
    const original = await imported(sourceId, [line('00001', '1')]);
    const fileId = (await db.query('SELECT file_id FROM supply.imports WHERE id=$1', [original])).rows[0].file_id;
    const repeated = summary(await browser.request(`/api/supplier-imports/${original}/recheck`, 'POST', {}));
    assert.notEqual(repeated.id, original);
    assert.equal(repeated.status, 'uploaded');
    assert.equal(repeated.config.profile_name, 'Synthetic format');
    assert.equal((await db.query('SELECT file_id FROM supply.imports WHERE id=$1', [repeated.id])).rows[0].file_id, fileId);
    const rechecked = await validate(repeated.id);
    assert.equal(rechecked.status, 'ready');
    assert.equal(rechecked.new_rows, 0);
    assert.equal(rechecked.updated_rows, 1);
    ok(await apply(repeated.id, 1));
    assert.equal((await rows(sourceId)).total, 1);
    assert.equal(ok(await browser.request(`/api/suppliers/${supplierId}`)).sources.length, 1);
    assert.equal((await db.query('SELECT count(DISTINCT file_id) FROM supply.imports WHERE source_id=$1', [sourceId])).rows[0].count, '1');
    await imported(sourceId, [line('00001', '9')]);
    const stale = summary(await browser.request(`/api/supplier-imports/${original}/recheck`, 'POST', {}));
    assert.equal((await validate(stale.id)).status, 'ready');
    denied(await apply(stale.id, 1));
    assert.equal((await rows(sourceId)).rows[0].data.purchase_price, '9');
    ok(await browser.request(`/api/supplier-sources/${sourceId}`, 'PUT', { name: 'Disabled', status: 'disabled' }));
    denied(await browser.request(`/api/supplier-imports/${original}/recheck`, 'POST', {}));
  });

  it('requires brand, article, name and purchase price mapping and nonempty row values', async () => {
    for (const field of ['brand', 'article', 'name', 'purchase_price'] as const) {
      const sourceId = await source(await supplier());
      const uploaded = await upload(sourceId, [line()]);
      const mapping: Json = { ...defaultMapping };
      delete mapping[field];
      denied(await browser.request(`/api/supplier-imports/${uploaded.id}/validate`, 'POST', {
        profile_name: 'Missing mapping', sheet: 'Sheet1', header_row: 1, mapping, delimiter: ',',
      }));
      assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).profiles.length, 0);
      const empty = line();
      empty[defaultMapping[field]] = '';
      const blankRun = await upload(sourceId, [empty]);
      const checked = await validate(blankRun.id);
      assert.equal(checked.status, 'invalid', field);
      assert.equal(checked.rejected_rows, 1, field);
      assert.equal(ok(await browser.request(`/api/supplier-sources/${sourceId}`)).profiles.length, 0);
      assert.equal((await rows(sourceId)).total, 0);
    }
  });

  it('uses only supported explicit currencies from a column or a shared default', async () => {
    const mapping: Json = { ...defaultMapping };
    delete mapping.currency;
    for (const currency of ['USD', 'EUR', 'UAH']) {
      const sourceId = await source(await supplier());
      const uploaded = await upload(sourceId, [line()]);
      const checked = await validate(uploaded.id, { mapping, default_currency: currency });
      assert.equal(checked.status, 'ready');
      ok(await apply(uploaded.id, 1));
      assert.equal((await rows(sourceId)).rows[0].data.currency, currency);
    }
    const sourceId = await source(await supplier());
    const uploaded = await upload(sourceId, [line()]);
    for (const default_currency of ['', 'GBP']) {
      denied(await browser.request(`/api/supplier-imports/${uploaded.id}/validate`, 'POST', {
        profile_name: 'Unsupported default', sheet: 'Sheet1', header_row: 1, mapping, default_currency, delimiter: ',',
      }));
    }
    const unsupported = line();
    unsupported[5] = 'GBP';
    const invalid = await upload(sourceId, [unsupported]);
    assert.equal((await validate(invalid.id)).status, 'invalid');
    assert.equal((await rows(sourceId)).total, 0);
  });

  it('filters names by every literal fragment regardless of order or case', async () => {
    const s = await source(await supplier());
    const parts = [
      ['001', 'ПЕРЕДНИЙ Бампер 100%', 'ACME'],
      ['002', 'БАМПЕР задний', 'ACME'],
      ['003', 'Передний кронштейн', 'ACME'],
      ['004', 'Бампер передній', 'OTHER'],
    ];
    await imported(s, parts.map(([article, name, brand]) => {
      const row = line(article, '1', '0', brand);
      row[2] = name!;
      return row;
    }));

    const search = (name: string, brand = '') => rows(s, new URLSearchParams({ name, brand }).toString());
    assert.equal((await search('бампе')).total, 3);
    assert.equal((await search('  БамПе   перед ')).total, 2);
    const filtered = await search('бампе перед', 'ACME');
    assert.equal(filtered.total, 1);
    assert.equal(filtered.rows[0].data.article, '001');
    assert.equal((await search('%')).total, 1);
    assert.equal((await search('бампе кронштейн')).total, 0);
  });

  it('paginates 50 003 rows on the server and filters raw supplier category and brand', async () => {
    const s = await source(await supplier());
    const data: string[][] = [];
    for (let i = 0; i < 50_003; i++) data.push(line(String(i).padStart(8, '0'), '1.000001', '1', i % 2 ? 'ACME' : 'OTHER', i % 3 ? 'Supplier category' : ''));
    const run = await upload(s, data);
    const checked = await validate(run.id);
    assert.equal(checked.status, 'ready', JSON.stringify(checked));
    assert.equal(checked.total_rows, 50_003);
    ok(await apply(run.id, 50_003));
    const pageOne = await rows(s, 'page=1');
    const pageTwo = await rows(s, 'page=2');
    assert.equal(pageOne.total, 50_003);
    assert.equal(pageOne.page_size, 50);
    assert.equal(pageOne.rows.length, 50);
    assert.equal(pageTwo.rows.length, 50);
    assert.equal(new Set([...pageOne.rows, ...pageTwo.rows].map((r: Json) => r.id)).size, 100);
    assert.equal((await rows(s, 'brand=ACME')).total, 25_001);
    assert.equal((await rows(s, 'category=Supplier%20category')).total, 33_335);
    assert.equal((await rows(s, 'article=0000000')).total, 10);
    const excluded = await rows(s, new URLSearchParams({ brand: 'ACME', stop_words: 'SYNTHETIC PART' }).toString());
    assert.equal(excluded.total, 0);
    assert.equal(excluded.stop_words_excluded, 25_001);
    assert.equal(excluded.rows.length, 0);
    const last = await rows(s, 'page=1001');
    assert.equal(last.rows.length, 3);
  });
});
