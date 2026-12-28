import express, { type Request, type Response, type NextFunction } from 'express';
import pg from 'pg';
import argon2 from 'argon2';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { hashPassword } from './password.js';
import { registerSuppliers } from './suppliers/routes.js';
import { registerResearch, type ResearchOptions } from './enrichment/routes.js';
import { registerStorefrontSettings } from './configuration/storefront.js';
import { registerConfiguration } from './configuration/routes.js';
import { registerPreview } from './preview/routes.js';
import { registerRelations } from './relations/routes.js';
import { registerFitment } from './fitment/routes.js';
import { registerFiles } from './media/files.js';
import type { Load } from './media/remote.js';
import { registerMedia } from './media/routes.js';
import { registerSpecifications } from './specifications/routes.js';
import { registerContent } from './content/routes.js';
import { registerTaxonomy } from './taxonomy/routes.js';
import { registerSnapshots } from './taxonomy/snapshots/routes.js';
import { registerCatalog } from './catalog/routes.js';
import { registerSupplierCatalog } from './suppliers/catalog-routes.js';

const uuid = z.uuid();
const ids = z.array(uuid).max(200).transform(v => [...new Set(v)]);
const login = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@+-]{2,99}$/);
const password = z.string().min(8).max(128);
const profile = { login, display_name: z.string().trim().min(1).max(200), email: z.union([z.email(), z.literal(''), z.null()]).optional(), phone: z.string().max(32).nullable().optional() };
const permissionCodes = ['admin.access', 'staff.users.manage', 'staff.groups.manage', 'staff.sessions.manage', 'staff.audit.read', 'suppliers.read', 'suppliers.manage', 'suppliers.import', 'catalog.read', 'catalog.manage', 'configuration.manage', 'storefront.read', 'storefront.manage'] as const;
const grants = z.array(z.enum(permissionCodes)).max(permissionCodes.length).transform(v => [...new Set(v)]);
const token = () => randomBytes(32).toString('base64url');
const digest = (s: string) => createHash('sha256').update(s).digest();
class HttpError extends Error { constructor(public status: number, message = 'Действие недоступно.') { super(message); } }
function fail(status: number, message?: string): never { throw new HttpError(status, message); }
function cookie(req: Request, name: string): string { return (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='))?.slice(name.length + 1) ?? ''; }
function equal(a: string, b: string) { const left = Buffer.from(a), right = Buffer.from(b); return left.length === right.length && left.length > 0 && timingSafeEqual(left, right); }
type Actor = { id: string; login: string; display_name: string; sessionId: string; permissions: string[]; superAdmin: boolean };
const userColumns = 'u.id,u.login,u.display_name,u.email,u.phone,u.status,u.deleted_at,u.created_at,u.last_login_at';
async function audit(c: pg.PoolClient, actor: Actor | null, event: string, resource?: string, target?: string, outcome = 'success', details: Record<string, string> = {}) {
  await c.query(`INSERT INTO staff.audit_events(occurred_at,actor_user_id,actor_session_id,event_code,outcome,resource_type,resource_id,details) VALUES(clock_timestamp(),$1,$2,$3,$4,$5,$6,$7)`, [actor?.id ?? null, actor?.sessionId ?? null, event, outcome, resource ?? null, target ?? null, JSON.stringify(details)]);
}
async function access(c: pg.PoolClient, id: string) {
  const permissions = (await c.query(`SELECT DISTINCT gp.permission_code FROM staff.user_groups ug JOIN staff.group_permissions gp ON gp.group_id=ug.group_id WHERE ug.user_id=$1`, [id])).rows.map(r => r.permission_code as string);
  const superAdmin = (await c.query(`SELECT 1 FROM staff.user_groups ug JOIN staff.groups g ON g.id=ug.group_id WHERE ug.user_id=$1 AND g.code='super_admin'`, [id])).rowCount !== 0;
  return { permissions, superAdmin };
}
async function targetOwner(c: pg.PoolClient, id: string) { return (await access(c, id)).superAdmin; }
async function ownersRemain(c: pg.PoolClient) {
  if (!(await c.query(`SELECT 1 FROM staff.users u JOIN staff.user_groups ug ON ug.user_id=u.id JOIN staff.groups g ON g.id=ug.group_id WHERE g.code='super_admin' AND u.status='active' AND u.deleted_at IS NULL LIMIT 1`)).rowCount) fail(409, 'Нужен хотя бы один активный суперадминистратор.');
}
async function session(c: pg.PoolClient, req: Request, touch = true): Promise<Actor> {
  const raw = cookie(req, 'pm_session');
  if (!/^[A-Za-z0-9_-]{43}$/.test(raw)) fail(401, 'Войдите в систему.');
  const row = (await c.query(`SELECT u.id,u.login,u.display_name,s.id AS session_id FROM staff.sessions s JOIN staff.users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.absolute_expires_at>clock_timestamp() AND s.auth_version=u.auth_version AND u.status='active' AND u.deleted_at IS NULL`, [digest(raw)])).rows[0];
  if (!row) fail(401, 'Войдите в систему.');
  const a = { ...row, sessionId: row.session_id, ...await access(c, row.id) } as Actor;
  if (!a.permissions.includes('admin.access')) fail(403);
  if (touch) await c.query(`UPDATE staff.sessions SET last_seen_at=clock_timestamp(),expires_at=least(clock_timestamp()+interval '30 minutes',absolute_expires_at) WHERE id=$1`, [a.sessionId]);
  return a;
}
async function issueSession(c: pg.PoolClient, req: Request, id: string, linkId?: string) {
  const raw = token();
  const row = (await c.query(`WITH stamp AS (SELECT clock_timestamp() AS ts) INSERT INTO staff.sessions(user_id,token_hash,auth_version,login_method,login_link_id,user_agent,ip_address,created_at,last_seen_at,expires_at,absolute_expires_at) SELECT id,$2,auth_version,$3,$4,$5,$6,ts,ts,ts+interval '30 minutes',ts+interval '12 hours' FROM staff.users CROSS JOIN stamp WHERE id=$1 RETURNING id`, [id, digest(raw), linkId ? 'login_link' : 'password', linkId ?? null, (req.get('user-agent') ?? '').slice(0, 512), req.ip])).rows[0];
  await c.query('UPDATE staff.users SET last_login_at=clock_timestamp() WHERE id=$1', [id]);
  const actor = { id, sessionId: row.id } as Actor;
  await audit(c, actor, linkId ? 'auth.link.success' : 'auth.login.success', 'users', id);
  return raw;
}

export async function createApp(pool: pg.Pool, options: { origin?: string; secureCookies?: boolean; research?: ResearchOptions; mediaLoad?: Load } = {}) {
  const app = express();
  app.disable('x-powered-by');
  const secure = options.secureCookies ?? false;
  const cookieOptions = { httpOnly: true, secure, sameSite: 'strict' as const, path: '/' };
  const dummyHash = await hashPassword(token());
  const attempts = new Map<string, { count: number; until: number }>();
  function throttle(key: string, max: number) {
    const now = Date.now();
    for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
    let entry = attempts.get(key);
    if (!entry) { if (attempts.size >= 5000) fail(429, 'Слишком много попыток. Повторите позже.'); entry = { count: 0, until: now + 15 * 60_000 }; attempts.set(key, entry); }
    if (++entry.count > max) fail(429, 'Слишком много попыток. Повторите позже.');
  }
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    if (options.origin && req.get('host') !== new URL(options.origin).host) return res.status(403).json({ error: 'Недопустимый адрес.' });
    next();
  });
  app.use('/api', express.json({ limit: '32kb', strict: true }));
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = options.origin ?? `${secure ? 'https' : 'http'}://${req.get('host')}`;
      if ((req.get('origin') && req.get('origin') !== origin) || req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ error: 'Запрос отклонён.' });
      const csrf = cookie(req, 'pm_csrf');
      if (!/^[A-Za-z0-9_-]{43}$/.test(csrf) || !equal(csrf, req.get('x-csrf-token') ?? '')) return res.status(403).json({ error: 'Обновите страницу и повторите действие.' });
      if (req.method !== 'DELETE' && !(req.is('application/octet-stream') && req.method === 'POST' && /^\/(?:supplier-sources\/[^/]+\/imports|media\/parts\/[^/]+)\/upload$/.test(req.path)) && !req.is('application/json')) return res.status(415).json({ error: 'Ожидается JSON.' });
    }
    next();
  });
  app.get('/api/auth/csrf', (req, res) => {
    const previous = cookie(req, 'pm_csrf');
    const csrfToken = /^[A-Za-z0-9_-]{43}$/.test(previous) ? previous : token();
    res.cookie('pm_csrf', csrfToken, cookieOptions).json({ csrfToken });
  });
  function upload(permission:string) {
    return async (req:Request, _res:Response, next:NextFunction) => {
      const c=await pool.connect();
      let actor:Actor|null=null;
      try {
        actor=await session(c,req);
        if(!actor.permissions.includes(permission)) fail(403);
      } catch(error) {
        if(error instanceof HttpError && [401,403].includes(error.status))
          await audit(c,actor,'access.denied',undefined,undefined,'denied');
        next(error);return;
      } finally { c.release(); }
      next();
    };
  }
  app.post('/api/supplier-sources/:id/imports/upload', upload('suppliers.import'), express.raw({ type: 'application/octet-stream', limit: '20mb' }));
  app.post('/api/media/parts/:id/upload', upload('catalog.manage'), express.raw({ type: 'application/octet-stream', limit: '12mb',inflate:false }));
  type Action = (c: pg.PoolClient, req: Request, res: Response, a: Actor) => Promise<unknown>;
  function route(method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, permission: string | null, action: Action, publicRoute = false, serialize = true, retries = 0, retryUnique = false, touchSession = true) {
    app[method](path, async (req, res) => {
      const c = await pool.connect();
      let actor: Actor | null = null;
      let deferred: (()=>Promise<unknown>) | undefined;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            await c.query('BEGIN');
            // Catalog writers share the credential lock; staff edits take it exclusively.
            if (serialize) await c.query('SELECT pg_advisory_xact_lock(742001,2)');
            else if (retries) await c.query('SELECT pg_advisory_xact_lock_shared(742001,2)');
            if (!publicRoute) {
              actor = await session(c, req, touchSession);
              if (permission && !actor.permissions.includes(permission)) fail(403);
            }
            delete res.locals.afterCommit;
            const payload = await action(c, req, res, actor!);
            await c.query('COMMIT');
            // External media discovery must not hold a transaction or a connection while downloading.
            if (typeof payload==='function') { deferred=payload as ()=>Promise<unknown>; break; }
            if (res.locals.afterCommit) void res.locals.afterCommit().catch(() => console.error('Could not record research result.'));
            if (payload && typeof payload === 'object' && 'download' in payload) res.send(payload.download);
            else res.json(payload ?? { ok: true });
            return;
          } catch (error) {
            await c.query('ROLLBACK');
            const code = (error as { code?: string }).code ?? '';
            const retryable = ['40P01', '40001'].includes(code) || (retryUnique && code === '23505');
            if (retryable && attempt < retries) continue;
            if (retryable && retries) fail(409, 'Параллельное изменение. Перезагрузите данные и повторите действие.');
            if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
              await audit(c, actor, publicRoute ? 'auth.attempt.denied' : 'access.denied', undefined, undefined, 'denied');
            }
            throw error;
          }
        }
      } finally { c.release(); }
      if(deferred) res.json(await deferred());
    });
  }
  route('post', '/api/auth/login', null, async (c, req, res) => {
    throttle(`login-ip:${req.ip}`, 60);
    const data = z.strictObject({ login: z.string().min(1).max(100), password: z.string().min(1).max(128) }).parse(req.body);
    throttle(`login-account:${data.login.toLowerCase()}`, 10);
    const u = (await c.query('SELECT * FROM staff.users WHERE lower(login)=lower($1)', [data.login])).rows[0];
    const verified = await argon2.verify(u?.password_hash ?? dummyHash, data.password);
    if (!u || !verified || u.status !== 'active' || u.deleted_at || !(await access(c, u.id)).permissions.includes('admin.access')) fail(401, 'Не удалось войти. Проверьте данные.');
    const raw = await issueSession(c, req, u.id);
    res.cookie('pm_session', raw, { ...cookieOptions, maxAge: 12 * 60 * 60_000 });
    return { ok: true };
  }, true);
  route('post', '/api/auth/link', null, async (c, req, res) => {
    throttle(`link:${req.ip}`, 30);
    const data = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).parse(req.body);
    const link = (await c.query(`UPDATE staff.login_links l SET consumed_at=clock_timestamp() FROM staff.users u WHERE l.token_hash=$1 AND u.id=l.user_id AND u.status='active' AND u.deleted_at IS NULL AND u.auth_version=l.auth_version AND l.consumed_at IS NULL AND l.revoked_at IS NULL AND l.expires_at>clock_timestamp() RETURNING l.id,l.user_id`, [digest(data.token)])).rows[0];
    if (!link || !(await access(c, link.user_id)).permissions.includes('admin.access')) fail(401, 'Ссылка недоступна или срок её действия истёк.');
    res.cookie('pm_session', await issueSession(c, req, link.user_id, link.id), { ...cookieOptions, maxAge: 12 * 60 * 60_000 });
    return { ok: true };
  }, true);
  route('get', '/api/auth/me', null, async (_c, _req, _res, a) => ({ user: { id: a.id, login: a.login, display_name: a.display_name }, permissions: a.permissions, superAdmin: a.superAdmin }));
  route('post', '/api/auth/logout', null, async (c, req, res) => {
    const raw = cookie(req, 'pm_session');
    if (/^[A-Za-z0-9_-]{43}$/.test(raw)) {
      const row = (await c.query("UPDATE staff.sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()),revoke_reason=COALESCE(revoke_reason,'logout'),revoked_by=COALESCE(revoked_by,user_id) WHERE token_hash=$1 RETURNING id,user_id", [digest(raw)])).rows[0];
      if (row) await audit(c, { id: row.user_id, sessionId: row.id } as Actor, 'auth.logout', 'sessions', row.id);
    }
    res.clearCookie('pm_session', cookieOptions);
  }, true);
  route('get', '/api/users', 'staff.users.manage', async (c) => ({ users: (await c.query(`SELECT ${userColumns},COALESCE((SELECT json_agg(ug.group_id) FROM staff.user_groups ug WHERE ug.user_id=u.id),'[]') AS groups FROM staff.users u WHERE NOT u.is_codex ORDER BY lower(u.login)`)).rows, groups: (await c.query('SELECT id,code,name,is_system FROM staff.groups ORDER BY code')).rows }));
  route('post', '/api/users', 'staff.users.manage', async (c, req, _res, a) => {
    const d = z.strictObject({ ...profile, password }).parse(req.body);
    const u = (await c.query('INSERT INTO staff.users(login,display_name,email,phone,password_hash) VALUES($1,$2,$3,$4,$5) RETURNING id', [d.login, d.display_name, d.email || null, d.phone || null, await hashPassword(d.password)])).rows[0];
    await audit(c, a, 'staff.user.created', 'users', u.id); return { id: u.id };
  });
  route('patch', '/api/users/:id', 'staff.users.manage', async (c, req, _res, a) => {
    const id = uuid.parse(req.params.id);
    const d = z.strictObject({ ...Object.fromEntries(Object.entries(profile).map(([k, v]) => [k, v.optional()])), status: z.enum(['active', 'disabled']).optional(), deleted: z.boolean().optional(), password: password.optional() }).parse(req.body) as { login?: string; display_name?: string; email?: string | null; phone?: string | null; status?: string; deleted?: boolean; password?: string };
    const u = (await c.query('SELECT * FROM staff.users WHERE id=$1 AND NOT is_codex FOR UPDATE', [id])).rows[0]; if (!u) fail(404);
    if (await targetOwner(c, id) && !a.superAdmin) fail(403);
    if (d.password && !a.superAdmin && (await access(c, id)).permissions.some(p => !a.permissions.includes(p))) fail(403);
    if (d.deleted === false && u.deleted_at) fail(409, 'Деактивированный профиль сохраняется для истории.');
    const hash = d.password ? await hashPassword(d.password) : u.password_hash;
    await c.query('UPDATE staff.users SET login=$2,display_name=$3,email=$4,phone=$5,status=$6,deleted_at=$7,password_hash=$8 WHERE id=$1', [id, d.login ?? u.login, d.display_name ?? u.display_name, d.email === undefined ? u.email : d.email || null, d.phone === undefined ? u.phone : d.phone || null, d.deleted ? 'disabled' : d.status ?? u.status, d.deleted ? new Date() : u.deleted_at, hash]);
    await ownersRemain(c);
    await audit(c, a, d.password ? 'staff.user.password_reset' : d.deleted ? 'staff.user.deactivated' : 'staff.user.updated', 'users', id);
  });
  route('put', '/api/users/:id/groups', 'staff.groups.manage', async (c, req, _res, a) => {
    const id = uuid.parse(req.params.id); const d = z.strictObject({ groupIds: ids }).parse(req.body);
    if (!(await c.query('SELECT 1 FROM staff.users WHERE id=$1 AND NOT is_codex', [id])).rowCount) fail(404);
    if (id === a.id || (!a.superAdmin && await targetOwner(c, id))) fail(403);
    const groups = (await c.query("SELECT g.id,g.is_system,ARRAY(SELECT permission_code FROM staff.group_permissions WHERE group_id=g.id) AS permissions FROM staff.groups g WHERE g.id=ANY($1::uuid[])", [d.groupIds])).rows;
    if (groups.length !== d.groupIds.length) fail(400);
    if (!a.superAdmin && groups.some(g => g.is_system || g.permissions.some((p: string) => !a.permissions.includes(p)))) fail(403);
    await c.query('DELETE FROM staff.user_groups WHERE user_id=$1', [id]);
    for (const gid of d.groupIds) await c.query('INSERT INTO staff.user_groups(user_id,group_id,assigned_by) VALUES($1,$2,$3)', [id, gid, a.id]);
    await ownersRemain(c); await audit(c, a, 'staff.user.groups_changed', 'users', id);
  });
  route('get', '/api/groups', 'staff.groups.manage', async (c) => ({ groups: (await c.query(`SELECT g.*,COALESCE((SELECT json_agg(permission_code) FROM staff.group_permissions WHERE group_id=g.id),'[]') AS permissions,COALESCE((SELECT json_agg(user_id) FROM staff.user_groups WHERE group_id=g.id),'[]') AS members FROM staff.groups g ORDER BY code`)).rows, permissions: (await c.query('SELECT code,name,description FROM staff.permissions ORDER BY code')).rows, users: (await c.query(`SELECT ${userColumns} FROM staff.users u WHERE NOT u.is_codex ORDER BY login`)).rows }));
  async function groupSave(c: pg.PoolClient, req: Request, a: Actor, existing: boolean) {
    const fields = { name: z.string().trim().min(1).max(150), description: z.string().max(2000).optional(), permissions: grants.optional(), memberIds: ids.optional() };
    const d = existing ? z.strictObject({ ...fields, name: fields.name.optional() }).parse(req.body) : z.strictObject({ ...fields, code: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/) }).parse(req.body);
    if (!a.superAdmin && d.permissions?.some(p => !a.permissions.includes(p))) fail(403);
    let id: string;
    if (existing) {
      id = uuid.parse(req.params.id);
      const g = (await c.query('SELECT * FROM staff.groups WHERE id=$1 FOR UPDATE', [id])).rows[0]; if (!g) fail(404);
      if (g.is_system) fail(403, 'Системная группа защищена.');
      // Editing any group containing the actor could alter their effective privileges.
      if ((await c.query('SELECT 1 FROM staff.user_groups WHERE user_id=$1 AND group_id=$2', [a.id, id])).rowCount) fail(403, 'Свою группу изменять нельзя.');
      await c.query('UPDATE staff.groups SET name=$2,description=$3 WHERE id=$1', [id, d.name ?? g.name, d.description ?? g.description]);
    } else {
      if (d.memberIds?.includes(a.id)) fail(403);
      id = (await c.query('INSERT INTO staff.groups(code,name,description) VALUES($1,$2,$3) RETURNING id', [(d as { code: string }).code, d.name, d.description ?? ''])).rows[0].id;
    }
    if (d.memberIds) {
      if (!a.superAdmin && (await c.query('SELECT permission_code FROM staff.group_permissions WHERE group_id=$1', [id])).rows.some(r => !a.permissions.includes(r.permission_code))) fail(403);
      if (d.memberIds.includes(a.id)) fail(403);
      if (!a.superAdmin && (await c.query(`SELECT 1 FROM staff.user_groups ug JOIN staff.groups g ON g.id=ug.group_id WHERE g.code='super_admin' AND ug.user_id=ANY($1::uuid[])`, [d.memberIds])).rowCount) fail(403);
      // Non-owners cannot change membership of any existing owner either.
      if (!a.superAdmin && (await c.query(`SELECT 1 FROM staff.user_groups own JOIN staff.groups g ON g.id=own.group_id JOIN staff.user_groups target ON target.user_id=own.user_id WHERE g.code='super_admin' AND target.group_id=$1`, [id])).rowCount) fail(403);
      await c.query('DELETE FROM staff.user_groups WHERE group_id=$1', [id]);
      for (const uid of d.memberIds) await c.query('INSERT INTO staff.user_groups(user_id,group_id,assigned_by) VALUES($1,$2,$3)', [uid, id, a.id]);
    }
    if (d.permissions) {
      if (d.permissions.includes('configuration.manage') && !(await c.query(
        "SELECT FROM staff.groups WHERE id=$1 AND code='administrators'",[id])).rowCount)
        fail(403,'Конфигурация доступна только администраторам и суперадминистраторам.');
      await c.query('DELETE FROM staff.group_permissions WHERE group_id=$1', [id]);
      for (const p of d.permissions) await c.query('INSERT INTO staff.group_permissions(group_id,permission_code,assigned_by) VALUES($1,$2,$3)', [id, p, a.id]);
    }
    await ownersRemain(c); await audit(c, a, existing ? 'staff.group.updated' : 'staff.group.created', 'groups', id); return { id };
  }
  route('post', '/api/groups', 'staff.groups.manage', (c, req, _res, a) => groupSave(c, req, a, false));
  route('patch', '/api/groups/:id', 'staff.groups.manage', (c, req, _res, a) => groupSave(c, req, a, true));
  route('get', '/api/sessions', 'staff.sessions.manage', async (c) => ({
    sessions: (await c.query(`SELECT s.id,s.user_id,u.login AS user_login,s.login_method,l.issued_by,i.login AS issued_by_login,s.created_at,s.last_seen_at,s.expires_at,s.absolute_expires_at,s.revoked_at,s.revoked_by,r.login AS revoked_by_login,s.revoke_reason FROM staff.sessions s JOIN staff.users u ON u.id=s.user_id LEFT JOIN staff.users r ON r.id=s.revoked_by LEFT JOIN staff.login_links l ON l.id=s.login_link_id LEFT JOIN staff.users i ON i.id=l.issued_by ORDER BY s.created_at DESC LIMIT 500`)).rows,
    links: (await c.query(`SELECT l.id,l.user_id,u.login AS user_login,l.issued_by,i.login AS issued_by_login,l.created_at,l.expires_at,l.consumed_at,l.revoked_at,l.revoked_by,l.revoke_reason FROM staff.login_links l JOIN staff.users u ON u.id=l.user_id JOIN staff.users i ON i.id=l.issued_by ORDER BY l.created_at DESC LIMIT 500`)).rows,
    users: (await c.query(`SELECT ${userColumns} FROM staff.users u WHERE NOT u.is_codex ORDER BY login`)).rows
  }));
  route('post', '/api/links', 'staff.sessions.manage', async (c, req, _res, a) => {
    if (!a.superAdmin) fail(403, 'Ссылки выдаёт только суперадминистратор.');
    const d = z.strictObject({ userId: uuid }).parse(req.body);
    const u = (await c.query("SELECT id,auth_version FROM staff.users WHERE id=$1 AND status='active' AND deleted_at IS NULL", [d.userId])).rows[0];
    if (!u || !(await access(c, u.id)).permissions.includes('admin.access')) fail(400);
    const raw = token();
    const l = (await c.query(`WITH stamp AS (SELECT clock_timestamp() AS ts) INSERT INTO staff.login_links(user_id,issued_by,token_hash,auth_version,created_at,expires_at) SELECT $1,$2,$3,$4,ts,ts+interval '15 minutes' FROM stamp RETURNING id,expires_at`, [u.id, a.id, digest(raw), u.auth_version])).rows[0];
    await audit(c, a, 'staff.link.issued', 'login_links', l.id, 'success', { target_user_id: u.id });
    return { url: `/admin/login-link#token=${raw}`, expiresAt: l.expires_at };
  });
  for (const kind of ['sessions', 'links'] as const) route('post', `/api/${kind}/:id/revoke`, 'staff.sessions.manage', async (c, req, _res, a) => {
    const id = uuid.parse(req.params.id); const table = kind === 'links' ? 'login_links' : 'sessions';
    const row = (await c.query(`UPDATE staff.${table} SET revoked_at=COALESCE(revoked_at,clock_timestamp()),revoked_by=COALESCE(revoked_by,$2),revoke_reason=COALESCE(revoke_reason,'admin_revoke') WHERE id=$1 RETURNING user_id`, [id, a.id])).rows[0];
    if (!row) fail(404); await audit(c, a, `staff.${kind}.revoked`, table, id, 'success', { target_user_id: row.user_id });
  });
  route('get', '/api/audit', 'staff.audit.read', async (c) => ({ events: (await c.query(`SELECT e.*,a.login AS actor_login,t.login AS target_login FROM staff.audit_events e LEFT JOIN staff.users a ON a.id=e.actor_user_id LEFT JOIN staff.users t ON t.id::text=CASE WHEN e.resource_type IN ('users','staff.user') THEN e.resource_id ELSE e.details->>'target_user_id' END ORDER BY e.id DESC LIMIT 500`)).rows }));
  registerConfiguration(route,fail,audit);
  registerStorefrontSettings(route,fail,audit);
  registerSuppliers((method, path, permission, action, touchSession = true) => route(method, path, permission, action, false, false, 0, false, touchSession), fail, audit);
  registerResearch((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit, pool,
    options.research ?? { credentials: { read: async () => '' } });
  registerSpecifications((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerFiles((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit, options.mediaLoad);
  registerMedia((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerFitment((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerPreview((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerRelations((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerContent((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerSnapshots((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit, pool,
    options.research ?? { credentials: { read: async () => '' } });
  registerTaxonomy((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerCatalog((method, path, permission, action) => route(method, path, permission, action, false, false, 2), fail, audit);
  registerSupplierCatalog((method, path, permission, action) => route(method, path, permission, action, false, false, 2, true), fail);
  const frontend = fileURLToPath(new URL('../../frontend/admin/', import.meta.url));
  app.get(['/admin/', '/admin/login-link'], (_req, res) => res.sendFile(frontend + 'index.html'));
  app.use('/admin', express.static(frontend, { index: false }));
  app.get('/', (_req, res) => res.redirect('/admin/'));
  app.use((_req, res) => res.status(404).json({ error: 'Не найдено.' }));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const code = (err as { code?: string }).code;
    const status = err instanceof HttpError ? err.status : err instanceof z.ZodError ? 400 : code === '23505' ? 409 : ['23503', '23514', '22P02'].includes(code ?? '') ? 400 : (err as { type?: string }).type === 'entity.too.large' ? 413 : (err as { type?: string }).type === 'entity.parse.failed' ? 400 : 500;
    // Deliberately never log errors containing SQL parameters, bodies or cookies.
    if (status === 500) console.error('HTTP request failed (internal error).');
    res.status(status).json({ error: err instanceof HttpError ? err.message : status === 413 ? 'Файл или запрос слишком большой.' : status === 400 ? 'Проверьте введённые данные.' : status === 409 ? 'Такая запись уже существует.' : 'Не удалось выполнить запрос.' });
  });
  return app;
}
