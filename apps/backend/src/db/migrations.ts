import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const migrationsDirectory = fileURLToPath(new URL('../../migrations/', import.meta.url));

export async function applyMigrations(client: pg.Client): Promise<string[]> {
  const files = (await readdir(migrationsDirectory))
    .filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file))
    .sort();
  const migrations = await Promise.all(files.map(async (name) => {
    const sql = await readFile(`${migrationsDirectory}/${name}`, 'utf8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
  const appliedNow: string[] = [];

  await client.query('SELECT pg_advisory_lock(742001, 1)');
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.partsmarket_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const result = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM public.partsmarket_migrations ORDER BY name',
    );
    for (const [index, applied] of result.rows.entries()) {
      const source = migrations[index];
      if (!source || source.name !== applied.name || source.checksum !== applied.checksum) {
        throw new Error(`Migration history differs from source: ${applied.name}. Add a new migration instead of editing applied files.`);
      }
    }

    for (const migration of migrations.slice(result.rows.length)) {
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO public.partsmarket_migrations (name, checksum) VALUES ($1, $2)',
          [migration.name, migration.checksum],
        );
        await client.query('COMMIT');
        appliedNow.push(migration.name);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(742001, 1)');
  }
  return appliedNow;
}
