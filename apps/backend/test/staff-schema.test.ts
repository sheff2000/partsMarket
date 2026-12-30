import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';

// Deliberately fake PHC strings: these are schema fixtures, never login credentials.
const fakeHash = '$argon2id$v=19$m=19456,t=2,p=1$ZmFrZXNhbHQxMjM0NTY3OA$ZmFrZWhhc2hmb3JzY2hlbWF0ZXN0c29ubHk';
const testDatabase = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const extraClients = new Set<pg.Client>();
let admin: pg.Client;
let db: pg.Client;
let databaseCreated = false;
let dbConnected = false;
let initiallyApplied: string[] = [];

function sqlState(code: string): (error: unknown) => boolean {
  return (error) => typeof error === 'object' && error !== null
    && 'code' in error && error.code === code;
}

async function createUser(client = db): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO staff.users (login, display_name, password_hash)
     VALUES ($1, 'Schema test user', $2) RETURNING id`,
    [`user_${randomUUID().replaceAll('-', '')}`, fakeHash],
  );
  return result.rows[0]!.id;
}

async function createLink(userId: string, client = db): Promise<{ id: string; hash: Buffer }> {
  const hash = randomBytes(32);
  const result = await client.query<{ id: string }>(
    `INSERT INTO staff.login_links (user_id, issued_by, token_hash, auth_version, expires_at)
     SELECT id, id, $2, auth_version, now() + interval '10 minutes'
     FROM staff.users WHERE id = $1 RETURNING id`,
    [userId, hash],
  );
  return { id: result.rows[0]!.id, hash };
}

async function createSession(userId: string, linkId: string | null = null, client = db): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO staff.sessions
       (user_id, token_hash, auth_version, login_method, login_link_id, expires_at, absolute_expires_at)
     SELECT id, $2, auth_version, $3, $4, now() + interval '30 minutes', now() + interval '12 hours'
     FROM staff.users WHERE id = $1 RETURNING id`,
    [userId, randomBytes(32), linkId ? 'login_link' : 'password', linkId],
  );
  return result.rows[0]!.id;
}

async function hasPermission(userId: string, permission: string): Promise<boolean> {
  const result = await db.query<{ allowed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM staff.users AS users
       JOIN staff.user_groups AS memberships ON memberships.user_id = users.id
       JOIN staff.group_permissions AS grants ON grants.group_id = memberships.group_id
       WHERE users.id = $1 AND users.status = 'active' AND users.deleted_at IS NULL
         AND grants.permission_code = $2
     ) AS allowed`,
    [userId, permission],
  );
  return result.rows[0]!.allowed;
}

// Contract-level SQL exercise. The HTTP redemption service is a later stage.
async function consumeLink(client: pg.Client, hash: Buffer): Promise<string | null> {
  const result = await client.query<{ id: string; user_id: string }>(
    `UPDATE staff.login_links AS links SET consumed_at = clock_timestamp()
     WHERE links.token_hash = $1 AND links.consumed_at IS NULL AND links.revoked_at IS NULL
       AND links.expires_at > clock_timestamp()
       AND EXISTS (
         SELECT 1 FROM staff.users AS users
         WHERE users.id = links.user_id AND users.status = 'active' AND users.deleted_at IS NULL
           AND users.auth_version = links.auth_version
       ) RETURNING links.id, links.user_id`,
    [hash],
  );
  const row = result.rows[0];
  if (!row) return null;
  return createSession(row.user_id, row.id, client);
}

describe('staff identity schema on an isolated PostgreSQL database', { concurrency: false }, () => {
  before(async () => {
    assert.match(testDatabase, /^partsmarket_test_[0-9a-f]{32}$/);
    assert.notEqual(testDatabase, process.env.POSTGRES_DB);
    admin = createClient('postgres');
    await admin.connect();
    await admin.query(`CREATE DATABASE "${testDatabase}"`);
    databaseCreated = true;
    db = createClient(testDatabase);
    await db.connect();
    dbConnected = true;
    initiallyApplied = await applyMigrations(db);
  });

  after(async () => {
    await Promise.all([...extraClients].map((client) => client.end()));
    if (dbConnected) await db.end();
    if (databaseCreated) {
      // The generated identifier is validated above; no user-supplied name is dropped.
      await admin.query(`DROP DATABASE "${testDatabase}" WITH (FORCE)`);
    }
    if (admin) await admin.end();
  });

  it('applies migrations once and seeds thirteen scoped permissions and two groups', async () => {
    assert.deepEqual(initiallyApplied, ['0001_staff_identity.sql', '0002_staff_permissions.sql', '0003_suppliers.sql', '0004_supplier_search_normalization.sql', '0005_supplier_workflow.sql', '0006_catalog_parts.sql', '0007_supplier_part_links.sql', '0008_taxonomy.sql', '0009_part_content.sql', '0010_ai_research.sql', '0011_research_workflow.sql', '0012_resume_drafts.sql', '0013_supplier_stock_reset.sql', '0014_specification_research.sql', '0015_part_specifications.sql', '0016_part_media.sql', '0017_research_drafts.sql', '0018_vehicle_fitment.sql', '0019_part_relations.sql', '0020_card_preview.sql', '0021_media_files.sql', '0022_gallery_and_location.sql', '0023_media_review.sql', '0024_exchange_rate.sql', '0025_original_part.sql', '0026_identification_parameters.sql', '0027_vehicle_directory.sql', '0028_vehicle_vocabulary.sql', '0029_vehicle_model_years.sql', '0030_fitment_rechecks.sql', '0031_category_merges.sql', '0032_fitment_conflicts.sql', '0033_card_translations.sql', '0034_annual_vehicles.sql', '0035_fitment_references.sql', '0036_codex_drafts.sql', '0037_codex_card_blocks.sql', '0038_research_daily_limit.sql', '0039_storefront_settings.sql', '0040_specification_history.sql', '0041_specification_actions.sql', '0042_specification_terms.sql','0043_specification_rematch.sql','0044_fitment_automation.sql','0045_fitment_guidance.sql','0046_taxonomy_automation.sql','0047_relation_automation.sql','0048_text_automation.sql','0049_type_templates.sql','0050_supplier_import_changes.sql','0051_taxonomy_snapshots.sql','0052_rubric_draft.sql','0053_snapshot_continuation.sql','0054_rubric_updates.sql','0055_rubric_update_edits.sql','0056_snapshot_deletion.sql','0057_classification_refinement.sql','0058_category_publication.sql','0059_specification_directory.sql','0060_specification_deletion.sql','0061_specification_automation.sql','0062_specification_proposal_ignores.sql','0063_relations_scope.sql','0064_part_deferrals.sql','0065_research_copies.sql','0066_copy_query_plans.sql','0067_relation_replacement_direction.sql','0068_deferred_queue_scope.sql']);
    assert.deepEqual(await applyMigrations(db), []);
    const permissions = await db.query<{ code: string }>('SELECT code FROM staff.permissions ORDER BY code');
    assert.deepEqual(permissions.rows.map((row) => row.code), [
      'admin.access', 'catalog.manage', 'catalog.read', 'configuration.manage', 'staff.audit.read', 'staff.groups.manage', 'staff.sessions.manage', 'staff.users.manage', 'storefront.manage', 'storefront.read', 'suppliers.import', 'suppliers.manage', 'suppliers.read',
    ]);
    const groups = await db.query<{ code: string; count: string }>(
      `SELECT groups.code, count(grants.permission_code) AS count FROM staff.groups AS groups
       LEFT JOIN staff.group_permissions AS grants ON grants.group_id = groups.id
       GROUP BY groups.code ORDER BY groups.code`,
    );
    assert.deepEqual(groups.rows, [
      { code: 'administrators', count: '4' }, { code: 'super_admin', count: '13' },
    ]);
    assert.equal((await db.query('SELECT id FROM staff.users')).rowCount, 0);
  });

  it('refuses a migration history whose stored checksum has changed', async () => {
    const original = await db.query<{ checksum: string }>(
      'SELECT checksum FROM public.partsmarket_migrations WHERE name = $1', ['0001_staff_identity.sql'],
    );
    try {
      await db.query('UPDATE public.partsmarket_migrations SET checksum = $1 WHERE name = $2',
        ['0'.repeat(64), '0001_staff_identity.sql']);
      await assert.rejects(applyMigrations(db), /Migration history differs from source/);
    } finally {
      await db.query('UPDATE public.partsmarket_migrations SET checksum = $1 WHERE name = $2',
        [original.rows[0]!.checksum, '0001_staff_identity.sql']);
    }
    assert.deepEqual(await applyMigrations(db), []);
  });

  it('rejects plaintext passwords and case-insensitive duplicate logins', async () => {
    await assert.rejects(db.query(
      `INSERT INTO staff.users (login, display_name, password_hash) VALUES ('plaintext_test', 'Test', $1)`,
      ['this-is-not-a-password-hash'],
    ), sqlState('23514'));
    const login = `Mixed_${randomUUID().replaceAll('-', '')}`;
    await db.query('INSERT INTO staff.users (login, display_name, password_hash) VALUES ($1, $2, $3)',
      [login, 'Case test', fakeHash]);
    await assert.rejects(db.query(
      'INSERT INTO staff.users (login, display_name, password_hash) VALUES ($1, $2, $3)',
      [login.toLowerCase(), 'Case test duplicate', fakeHash],
    ), sqlState('23505'));
  });

  it('requires 32-byte token hashes for both login links and sessions', async () => {
    const userId = await createUser();
    await assert.rejects(db.query(
      `INSERT INTO staff.login_links (user_id, issued_by, token_hash, auth_version, expires_at)
       VALUES ($1, $1, $2, 1, now() + interval '10 minutes')`,
      [userId, randomBytes(31)],
    ), sqlState('23514'));
    await assert.rejects(db.query(
      `INSERT INTO staff.sessions (user_id, token_hash, auth_version, login_method, expires_at, absolute_expires_at)
       VALUES ($1, $2, 1, 'password', now() + interval '30 minutes', now() + interval '12 hours')`,
      [userId, randomBytes(31)],
    ), sqlState('23514'));
  });

  it('bounds login-link lifetime and prevents renewal beyond absolute session expiry', async () => {
    const userId = await createUser();
    await assert.rejects(db.query(
      `INSERT INTO staff.login_links (user_id, issued_by, token_hash, auth_version, expires_at)
       VALUES ($1, $1, $2, 1, now() + interval '16 minutes')`,
      [userId, randomBytes(32)],
    ), sqlState('23514'));
    const sessionId = await createSession(userId);
    await assert.rejects(db.query(
      `UPDATE staff.sessions SET expires_at = absolute_expires_at + interval '1 second' WHERE id = $1`,
      [sessionId],
    ), sqlState('23514'));
    await db.query('UPDATE staff.sessions SET expires_at = absolute_expires_at WHERE id = $1', [sessionId]);
  });

  it('binds a login-link session to the same employee and permits only one session per link', async () => {
    const first = await createUser();
    const second = await createUser();
    const link = await createLink(first);
    await db.query('UPDATE staff.login_links SET consumed_at = clock_timestamp() WHERE id = $1', [link.id]);
    await assert.rejects(createSession(second, link.id), sqlState('23503'));
    await createSession(first, link.id);
    await assert.rejects(createSession(first, link.id), sqlState('23505'));
  });

  it('a password change increments auth_version and revokes existing sessions and links', async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    const link = await createLink(userId);
    await db.query('UPDATE staff.users SET password_hash = $2 WHERE id = $1', [userId, `${fakeHash}x`]);
    const user = await db.query<{ auth_version: string }>('SELECT auth_version FROM staff.users WHERE id = $1', [userId]);
    assert.equal(user.rows[0]!.auth_version, '2');
    const session = await db.query<{ revoked: boolean; auth_version: string }>(
      'SELECT revoked_at IS NOT NULL AS revoked, auth_version FROM staff.sessions WHERE id = $1', [sessionId],
    );
    const loginLink = await db.query<{ revoked: boolean; auth_version: string }>(
      'SELECT revoked_at IS NOT NULL AS revoked, auth_version FROM staff.login_links WHERE id = $1', [link.id],
    );
    assert.deepEqual(session.rows[0], { revoked: true, auth_version: '1' });
    assert.deepEqual(loginLink.rows[0], { revoked: true, auth_version: '1' });
  });

  it('blocking and unblocking an employee never resurrects old credentials', async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    const link = await createLink(userId);
    await db.query("UPDATE staff.users SET status = 'disabled' WHERE id = $1", [userId]);
    await db.query("UPDATE staff.users SET status = 'active' WHERE id = $1", [userId]);
    const result = await db.query<{ auth_version: string; session_revoked: boolean; link_revoked: boolean }>(
      `SELECT users.auth_version, sessions.revoked_at IS NOT NULL AS session_revoked,
              links.revoked_at IS NOT NULL AS link_revoked
       FROM staff.users AS users JOIN staff.sessions AS sessions ON sessions.user_id = users.id
       JOIN staff.login_links AS links ON links.user_id = users.id
       WHERE users.id = $1 AND sessions.id = $2 AND links.id = $3`,
      [userId, sessionId, link.id],
    );
    assert.deepEqual(result.rows[0], { auth_version: '3', session_revoked: true, link_revoked: true });
    assert.equal(await consumeLink(db, link.hash), null);
  });

  it('profile edits do not invalidate credentials, but soft deletion does', async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    await db.query("UPDATE staff.users SET display_name = 'Updated profile' WHERE id = $1", [userId]);
    assert.equal((await db.query('SELECT auth_version FROM staff.users WHERE id = $1', [userId])).rows[0]!.auth_version, '1');
    await assert.rejects(db.query('UPDATE staff.users SET deleted_at = now() WHERE id = $1', [userId]), sqlState('23514'));
    await db.query("UPDATE staff.users SET status = 'disabled', deleted_at = now() WHERE id = $1", [userId]);
    assert.equal((await db.query('SELECT revoked_at IS NOT NULL AS revoked FROM staff.sessions WHERE id = $1', [sessionId])).rows[0]!.revoked, true);
  });

  it('resolves permissions from current group grants and memberships without cached role names', async () => {
    const userId = await createUser();
    const group = await db.query<{ id: string }>(
      'INSERT INTO staff.groups (code, name) VALUES ($1, $2) RETURNING id',
      [`test_${randomUUID().replaceAll('-', '')}`, 'Temporary test group'],
    );
    const groupId = group.rows[0]!.id;
    await db.query('INSERT INTO staff.user_groups (user_id, group_id) VALUES ($1, $2)', [userId, groupId]);
    assert.equal(await hasPermission(userId, 'staff.users.manage'), false);
    await db.query("INSERT INTO staff.group_permissions (group_id, permission_code) VALUES ($1, 'staff.users.manage')", [groupId]);
    assert.equal(await hasPermission(userId, 'staff.users.manage'), true);
    await db.query("DELETE FROM staff.group_permissions WHERE group_id = $1 AND permission_code = 'staff.users.manage'", [groupId]);
    assert.equal(await hasPermission(userId, 'staff.users.manage'), false);
    await db.query("INSERT INTO staff.group_permissions (group_id, permission_code) VALUES ($1, 'staff.users.manage')", [groupId]);
    await db.query('DELETE FROM staff.user_groups WHERE user_id = $1 AND group_id = $2', [userId, groupId]);
    assert.equal(await hasPermission(userId, 'staff.users.manage'), false);
    assert.equal(await hasPermission(userId, 'unknown.permission'), false);
  });

  it('keeps audit events append-only and preserves the employee referenced by history', async () => {
    const userId = await createUser();
    const event = await db.query<{ id: string }>(
      `INSERT INTO staff.audit_events (actor_user_id, event_code, outcome)
       VALUES ($1, 'test.event', 'success') RETURNING id`, [userId],
    );
    const id = event.rows[0]!.id;
    await assert.rejects(db.query("UPDATE staff.audit_events SET event_code = 'tampered' WHERE id = $1", [id]), sqlState('55000'));
    await assert.rejects(db.query('DELETE FROM staff.audit_events WHERE id = $1', [id]), sqlState('55000'));
    await assert.rejects(db.query('TRUNCATE staff.audit_events'), sqlState('55000'));
    await assert.rejects(db.query('DELETE FROM staff.users WHERE id = $1', [userId]), sqlState('23503'));
    assert.equal((await db.query('SELECT event_code FROM staff.audit_events WHERE id = $1', [id])).rows[0]!.event_code, 'test.event');
  });

  it('requires an audit session to belong to its stated actor', async () => {
    const first = await createUser();
    const second = await createUser();
    const sessionId = await createSession(first);
    await assert.rejects(db.query(
      `INSERT INTO staff.audit_events (actor_user_id, actor_session_id, event_code, outcome)
       VALUES ($1, $2, 'test.event', 'success')`, [second, sessionId],
    ), sqlState('23503'));
    await assert.rejects(db.query(
      `INSERT INTO staff.audit_events (actor_session_id, event_code, outcome)
       VALUES ($1, 'test.event', 'success')`, [sessionId],
    ), sqlState('23514'));
    await db.query(
      `INSERT INTO staff.audit_events (actor_user_id, actor_session_id, event_code, outcome)
       VALUES ($1, $2, 'test.event', 'success')`, [first, sessionId],
    );
  });

  it('conditional redemption SQL rejects expired, revoked, and previously used links', async () => {
    const userId = await createUser();
    const expiredHash = randomBytes(32);
    await db.query(
      `INSERT INTO staff.login_links (user_id, issued_by, token_hash, auth_version, created_at, expires_at)
       VALUES ($1, $1, $2, 1, now() - interval '20 minutes', now() - interval '10 minutes')`,
      [userId, expiredHash],
    );
    assert.equal(await consumeLink(db, expiredHash), null);
    const revoked = await createLink(userId);
    await db.query('UPDATE staff.login_links SET revoked_at = clock_timestamp() WHERE id = $1', [revoked.id]);
    assert.equal(await consumeLink(db, revoked.hash), null);
    const used = await createLink(userId);
    await db.query('UPDATE staff.login_links SET consumed_at = clock_timestamp() WHERE id = $1', [used.id]);
    assert.equal(await consumeLink(db, used.hash), null);
  });

  it('two concurrent transactions cannot exchange the same login link twice', async () => {
    const userId = await createUser();
    const link = await createLink(userId);
    const clients = [createClient(testDatabase), createClient(testDatabase)];
    for (const client of clients) extraClients.add(client);
    await Promise.all(clients.map((client) => client.connect()));
    const attempt = async (client: pg.Client): Promise<string | null> => {
      await client.query('BEGIN');
      try {
        const session = await consumeLink(client, link.hash);
        await client.query('COMMIT');
        return session;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    };
    try {
      const results = await Promise.all(clients.map(attempt));
      assert.equal(results.filter((value) => value !== null).length, 1);
      assert.equal((await db.query('SELECT id FROM staff.sessions WHERE login_link_id = $1', [link.id])).rowCount, 1);
    } finally {
      await Promise.all(clients.map(async (client) => {
        await client.end();
        extraClients.delete(client);
      }));
    }
  });
});
