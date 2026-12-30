import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import type pg from 'pg';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';

const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const previousMigrations = [
  '0001_staff_identity.sql', '0002_staff_permissions.sql', '0003_suppliers.sql',
  '0004_supplier_search_normalization.sql', '0005_supplier_workflow.sql',
];
// Deliberately fake: schema fixtures, never login credentials.
const fakeHash = '$argon2id$v=19$m=19456,t=2,p=1$ZmFrZXNhbHQxMjM0NTY3OA$ZmFrZWhhc2hmb3JzY2hlbWF0ZXN0c29ubHk';
let admin: pg.Client;
let db: pg.Client;
let created = false;
let connected = false;
let supplierId: string;
let sourceId: string;
let authorId: string;
let secondAuthorId: string;

type Part = {
  id: string; brand_id: string; name: string; primary_number_id: string; created_by: string;
  created_at: Date; updated_at: Date; revision: string;
};

const sqlState = (code: string) => (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code;

async function transaction<T>(client: pg.Client, action: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await action();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function brand(name = `Synthetic brand ${randomUUID()}`): Promise<string> {
  return (await db.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id', [name])).rows[0].id;
}

async function storedPart(id: string, client = db): Promise<Part> {
  return (await client.query<Part>('SELECT * FROM catalog.parts WHERE id=$1', [id])).rows[0]!;
}

async function part(brandId: string, number = '00123', name = 'Synthetic part', client = db): Promise<Part> {
  const id = randomUUID(), numberId = randomUUID();
  await transaction(client, async () => {
    await client.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
      VALUES($1,$2,$3,$4,$5)`, [id, brandId, name, numberId, authorId]);
    await client.query(`INSERT INTO catalog.part_numbers(id,part_id,brand_id,number)
      VALUES($1,$2,$3,$4)`, [numberId, id, brandId, number]);
  });
  return storedPart(id, client);
}

async function addNumber(row: Part, number: string): Promise<string> {
  return (await db.query(`INSERT INTO catalog.part_numbers(part_id,brand_id,number)
    VALUES($1,$2,$3) RETURNING id`, [row.id, row.brand_id, number])).rows[0].id;
}

async function changedAfter(id: string, before: string) {
  const result = await db.query('SELECT updated_at > $2::timestamptz AS changed FROM catalog.parts WHERE id=$1', [id, before]);
  assert.equal(result.rows[0].changed, true);
}

async function modificationTime(id: string): Promise<string> {
  return (await db.query('SELECT updated_at::text AS value FROM catalog.parts WHERE id=$1', [id])).rows[0].value;
}

async function supplySnapshot() {
  const tables = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname='supply' ORDER BY tablename`);
  const data: Record<string, unknown> = {};
  for (const { tablename } of tables.rows) {
    assert.match(tablename, /^[a-z_]+$/);
    data[tablename] = (await db.query(`SELECT to_jsonb(t) AS row FROM supply."${tablename}" t ORDER BY to_jsonb(t)::text`)).rows;
  }
  return {
    data,
    columns: (await db.query(`SELECT * FROM information_schema.columns WHERE table_schema='supply'
      ORDER BY table_name,ordinal_position`)).rows,
    constraints: (await db.query(`SELECT c.conname,pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
      WHERE n.nspname='supply' ORDER BY c.conname,c.conrelid`)).rows,
    indexes: (await db.query(`SELECT * FROM pg_indexes WHERE schemaname='supply' ORDER BY indexname`)).rows,
    views: (await db.query(`SELECT * FROM pg_views WHERE schemaname='supply' ORDER BY viewname`)).rows,
  };
}

describe('isolated catalog identities and number variants on an isolated PostgreSQL database', { concurrency: false }, () => {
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

    // Reconstruct the deployed 0001–0005 history to exercise an actual upgrade.
    await db.query(`CREATE TABLE public.partsmarket_migrations (
      name text PRIMARY KEY,
      checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    for (const name of previousMigrations) {
      const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
      await db.query(sql);
      await db.query('INSERT INTO public.partsmarket_migrations(name,checksum) VALUES($1,$2)',
        [name, createHash('sha256').update(sql).digest('hex')]);
    }
    for (const login of ['catalog_author', 'catalog_second_author']) {
      const result = await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
        VALUES($1,'Synthetic catalog author',$2) RETURNING id`, [login, fakeHash]);
      if (login === 'catalog_author') authorId = result.rows[0].id;
      else secondAuthorId = result.rows[0].id;
    }
    supplierId = (await db.query("INSERT INTO supply.suppliers(name) VALUES('Synthetic supplier') RETURNING id")).rows[0].id;
    sourceId = (await db.query(`INSERT INTO supply.sources(supplier_id,name,identity_mode)
      VALUES($1,'Synthetic source','composite') RETURNING id`, [supplierId])).rows[0].id;
  });

  after(async () => {
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });

  it('upgrades the base catalog without changing supply, then applies integration separately', async () => {
    const before = await supplySnapshot();
    const name = '0006_catalog_parts.sql';
    const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
    await transaction(db, async () => {
      await db.query(sql);
      await db.query('INSERT INTO public.partsmarket_migrations(name,checksum) VALUES($1,$2)',
        [name, createHash('sha256').update(sql).digest('hex')]);
    });
    assert.deepEqual(await supplySnapshot(), before);
    assert.deepEqual(await applyMigrations(db), ['0007_supplier_part_links.sql', '0008_taxonomy.sql', '0009_part_content.sql', '0010_ai_research.sql', '0011_research_workflow.sql', '0012_resume_drafts.sql', '0013_supplier_stock_reset.sql', '0014_specification_research.sql', '0015_part_specifications.sql', '0016_part_media.sql', '0017_research_drafts.sql', '0018_vehicle_fitment.sql', '0019_part_relations.sql', '0020_card_preview.sql', '0021_media_files.sql', '0022_gallery_and_location.sql', '0023_media_review.sql', '0024_exchange_rate.sql', '0025_original_part.sql', '0026_identification_parameters.sql', '0027_vehicle_directory.sql', '0028_vehicle_vocabulary.sql', '0029_vehicle_model_years.sql', '0030_fitment_rechecks.sql', '0031_category_merges.sql', '0032_fitment_conflicts.sql', '0033_card_translations.sql', '0034_annual_vehicles.sql', '0035_fitment_references.sql', '0036_codex_drafts.sql', '0037_codex_card_blocks.sql', '0038_research_daily_limit.sql', '0039_storefront_settings.sql', '0040_specification_history.sql', '0041_specification_actions.sql', '0042_specification_terms.sql','0043_specification_rematch.sql','0044_fitment_automation.sql','0045_fitment_guidance.sql','0046_taxonomy_automation.sql','0047_relation_automation.sql','0048_text_automation.sql','0049_type_templates.sql','0050_supplier_import_changes.sql','0051_taxonomy_snapshots.sql','0052_rubric_draft.sql','0053_snapshot_continuation.sql','0054_rubric_updates.sql','0055_rubric_update_edits.sql','0056_snapshot_deletion.sql','0057_classification_refinement.sql','0058_category_publication.sql','0059_specification_directory.sql','0060_specification_deletion.sql','0061_specification_automation.sql','0062_specification_proposal_ignores.sql','0063_relations_scope.sql','0064_part_deferrals.sql','0065_research_copies.sql','0066_copy_query_plans.sql','0067_relation_replacement_direction.sql','0068_deferred_queue_scope.sql']);
    assert.deepEqual(await applyMigrations(db), []);
  });

  it('keeps catalog identity and deferral independent of supplier tables', async () => {
    const tables = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='catalog' ORDER BY tablename")).rows;
    assert.deepEqual(tables, [{ tablename: 'brands' }, { tablename: 'part_deferrals' }, { tablename: 'part_numbers' }, { tablename: 'parts' }]);
    const columns = (await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='catalog' AND table_name='parts' ORDER BY column_name")).rows.map(r => r.column_name);
    assert.deepEqual(columns, ['brand_id', 'created_at', 'created_by', 'id', 'name', 'primary_number_id', 'revision', 'updated_at']);
    const references = await db.query(`SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace
      JOIN pg_class referenced ON referenced.oid=c.confrelid JOIN pg_namespace target ON target.oid=referenced.relnamespace
      WHERE n.nspname='catalog' AND target.nspname='supply'`);
    assert.equal(references.rowCount, 0);
    assert.equal((await db.query("SELECT to_regclass('supply.part_links') AS links")).rows[0].links, 'supply.part_links');
  });

  it('preserves canonical brand spelling and rejects strict duplicate names on insert and update', async () => {
    const name = `  Synthetic-${randomUUID()} `;
    const first = await brand(name);
    assert.equal((await db.query('SELECT name FROM catalog.brands WHERE id=$1', [first])).rows[0].name, name);
    await assert.rejects(brand(`\t${name.toUpperCase().trim()}\r\n\f\v`), sqlState('23505'));
    const second = await brand();
    await assert.rejects(db.query('UPDATE catalog.brands SET name=$1 WHERE id=$2', [name.toLowerCase(), second]), sqlState('23505'));
    await brand(name.trim().replace('-', ' '));
    const unicodeName = `É${randomUUID()}`;
    await brand(unicodeName);
    await assert.rejects(brand(unicodeName.toLowerCase()), sqlState('23505'));
  });

  it('renames a referenced brand without rewriting the independent part or its numbers', async () => {
    const brandId = await brand(), row = await part(brandId);
    await addNumber(row, 'EXTRA');
    const before = await storedPart(row.id);
    const numbers = (await db.query('SELECT * FROM catalog.part_numbers WHERE part_id=$1 ORDER BY id', [row.id])).rows;
    await db.query('UPDATE catalog.brands SET name=$1 WHERE id=$2', [`Renamed ${randomUUID()}`, brandId]);
    assert.deepEqual(await storedPart(row.id), before);
    assert.deepEqual((await db.query('SELECT * FROM catalog.part_numbers WHERE part_id=$1 ORDER BY id', [row.id])).rows, numbers);
  });

  it('creates one primary number, original values, server timestamps and an author', async () => {
    const brandId = await brand();
    const raw = ' \t00Ab-12\r\n';
    const row = await part(brandId, raw, ' Original part name ');
    assert.match(row.id, /^[0-9a-f-]{36}$/);
    assert.equal(row.name, ' Original part name ');
    assert.equal(row.created_by, authorId);
    assert.ok(row.created_at instanceof Date && row.updated_at >= row.created_at);
    const numbers = await db.query('SELECT * FROM catalog.part_numbers WHERE part_id=$1', [row.id]);
    assert.equal(numbers.rowCount, 1);
    assert.equal(numbers.rows[0].id, row.primary_number_id);
    assert.equal(numbers.rows[0].number, raw);
    assert.equal(numbers.rows[0].strict_key, '00ab-12');
    assert.equal(numbers.rows[0].search_key, '00ab12');
    assert.equal(numbers.rows[0].brand_id, brandId);
    assert.equal('article' in row, false);
    assert.equal('is_primary' in numbers.rows[0], false);
  });

  it('requires a primary number at commit and rolls back an incomplete creation', async () => {
    const id = randomUUID(), brandId = await brand();
    await assert.rejects(transaction(db, async () => {
      await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by)
        VALUES($1,$2,'Incomplete',$3,$4)`, [id, brandId, randomUUID(), authorId]);
      assert.equal((await db.query('SELECT id FROM catalog.parts WHERE id=$1', [id])).rowCount, 1);
    }), sqlState('23503'));
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE id=$1', [id])).rowCount, 0);
  });

  it('overwrites supplied creation timestamps on the server', async () => {
    const id = randomUUID(), numberId = randomUUID(), brandId = await brand();
    await transaction(db, async () => {
      await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by,
        created_at,updated_at)
        VALUES($1,$2,'Server timestamps',$3,$4,'2000-01-01','2001-01-01')`,
      [id, brandId, numberId, authorId]);
      await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',
        [numberId, id, brandId, 'SERVER-TIME']);
    });
    const result = await db.query(`SELECT created_at > '2020-01-01'::timestamptz
      AND created_at <= clock_timestamp() AND updated_at >= created_at AS server_time FROM catalog.parts WHERE id=$1`, [id]);
    assert.deepEqual(result.rows, [{ server_time: true }]);
  });

  it('rejects another part primary number and deletion of the last primary at commit', async () => {
    const brandId = await brand(), first = await part(brandId, 'FIRST'), second = await part(brandId, 'SECOND');
    const before = await storedPart(first.id);
    await assert.rejects(transaction(db, async () => {
      await db.query('UPDATE catalog.parts SET primary_number_id=$1 WHERE id=$2', [second.primary_number_id, first.id]);
    }), sqlState('23503'));
    await assert.rejects(transaction(db, async () => {
      await db.query('DELETE FROM catalog.part_numbers WHERE id=$1', [first.primary_number_id]);
    }), sqlState('23503'));
    assert.deepEqual(await storedPart(first.id), before);
  });

  it('shares one strict uniqueness rule across primary numbers and variants', async () => {
    const brandId = await brand(), first = await part(brandId, '00Ab-12'), second = await part(brandId, 'SECOND');
    await assert.rejects(part(brandId, ' \t00aB-12\n\r\f\v'), sqlState('23505'));
    await assert.rejects(addNumber(second, '00AB-12'), sqlState('23505'));
    await addNumber(first, '00AB12');
    await assert.rejects(part(brandId, '00ab12'), sqlState('23505'));
    await assert.rejects(addNumber(first, '00ab12'), sqlState('23505'));
    await assert.rejects(db.query('UPDATE catalog.part_numbers SET number=$1 WHERE id=$2', ['00AB-12', second.primary_number_id]), sqlState('23505'));
    assert.equal((await db.query('SELECT number FROM catalog.part_numbers WHERE id=$1', [second.primary_number_id])).rows[0].number, 'SECOND');
  });

  it('allows the same number across brands while retaining separators, zeros and distinct Unicode spellings', async () => {
    const first = await brand(), second = await brand();
    await part(first, '00123');
    await part(second, '00123');
    for (const number of ['123', '00-123', '00/123', '00.123', '00 123', '00  123', 'O0123', 'I0123', 'É1', 'E\u03011', 'ß1', 'ss1']) {
      await part(first, number);
    }
    await assert.rejects(part(first, 'é1'), sqlState('23505'));
    assert.equal((await db.query('SELECT strict_key FROM catalog.part_numbers WHERE brand_id=$1 AND number=$2', [first, 'É1'])).rows[0].strict_key, 'é1');
    const keys = await db.query(`SELECT strict_key,search_key FROM catalog.part_numbers
      WHERE brand_id=$1 AND strict_key IN ('00-123','00 123','00/123') ORDER BY strict_key`, [first]);
    assert.equal(keys.rows.find(r => r.strict_key === '00-123')?.search_key, '00123');
    assert.equal(keys.rows.find(r => r.strict_key === '00 123')?.search_key, '00123');
    assert.equal(keys.rows.find(r => r.strict_key === '00/123')?.search_key, '00/123');
    // Search-key collisions produce candidates; they never claim unique identity.
    assert.ok((await db.query('SELECT id FROM catalog.part_numbers WHERE brand_id=$1 AND search_key=$2', [first, '00123'])).rowCount! > 1);
  });

  it('derives search keys by removing only hyphens and ASCII whitespace and rejects manually supplied generated keys', async () => {
    const row = await part(await brand(), ' \t00-A B\tC\nD\rE\fF\vG/1.2\u00a0 ');
    const number = (await db.query('SELECT strict_key,search_key FROM catalog.part_numbers WHERE id=$1', [row.primary_number_id])).rows[0];
    assert.equal(number.strict_key, '00-a b\tc\nd\re\ff\vg/1.2\u00a0');
    assert.equal(number.search_key, '00abcdefg/1.2\u00a0');
    await assert.rejects(db.query('UPDATE catalog.part_numbers SET strict_key=$1 WHERE id=$2', ['forged', row.primary_number_id]));
    await assert.rejects(db.query('UPDATE catalog.part_numbers SET search_key=$1 WHERE id=$2', ['forged', row.primary_number_id]));
  });

  it('requires nonblank names and numbers and nonnull identity and author fields', async () => {
    const brandId = await brand();
    for (const value of [null, '', ' \t\r\n\f\v']) {
      const code = value === null ? '23502' : '23514';
      await assert.rejects(db.query('INSERT INTO catalog.brands(name) VALUES($1)', [value]), sqlState(code));
      await assert.rejects(part(brandId, 'VALID', value as string), sqlState(code));
      await assert.rejects(part(brandId, value as string), sqlState(code));
    }
    for (const [brandValue, numberValue, authorValue] of [[null, randomUUID(), authorId], [brandId, null, authorId], [brandId, randomUUID(), null]]) {
      await assert.rejects(db.query(`INSERT INTO catalog.parts(brand_id,name,primary_number_id,created_by)
        VALUES($1,'Missing required field',$2,$3)`, [brandValue, numberValue, authorValue]), sqlState('23502'));
    }
  });

  it('enforces creator and brand references and keeps number brands consistent with their owning parts', async () => {
    await assert.rejects(part(randomUUID()), sqlState('23503'));
    const row = await part(await brand()), otherBrand = await brand();
    await assert.rejects(transaction(db, async () => {
      await db.query(`INSERT INTO catalog.parts(brand_id,name,primary_number_id,created_by)
        VALUES($1,'Missing author',$2,$3)`, [row.brand_id, randomUUID(), randomUUID()]);
    }), sqlState('23503'));
    await assert.rejects(db.query('DELETE FROM staff.users WHERE id=$1', [authorId]), sqlState('23503'));
    await assert.rejects(db.query('DELETE FROM catalog.brands WHERE id=$1', [row.brand_id]), sqlState('23503'));
    await assert.rejects(db.query('UPDATE catalog.brands SET id=$1 WHERE id=$2', [randomUUID(), row.brand_id]), sqlState('55000'));
    await assert.rejects(transaction(db, async () => {
      await db.query('INSERT INTO catalog.part_numbers(part_id,brand_id,number) VALUES($1,$2,$3)', [row.id, otherBrand, 'WRONG-BRAND']);
    }), sqlState('23503'));
    await assert.rejects(transaction(db, async () => {
      await db.query('UPDATE catalog.parts SET brand_id=$1 WHERE id=$2', [otherBrand, row.id]);
    }), sqlState('23503'));
    await db.query('DELETE FROM catalog.brands WHERE id=$1', [await brand()]);
  });

  it('keeps creation identity immutable and stamps every part update on the server', async () => {
    const row = await part(await brand());
    for (const [column, value] of [['id', randomUUID()], ['created_by', secondAuthorId], ['created_at', '2000-01-01T00:00:00Z']]) {
      await assert.rejects(db.query(`UPDATE catalog.parts SET ${column}=$1 WHERE id=$2`, [value, row.id]), sqlState('55000'));
    }
    const before = await modificationTime(row.id);
    await db.query("UPDATE catalog.parts SET name='Revised name',updated_at='2000-01-01T00:00:00Z' WHERE id=$1", [row.id]);
    const revised = await storedPart(row.id);
    assert.equal(revised.name, 'Revised name');
    assert.equal(revised.created_by, authorId);
    assert.deepEqual(revised.created_at, row.created_at);
    await changedAfter(row.id, before);
    const numberId = await addNumber(revised, 'EXTRA');
    const other = await part(row.brand_id, 'OTHER');
    await assert.rejects(db.query('UPDATE catalog.part_numbers SET id=$1 WHERE id=$2', [randomUUID(), numberId]), sqlState('55000'));
    await assert.rejects(db.query('UPDATE catalog.part_numbers SET part_id=$1 WHERE id=$2', [other.id, numberId]), sqlState('55000'));
  });

  it('controls brand and part revisions on the server and advances part revisions for number changes', async () => {
    const brandId = randomUUID(), partId = randomUUID(), numberId = randomUUID();
    const b = (await db.query('INSERT INTO catalog.brands(id,name,revision) VALUES($1,$2,999) RETURNING revision',
      [brandId, `Revision brand ${randomUUID()}`])).rows[0];
    assert.equal(b.revision, '1');
    const changedBrand = (await db.query('UPDATE catalog.brands SET revision=999 WHERE id=$1 RETURNING revision', [brandId])).rows[0];
    assert.equal(changedBrand.revision, '2');
    await transaction(db, async () => {
      const inserted = (await db.query(`INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by,revision)
        VALUES($1,$2,'Revision part',$3,$4,999) RETURNING revision`, [partId, brandId, numberId, authorId])).rows[0];
      assert.equal(inserted.revision, '1');
      await db.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',
        [numberId, partId, brandId, 'REVISION-MAIN']);
    });
    let current = await storedPart(partId);
    assert.equal(current.revision, '2');
    await db.query('UPDATE catalog.parts SET revision=999 WHERE id=$1', [partId]);
    let next = await storedPart(partId);
    assert.equal(BigInt(next.revision), BigInt(current.revision) + 1n);
    current = next;
    const alias = await addNumber(current, 'REVISION-ALIAS');
    next = await storedPart(partId);
    assert.equal(BigInt(next.revision), BigInt(current.revision) + 1n);
    current = next;
    await db.query('UPDATE catalog.part_numbers SET number=$1 WHERE id=$2', ['REVISION-ALIAS-EDIT', alias]);
    next = await storedPart(partId);
    assert.ok(BigInt(next.revision) > BigInt(current.revision));
    current = next;
    await db.query('DELETE FROM catalog.part_numbers WHERE id=$1', [alias]);
    assert.ok(BigInt((await storedPart(partId)).revision) > BigInt(current.revision));
  });

  it('bounds indexed names and numbers in the database as well as at the HTTP boundary', async () => {
    const brandId = await brand('B'.repeat(200));
    await assert.rejects(brand('B'.repeat(201)), sqlState('23514'));
    await part(brandId, 'N'.repeat(200), 'T'.repeat(500));
    await assert.rejects(part(brandId, 'OTHER', 'T'.repeat(501)), sqlState('23514'));
    await assert.rejects(part(brandId, 'N'.repeat(201)), sqlState('23514'));
  });

  it('touches parent time and revision on variant insert, edit and deletion', async () => {
    const row = await part(await brand());
    let before = await modificationTime(row.id);
    const numberId = await addNumber(row, 'VARIANT-1');
    await changedAfter(row.id, before);
    before = await modificationTime(row.id);
    await db.query('UPDATE catalog.part_numbers SET number=$1 WHERE id=$2', ['VARIANT-2', numberId]);
    await changedAfter(row.id, before);
    before = await modificationTime(row.id);
    await db.query('DELETE FROM catalog.part_numbers WHERE id=$1', [numberId]);
    await changedAfter(row.id, before);
  });

  it('allows coordinated brand correction and rolls back conflicting corrections', async () => {
    const firstBrand = await brand(), secondBrand = await brand();
    const row = await part(firstBrand, 'MAIN');
    await addNumber(row, 'ALIAS');
    await transaction(db, async () => {
      await db.query('UPDATE catalog.parts SET brand_id=$1 WHERE id=$2', [secondBrand, row.id]);
      await db.query('UPDATE catalog.part_numbers SET brand_id=$1 WHERE part_id=$2', [secondBrand, row.id]);
    });
    const changed = await storedPart(row.id);
    assert.equal(changed.brand_id, secondBrand);
    assert.deepEqual((await db.query('SELECT DISTINCT brand_id FROM catalog.part_numbers WHERE part_id=$1', [row.id])).rows, [{ brand_id: secondBrand }]);
    const conflictBrand = await brand();
    await part(conflictBrand, 'ALIAS');
    const before = await storedPart(row.id);
    await assert.rejects(transaction(db, async () => {
      await db.query('UPDATE catalog.parts SET brand_id=$1 WHERE id=$2', [conflictBrand, row.id]);
      await db.query('UPDATE catalog.part_numbers SET brand_id=$1 WHERE part_id=$2', [conflictBrand, row.id]);
    }), sqlState('23505'));
    assert.deepEqual(await storedPart(row.id), before);
    assert.deepEqual((await db.query('SELECT DISTINCT brand_id FROM catalog.part_numbers WHERE part_id=$1', [row.id])).rows, [{ brand_id: secondBrand }]);
  });

  it('enforces strict uniqueness for concurrent independent writers and rolls back the losing part', async () => {
    const brandId = await brand();
    const other = createClient(database);
    try {
      await other.connect();
      const results = await Promise.allSettled([db, other].map((client, i) =>
        part(brandId, i === 0 ? '00RACE-1' : ' 00race-1 ', 'Concurrent part', client)));
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
      const failure = results.find(r => r.status === 'rejected');
      assert.ok(failure?.status === 'rejected' && sqlState('23505')(failure.reason));
      assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [brandId])).rowCount, 1);
      assert.equal((await db.query('SELECT id FROM catalog.part_numbers WHERE brand_id=$1', [brandId])).rowCount, 1);
    } finally {
      await other.end();
    }
  });

  it('keeps the independent part, author and numbers after deleting the supplier source', async () => {
    const row = await part(await brand(), 'INDEPENDENT');
    await addNumber(row, 'INDEPENDENT-ALIAS');
    const before = await storedPart(row.id);
    const numbers = (await db.query('SELECT * FROM catalog.part_numbers WHERE part_id=$1 ORDER BY id', [row.id])).rows;
    await db.query('DELETE FROM supply.sources WHERE id=$1', [sourceId]);
    await db.query('DELETE FROM supply.suppliers WHERE id=$1', [supplierId]);
    assert.deepEqual(await storedPart(row.id), before);
    assert.deepEqual((await db.query('SELECT * FROM catalog.part_numbers WHERE part_id=$1 ORDER BY id', [row.id])).rows, numbers);
    await db.query("UPDATE catalog.parts SET name='Renamed independent part' WHERE id=$1", [row.id]);
    assert.equal((await storedPart(row.id)).id, row.id);
    assert.equal((await storedPart(row.id)).created_by, authorId);
  });
});
