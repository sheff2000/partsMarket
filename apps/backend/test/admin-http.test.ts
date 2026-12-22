import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import argon2 from 'argon2';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { createClient, databaseConfig } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';

const testDatabase = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const password = randomBytes(24).toString('base64url');
let passwordHash: string;
let admin: pg.Client;
let db: pg.Client;
let pool: pg.Pool;
let server: Server;
let origin: string;
let databaseCreated = false;
let owner: { id: string; login: string };
let superGroup: string;
let adminGroup: string;
let ownerBrowser: Browser;

type Json = Record<string, any>;
class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  async request(path: string, method = 'GET', body?: Json, options: { csrf?: boolean; origin?: string } = {}) {
    const headers: Record<string, string> = { cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers.origin = options.origin ?? origin;
      if (options.csrf !== false) headers['x-csrf-token'] = this.csrf;
    }
    const response = await fetch(`${origin}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
    for (const value of response.headers.getSetCookie()) {
      const [pair] = value.split(';');
      const index = pair!.indexOf('=');
      this.cookies.set(pair!.slice(0, index), pair!.slice(index + 1));
    }
    const text = await response.text();
    let data: Json = {};
    try { data = JSON.parse(text); } catch { /* Static HTML is asserted as text. */ }
    return { status: response.status, data, text, headers: response.headers };
  }
  async prepare() {
    const response = await this.request('/api/auth/csrf');
    assert.equal(response.status, 200);
    this.csrf = response.data.csrfToken;
    assert.equal(typeof this.csrf, 'string');
  }
  async login(login: string) {
    await this.prepare();
    const result = await this.request('/api/auth/login', 'POST', { login, password });
    assert.equal(result.status, 200, result.text);
    if (result.data.csrfToken) this.csrf = result.data.csrfToken;
    const me = await this.request('/api/auth/me');
    assert.equal(me.status, 200, me.text);
    if (me.data.csrfToken) this.csrf = me.data.csrfToken;
    return result;
  }
}
async function user(groups: string[] = [adminGroup]) {
  const login = `http_${randomUUID().replaceAll('-', '')}`;
  const result = await db.query<{ id: string }>(
    'INSERT INTO staff.users(login, display_name, password_hash) VALUES ($1, $2, $3) RETURNING id',
    [login, 'HTTP test employee', passwordHash],
  );
  const id = result.rows[0]!.id;
  for (const group of groups) await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES ($1,$2)', [id, group]);
  return { id, login };
}
async function group(permissions: string[]) {
  const result = await db.query<{ id: string }>('INSERT INTO staff.groups(code,name) VALUES ($1,$2) RETURNING id',
    [`test_${randomUUID().replaceAll('-', '')}`, 'HTTP test group']);
  const id = result.rows[0]!.id;
  for (const permission of permissions) await db.query('INSERT INTO staff.group_permissions(group_id,permission_code) VALUES ($1,$2)', [id, permission]);
  return id;
}
function denied(status: number) { assert.ok(status >= 400 && status < 500, `Expected denial, got ${status}`); }

// Each run creates and drops only a generated temporary database, never the local application database.
describe('staff HTTP authorization on isolated PostgreSQL', { concurrency: false }, () => {
  before(async () => {
    assert.match(testDatabase, /^partsmarket_test_[0-9a-f]{32}$/);
    assert.notEqual(testDatabase, process.env.POSTGRES_DB);
    admin = createClient('postgres');
    await admin.connect();
    await admin.query(`CREATE DATABASE "${testDatabase}"`);
    databaseCreated = true;
    db = createClient(testDatabase);
    await db.connect();
    await applyMigrations(db);
    pool = new pg.Pool({ ...databaseConfig(testDatabase), max: 8 });
    passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
    const groups = await db.query('SELECT id,code FROM staff.groups');
    superGroup = groups.rows.find((row) => row.code === 'super_admin').id;
    adminGroup = groups.rows.find((row) => row.code === 'administrators').id;
    owner = await user([superGroup]);
    const app = await createApp(pool);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    origin = `http://127.0.0.1:${address.port}`;
    ownerBrowser = new Browser();
    await ownerBrowser.login(owner.login);
  });
  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (pool) await pool.end();
    if (db) await db.end();
    if (databaseCreated) await admin.query(`DROP DATABASE "${testDatabase}" WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('serves the admin entry and requires a real session for every protected API', async () => {
    const browser = new Browser();
    const page = await browser.request('/admin/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    for (const path of ['/api/auth/me', '/api/users', '/api/groups', '/api/sessions', '/api/audit']) {
      assert.equal((await browser.request(path)).status, 401, path);
    }
  });

  it('checks CSRF and origin before login and administrative mutations', async () => {
    const browser = new Browser();
    await browser.prepare();
    denied((await browser.request('/api/auth/login', 'POST', { login: owner.login, password }, { csrf: false })).status);
    denied((await browser.request('/api/auth/login', 'POST', { login: owner.login, password }, { origin: 'https://untrusted.invalid' })).status);
    denied((await ownerBrowser.request('/api/users', 'POST', { login: 'csrf_victim', display_name: 'CSRF victim', password }, { csrf: false })).status);
    assert.equal((await db.query("SELECT id FROM staff.users WHERE login='csrf_victim'")).rowCount, 0);
  });

  it('uses generic login failures and an HttpOnly opaque cookie whose database value is hashed', async () => {
    const browser = new Browser();
    await browser.prepare();
    const unknown = await browser.request('/api/auth/login', 'POST', { login: `missing_${randomUUID()}`, password });
    const wrong = await browser.request('/api/auth/login', 'POST', { login: owner.login, password: randomBytes(24).toString('hex') });
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.deepEqual(unknown.data, wrong.data);
    const login = await browser.login(owner.login);
    assert.match(login.headers.get('set-cookie') ?? '', /HttpOnly/i);
    assert.match(login.headers.get('set-cookie') ?? '', /SameSite=(Strict|Lax)/i);
    const token = browser.cookies.get('pm_session');
    assert.ok(token && token.length >= 40);
    const result = await db.query('SELECT token_hash FROM staff.sessions WHERE token_hash=$1', [createHash('sha256').update(token).digest()]);
    assert.equal(result.rowCount, 1);
    assert.equal(Buffer.isBuffer(result.rows[0].token_hash), true);
    assert.ok(!login.text.includes(token));
    assert.ok(!login.text.includes(passwordHash));
    assert.equal((await browser.request('/api/auth/logout', 'POST')).status, 200);
    assert.equal((await browser.request('/api/auth/me')).status, 401);
  });

  it('resolves current grants on every request and keeps administrators limited by default', async () => {
    const employee = await user();
    const browser = new Browser();
    await browser.login(employee.login);
    for (const path of ['/api/users', '/api/groups', '/api/sessions', '/api/audit']) assert.equal((await browser.request(path)).status, 403, path);
    const extra = await group(['staff.audit.read']);
    await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES ($1,$2)', [employee.id, extra]);
    assert.equal((await browser.request('/api/audit')).status, 200);
    await db.query('DELETE FROM staff.group_permissions WHERE group_id=$1', [extra]);
    assert.equal((await browser.request('/api/audit')).status, 403);
    await db.query('DELETE FROM staff.user_groups WHERE user_id=$1', [employee.id]);
    denied((await browser.request('/api/auth/me')).status);
  });

  it('allows profile administration but prevents users.manage from assigning groups or resetting an owner password', async () => {
    const usersGroup = await group(['admin.access', 'staff.users.manage']);
    const manager = await user([usersGroup]);
    const browser = new Browser();
    await browser.login(manager.login);
    const login = `created_${randomUUID().replaceAll('-', '')}`;
    const initialPassword = randomBytes(4).toString('hex');
    const invalid = await browser.request('/api/users', 'POST', { login, display_name: 'Too short', password: initialPassword.slice(0, 7) });
    assert.equal(invalid.status, 400);
    const created = await browser.request('/api/users', 'POST', { login, display_name: 'Created via HTTP', password: initialPassword });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const employee = (await db.query('SELECT id,password_hash FROM staff.users WHERE login=$1', [login])).rows[0];
    assert.ok(employee);
    assert.equal(await argon2.verify(employee.password_hash, initialPassword), true);
    const rejectedReset = await browser.request(`/api/users/${employee.id}`, 'PATCH', { password: initialPassword.slice(0, 7) });
    assert.equal(rejectedReset.status, 400);
    const resetPassword = randomBytes(4).toString('hex');
    assert.equal((await browser.request(`/api/users/${employee.id}`, 'PATCH', { password: resetPassword })).status, 200);
    const updatedHash = (await db.query('SELECT password_hash FROM staff.users WHERE id=$1', [employee.id])).rows[0].password_hash;
    assert.equal(await argon2.verify(updatedHash, resetPassword), true);
    assert.equal((await ownerBrowser.request(`/api/users/${employee.id}/groups`, 'PUT', { groupIds: [adminGroup] })).status, 200);
    const employeeBrowser = new Browser();
    await employeeBrowser.prepare();
    assert.equal((await employeeBrowser.request('/api/auth/login', 'POST', { login, password: resetPassword })).status, 200);
    assert.equal((await employeeBrowser.request('/api/auth/me')).status, 200);
    const update = await browser.request(`/api/users/${employee.id}`, 'PATCH', { display_name: 'Updated via HTTP', email: 'synthetic@example.invalid' });
    assert.equal(update.status, 200, update.text);
    assert.equal((await browser.request(`/api/users/${employee.id}/groups`, 'PUT', { groupIds: [superGroup] })).status, 403);
    assert.equal((await browser.request(`/api/users/${owner.id}`, 'PATCH', { password: randomBytes(24).toString('hex') })).status, 403);
    const listing = await browser.request('/api/users');
    assert.ok(!listing.text.includes(passwordHash));
    assert.ok(!listing.text.includes('password_hash'));
    const deactivated = await browser.request(`/api/users/${employee.id}`, 'PATCH', { status: 'disabled', deleted: true });
    assert.equal(deactivated.status, 200, deactivated.text);
    assert.ok((await db.query('SELECT deleted_at FROM staff.users WHERE id=$1', [employee.id])).rows[0].deleted_at);
  });

  it('creates and edits ordinary groups with immediately effective membership and permission changes', async () => {
    const employee = await user([]);
    const created = await ownerBrowser.request('/api/groups', 'POST', {
      code: `working_${randomUUID().replaceAll('-', '')}`, name: 'Working group', description: 'Synthetic HTTP fixture',
      permissions: ['admin.access', 'staff.audit.read'], memberIds: [employee.id],
    });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const id = created.data.id;
    assert.equal(typeof id, 'string');
    const browser = new Browser();
    await browser.login(employee.login);
    assert.equal((await browser.request('/api/audit')).status, 200);
    const edit = await ownerBrowser.request(`/api/groups/${id}`, 'PATCH', { name: 'Renamed group', permissions: ['admin.access'], memberIds: [employee.id] });
    assert.equal(edit.status, 200, edit.text);
    assert.equal((await browser.request('/api/audit')).status, 403);
    assert.equal((await browser.request('/api/auth/me')).status, 200);
    assert.equal((await ownerBrowser.request(`/api/groups/${id}`, 'PATCH', { memberIds: [] })).status, 200);
    assert.equal((await browser.request('/api/auth/me')).status, 403);
    const listed = await ownerBrowser.request('/api/groups');
    assert.equal(listed.status, 200);
    assert.equal(listed.data.permissions.length, 13);
    assert.ok(listed.data.groups.some((row: Json) => row.id === id && row.name === 'Renamed group'));
  });

  it('prevents self privilege escalation through group permissions and memberships', async () => {
    const managedGroup = await group(['admin.access', 'staff.groups.manage']);
    const manager = await user([managedGroup]);
    const browser = new Browser();
    await browser.login(manager.login);
    denied((await browser.request(`/api/groups/${managedGroup}`, 'PATCH', {
      name: 'Escalated own group', permissions: ['admin.access', 'staff.groups.manage', 'staff.audit.read'], memberIds: [manager.id],
    })).status);
    denied((await browser.request(`/api/users/${manager.id}/groups`, 'PUT', { groupIds: [managedGroup, superGroup] })).status);
    denied((await browser.request('/api/groups', 'POST', {
      code: `escalate_${randomUUID().replaceAll('-', '')}`, name: 'Escalation', permissions: ['admin.access', 'staff.audit.read'], memberIds: [manager.id],
    })).status);
    assert.equal((await browser.request('/api/audit')).status, 403);
    denied((await browser.request(`/api/groups/${superGroup}`, 'PATCH', { name: 'Replaced', permissions: [], memberIds: [] })).status);
    assert.equal((await db.query('SELECT count(*) FROM staff.group_permissions WHERE group_id=$1', [superGroup])).rows[0].count, '13');
  });

  it('prevents indirect escalation through another account or its password', async () => {
    const managedGroup = await group(['admin.access', 'staff.groups.manage', 'staff.users.manage']);
    const manager = await user([managedGroup]);
    const browser = new Browser();
    await browser.login(manager.login);
    const powerfulGroup = await group(['admin.access', 'staff.audit.read']);
    const target = await user([powerfulGroup]);
    denied((await browser.request(`/api/users/${target.id}`, 'PATCH', { password: randomBytes(24).toString('base64url') })).status);
    const regular = await user();
    denied((await browser.request(`/api/users/${regular.id}/groups`, 'PUT', { groupIds: [powerfulGroup] })).status);
    const ordinaryGroup = await group(['admin.access']);
    denied((await browser.request(`/api/groups/${ordinaryGroup}`, 'PATCH', { permissions: ['admin.access', 'staff.audit.read'], memberIds: [regular.id] })).status);
    denied((await browser.request('/api/groups', 'POST', { code: `indirect_${randomUUID().replaceAll('-', '')}`, name: 'Indirect escalation', permissions: ['admin.access', 'staff.audit.read'], memberIds: [regular.id] })).status);
    assert.equal((await browser.request('/api/audit')).status, 403);
  });

  it('revokes selected sessions immediately and expires idle, absolute and invalid-version credentials', async () => {
    const employee = await user();
    for (const change of ['revocation', 'idle', 'absolute', 'password', 'disabled']) {
      await db.query("UPDATE staff.users SET status='active' WHERE id=$1", [employee.id]);
      const browser = new Browser();
      await browser.login(employee.login);
      const hash = createHash('sha256').update(browser.cookies.get('pm_session')!).digest();
      const session = (await db.query('SELECT id FROM staff.sessions WHERE token_hash=$1', [hash])).rows[0].id;
      if (change === 'revocation') assert.equal((await ownerBrowser.request(`/api/sessions/${session}/revoke`, 'POST')).status, 200);
      if (change === 'idle') await db.query("UPDATE staff.sessions SET created_at=now()-interval '2 hours',last_seen_at=now()-interval '1 hour',expires_at=now()-interval '1 minute' WHERE id=$1", [session]);
      if (change === 'absolute') await db.query("UPDATE staff.sessions SET created_at=now()-interval '13 hours',last_seen_at=now()-interval '2 hours',expires_at=now()-interval '1 hour',absolute_expires_at=now()-interval '1 hour' WHERE id=$1", [session]);
      if (change === 'password') await db.query('UPDATE staff.users SET password_hash=$2 WHERE id=$1', [employee.id, await argon2.hash(password, { type: argon2.argon2id })]);
      if (change === 'disabled') await db.query("UPDATE staff.users SET status='disabled' WHERE id=$1", [employee.id]);
      assert.equal((await browser.request('/api/auth/me')).status, 401, change);
    }
  });

  it('extends idle expiry at most to the absolute limit and records request activity', async () => {
    const employee = await user();
    const browser = new Browser();
    await browser.login(employee.login);
    const hash = createHash('sha256').update(browser.cookies.get('pm_session')!).digest();
    await db.query("UPDATE staff.sessions SET expires_at=now()+interval '1 minute',absolute_expires_at=now()+interval '3 minutes' WHERE token_hash=$1", [hash]);
    assert.equal((await browser.request('/api/auth/me')).status, 200);
    const session = (await db.query('SELECT expires_at,absolute_expires_at,last_seen_at FROM staff.sessions WHERE token_hash=$1', [hash])).rows[0];
    assert.equal(session.expires_at.getTime(), session.absolute_expires_at.getTime());
    assert.ok(Date.now() - session.last_seen_at.getTime() < 10000);
  });

  it('limits link issuance to superadmins, never consumes GET and atomically exchanges a link once', async () => {
    const sessionsGroup = await group(['admin.access', 'staff.sessions.manage']);
    const manager = await user([sessionsGroup]);
    const managerBrowser = new Browser();
    await managerBrowser.login(manager.login);
    assert.equal((await managerBrowser.request('/api/links', 'POST', { userId: owner.id })).status, 403);
    const employee = await user();
    const issued = await ownerBrowser.request('/api/links', 'POST', { userId: employee.id });
    assert.ok(issued.status === 200 || issued.status === 201, issued.text);
    const url = new URL(issued.data.url, origin);
    assert.equal(url.search, '');
    const token = new URLSearchParams(url.hash.slice(1)).get('token');
    assert.ok(token);
    const hash = createHash('sha256').update(token).digest();
    const stored = (await db.query('SELECT * FROM staff.login_links WHERE token_hash=$1', [hash])).rows[0];
    assert.ok(stored);
    assert.ok(stored.expires_at.getTime() - stored.created_at.getTime() <= 15 * 60 * 1000);
    const first = new Browser();
    const second = new Browser();
    assert.equal((await first.request(url.pathname)).status, 200);
    assert.equal((await db.query('SELECT consumed_at FROM staff.login_links WHERE id=$1', [stored.id])).rows[0].consumed_at, null);
    await Promise.all([first.prepare(), second.prepare()]);
    const attempts = await Promise.all([first.request('/api/auth/link', 'POST', { token }), second.request('/api/auth/link', 'POST', { token })]);
    assert.equal(attempts.filter((attempt) => attempt.status === 200).length, 1);
    denied(attempts.find((attempt) => attempt.status !== 200)!.status);
    assert.equal((await db.query('SELECT id FROM staff.sessions WHERE login_link_id=$1', [stored.id])).rowCount, 1);
    const listing = await ownerBrowser.request('/api/sessions');
    assert.ok(!listing.text.includes(token));
    assert.ok(!listing.text.includes('token_hash'));
    const replay = await first.request('/api/auth/link', 'POST', { token });
    denied(replay.status);
  });

  it('refuses revoked links and records administration without credentials in audit data', async () => {
    const employee = await user();
    const issued = await ownerBrowser.request('/api/links', 'POST', { userId: employee.id });
    const token = new URLSearchParams(new URL(issued.data.url, origin).hash.slice(1)).get('token')!;
    const hash = createHash('sha256').update(token).digest();
    const id = (await db.query('SELECT id FROM staff.login_links WHERE token_hash=$1', [hash])).rows[0].id;
    assert.equal((await ownerBrowser.request(`/api/links/${id}/revoke`, 'POST')).status, 200);
    const browser = new Browser();
    await browser.prepare();
    denied((await browser.request('/api/auth/link', 'POST', { token })).status);
    const audit = await ownerBrowser.request('/api/audit');
    assert.equal(audit.status, 200);
    assert.ok(audit.data.events.length > 0);
    const rows = (await db.query('SELECT * FROM staff.audit_events WHERE actor_user_id=$1', [owner.id])).rows;
    assert.ok(rows.length > 0);
    assert.ok(rows.some((row) => row.resource_id === id || row.resource_id === employee.id || JSON.stringify(row.details).includes(employee.id)));
    const serialized = JSON.stringify(rows);
    for (const secret of [token, password, passwordHash, ownerBrowser.cookies.get('pm_session')!]) assert.ok(!serialized.includes(secret));
  });

  it('rejects expired and stale-version login links without creating sessions', async () => {
    const employee = await user();
    for (const state of ['expired', 'version']) {
      const issued = await ownerBrowser.request('/api/links', 'POST', { userId: employee.id });
      const token = new URLSearchParams(new URL(issued.data.url, origin).hash.slice(1)).get('token')!;
      const hash = createHash('sha256').update(token).digest();
      const id = (await db.query('SELECT id FROM staff.login_links WHERE token_hash=$1', [hash])).rows[0].id;
      if (state === 'expired') await db.query("UPDATE staff.login_links SET created_at=now()-interval '20 minutes',expires_at=now()-interval '10 minutes' WHERE id=$1", [id]);
      else await db.query('UPDATE staff.users SET password_hash=$2 WHERE id=$1', [employee.id, await argon2.hash(password, { type: argon2.argon2id })]);
      const browser = new Browser();
      await browser.prepare();
      denied((await browser.request('/api/auth/link', 'POST', { token })).status);
      assert.equal((await db.query('SELECT id FROM staff.sessions WHERE login_link_id=$1', [id])).rowCount, 0);
    }
  });

  it('allows logout after access was removed and rejects malformed CSRF without a server error', async () => {
    const employee = await user();
    const browser = new Browser();
    await browser.login(employee.login);
    await db.query('DELETE FROM staff.user_groups WHERE user_id=$1', [employee.id]);
    assert.equal((await browser.request('/api/auth/me')).status, 403);
    assert.equal((await browser.request('/api/auth/logout', 'POST', {})).status, 200);
    assert.equal(browser.cookies.get('pm_session'), '');
    const result = await fetch(`${origin}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json',
        cookie: `pm_csrf=${ownerBrowser.csrf}`, 'x-csrf-token': 'é'.repeat(43), origin },
      body: JSON.stringify({ login: owner.login, password }),
    });
    assert.equal(result.status, 403);
  });

  it('protects the last active owner and serializes competing owner deactivations', async () => {
    denied((await ownerBrowser.request(`/api/users/${owner.id}`, 'PATCH', { status: 'disabled' })).status);
    denied((await ownerBrowser.request(`/api/users/${owner.id}`, 'PATCH', { status: 'disabled', deleted: true })).status);
    denied((await ownerBrowser.request(`/api/users/${owner.id}/groups`, 'PUT', { groupIds: [adminGroup] })).status);
    assert.equal((await ownerBrowser.request('/api/auth/me')).status, 200);
    const second = await user([superGroup]);
    const secondBrowser = new Browser();
    await secondBrowser.login(second.login);
    const attempts = await Promise.all([
      ownerBrowser.request(`/api/users/${second.id}`, 'PATCH', { status: 'disabled' }),
      secondBrowser.request(`/api/users/${owner.id}`, 'PATCH', { status: 'disabled' }),
    ]);
    assert.equal(attempts.filter((attempt) => attempt.status === 200).length, 1, JSON.stringify(attempts.map((attempt) => ({ status: attempt.status, data: attempt.data }))));
    for (const attempt of attempts.filter((attempt) => attempt.status !== 200)) denied(attempt.status);
    assert.equal((await db.query(`SELECT count(*) FROM staff.users u JOIN staff.user_groups ug ON ug.user_id=u.id WHERE ug.group_id=$1 AND u.status='active' AND u.deleted_at IS NULL`, [superGroup])).rows[0].count, '1');
  });
  it('rate limits repeated password and link exchange attempts', async () => {
    const browser = new Browser();
    await browser.prepare();
    let passwordLimited = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      const result = await browser.request('/api/auth/login', 'POST', { login: owner.login, password: randomBytes(24).toString('base64url') });
      if (result.status === 429) { passwordLimited = true; break; }
      assert.equal(result.status, 401);
    }
    assert.equal(passwordLimited, true);
    let linkLimited = false;
    for (let attempt = 0; attempt < 32; attempt++) {
      const result = await browser.request('/api/auth/link', 'POST', { token: randomBytes(32).toString('base64url') });
      if (result.status === 429) { linkLimited = true; break; }
      assert.equal(result.status, 401);
    }
    assert.equal(linkLimited, true);
  });

});
