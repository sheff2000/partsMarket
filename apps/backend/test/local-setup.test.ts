import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import argon2 from 'argon2';
import type pg from 'pg';
import { bootstrapOwner } from '../src/cli/bootstrap.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';

describe('local owner bootstrap and restricted HTTP database role', { concurrency: false }, () => {
  const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
  const password = randomBytes(4).toString('hex');
  let admin: pg.Client;
  let db: pg.Client;
  let created = false;
  let connected = false;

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
  });

  after(async () => {
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('serializes concurrent first-owner creation and records membership and audit atomically', async () => {
    const other = createClient(database);
    await other.connect();
    try {
      const results = await Promise.allSettled([
        bootstrapOwner(db, { login: 'first_owner', displayName: 'First owner', password }),
        bootstrapOwner(other, { login: 'second_owner', displayName: 'Second owner', password }),
      ]);
      assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
      const users = await db.query('SELECT id, password_hash FROM staff.users');
      assert.equal(users.rowCount, 1);
      assert.match(users.rows[0].password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      assert.equal(await argon2.verify(users.rows[0].password_hash, password), true);
      const group = await db.query(`SELECT g.code, ug.assigned_by FROM staff.user_groups ug
        JOIN staff.groups g ON g.id = ug.group_id WHERE ug.user_id = $1`, [users.rows[0].id]);
      assert.deepEqual(group.rows, [{ code: 'super_admin', assigned_by: users.rows[0].id }]);
      const audit = await db.query("SELECT actor_user_id, resource_id, details FROM staff.audit_events WHERE event_code = 'staff.bootstrap'");
      assert.deepEqual(audit.rows, [{ actor_user_id: users.rows[0].id, resource_id: users.rows[0].id, details: {} }]);
    } finally {
      await other.end();
    }
  });

  it('refuses repeated bootstrap even when the existing owner has been disabled', async () => {
    await db.query("UPDATE staff.users SET status = 'disabled'");
    await assert.rejects(bootstrapOwner(db, { login: 'another_owner', displayName: 'Another', password }), /уже создан/);
    assert.equal((await db.query('SELECT id FROM staff.users')).rowCount, 1);
  });

  it('rejects invalid owner data before changing the database', async () => {
    await assert.rejects(bootstrapOwner(db, { login: 'bad login', displayName: 'Name', password }), /Логин/);
    await assert.rejects(bootstrapOwner(db, { login: 'valid_login', displayName: ' ', password }), /Имя/);
    await assert.rejects(bootstrapOwner(db, { login: 'valid_login', displayName: 'Name', password: '1234567' }), /Пароль/);
    assert.equal((await db.query('SELECT id FROM staff.users')).rowCount, 1);
  });

  it('serializes shared runtime-role provisioning across different databases until commit', { timeout: 15_000 }, async () => {
    const otherDatabase = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
    assert.match(otherDatabase, /^partsmarket_test_[0-9a-f]{32}$/);
    assert.notEqual(otherDatabase, database);
    assert.notEqual(otherDatabase, process.env.POSTGRES_DB);
    assert.match(process.env.APP_DB_PASSWORD ?? '', /^[a-f0-9]{48}$/);
    const runtimePassword = process.env.APP_DB_PASSWORD!;
    const other = createClient(otherDatabase);
    let otherCreated = false;
    let otherConnected = false;
    let firstOpen = false;
    let otherOpen = false;
    let pending: Promise<{ ok: true } | { error: unknown }> | undefined;
    try {
      await admin.query(`CREATE DATABASE "${otherDatabase}"`);
      otherCreated = true;
      await other.connect();
      otherConnected = true;
      await applyMigrations(other);
      const firstPid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const otherPid = (await other.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await db.query('BEGIN');
      firstOpen = true;
      // Persist only the existing runtime password, never a newly generated value.
      await provisionRuntimeRole(db, runtimePassword);
      const held = await admin.query(`SELECT granted FROM pg_locks WHERE pid=$1
        AND locktype='relation' AND database=0 AND relation='pg_catalog.pg_authid'::regclass
        AND mode='ShareRowExclusiveLock'`, [firstPid]);
      assert.deepEqual(held.rows, [{ granted: true }]);
      await other.query('BEGIN');
      otherOpen = true;
      pending = provisionRuntimeRole(other, runtimePassword).then(
        () => ({ ok: true as const }), error => ({ error }),
      );
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        blocked = (await admin.query(`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1
          AND locktype='relation' AND database=0 AND relation='pg_catalog.pg_authid'::regclass
          AND mode='ShareRowExclusiveLock' AND NOT granted) AS blocked`, [otherPid])).rows[0].blocked;
        if (blocked) break;
        await delay(10);
      }
      assert.equal(blocked, true, 'A second database must wait for the cluster-wide role lock');
      await db.query('COMMIT');
      firstOpen = false;
      const result = await pending;
      if ('error' in result) throw result.error;
      await other.query('COMMIT');
      otherOpen = false;
      for (const client of [db, other]) {
        const grants = await client.query(`SELECT has_schema_privilege('partsmarket_app','catalog','USAGE') AS usage,
          has_table_privilege('partsmarket_app','catalog.parts','SELECT,INSERT,UPDATE') AS parts`);
        assert.deepEqual(grants.rows, [{ usage: true, parts: true }]);
      }
    } finally {
      if (firstOpen) await db.query('ROLLBACK');
      if (pending) await pending;
      if (otherOpen) await other.query('ROLLBACK');
      if (otherConnected) await other.end();
      if (otherCreated) await admin.query(`DROP DATABASE "${otherDatabase}" WITH (FORCE)`);
    }
  });

  it('allows required HTTP DML while denying schema changes, audit mutation and physical staff deletion', async () => {
    await db.query('BEGIN');
    try {
      // Global role changes are rolled back: production role credentials remain untouched.
      await db.query('SELECT pg_advisory_xact_lock(742001, 3)');
      await provisionRuntimeRole(db, randomBytes(24).toString('hex'));
      const role = await db.query(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls
        FROM pg_roles WHERE rolname = 'partsmarket_app'`);
      assert.deepEqual(role.rows, [{ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolinherit: false, rolreplication: false, rolbypassrls: false }]);
      await db.query('SET LOCAL ROLE partsmarket_app');
      const user = await db.query('SELECT id FROM staff.users LIMIT 1');
      const id = user.rows[0].id;
      await db.query("UPDATE staff.users SET display_name = 'Runtime profile' WHERE id = $1", [id]);
      const session = await db.query(`INSERT INTO staff.sessions
        (user_id, token_hash, auth_version, login_method, expires_at, absolute_expires_at)
        SELECT id, $2, auth_version, 'password', now() + interval '30 minutes', now() + interval '12 hours'
        FROM staff.users WHERE id = $1 RETURNING id`, [id, randomBytes(32)]);
      await db.query('UPDATE staff.sessions SET revoked_at = now() WHERE id = $1', [session.rows[0].id]);
      await db.query(`INSERT INTO staff.audit_events (actor_user_id, event_code, outcome)
        VALUES ($1, 'test.runtime', 'success')`, [id]);
      const denied = async (sql: string) => {
        await db.query('SAVEPOINT denied_operation');
        await assert.rejects(db.query(sql), (error: unknown) =>
          typeof error === 'object' && error !== null && 'code' in error && error.code === '42501');
        await db.query('ROLLBACK TO SAVEPOINT denied_operation');
      };
      await denied('CREATE TABLE staff.runtime_forbidden (id integer)');
      await denied('CREATE TABLE public.runtime_forbidden (id integer)');
      await denied('CREATE TABLE catalog.runtime_forbidden (id integer)');
      await denied('CREATE TEMPORARY TABLE runtime_forbidden (id integer)');
      await denied('DELETE FROM staff.users');
      await denied('DELETE FROM staff.groups');
      await denied('DELETE FROM catalog.parts');
      await denied('DELETE FROM catalog.brands');
      await denied("UPDATE staff.audit_events SET event_code = 'tampered'");
      await denied('DELETE FROM staff.audit_events');
      await denied('SELECT * FROM public.partsmarket_migrations');
    } finally {
      await db.query('ROLLBACK');
    }
  });
});
