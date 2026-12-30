import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export type PartInput = { brand_id: string; name: string; number: string; variants?: string[] };
export class DuplicatePartNumberError extends Error {}

/** Read after locking catalog.parts so an editorial deferral cannot race the write. */
export async function isDeferred(c:pg.PoolClient,part:string) {
  return !!(await c.query('SELECT FROM catalog.part_deferrals WHERE part_id=$1 AND deferred_at IS NOT NULL',[part])).rowCount;
}

async function numberKeys(c: pg.PoolClient, numbers: string[]): Promise<string[]> {
  const result = await c.query<{ key: string }>(`SELECT catalog.strict_key(value) AS key
    FROM unnest($1::text[]) WITH ORDINALITY AS input(value,position) ORDER BY position`, [numbers]);
  const keys = result.rows.map(row => row.key);
  if (new Set(keys).size !== keys.length) throw new DuplicatePartNumberError();
  return keys;
}

/** Caller holds the brand lock and owns the enclosing transaction. */
export async function insertPart(c: pg.PoolClient, data: PartInput, author: string): Promise<string> {
  const variants = data.variants ?? [];
  await numberKeys(c, [data.number, ...variants]);
  const id = randomUUID(), numberId = randomUUID();
  await c.query('INSERT INTO catalog.parts(id,brand_id,name,primary_number_id,created_by) VALUES($1,$2,$3,$4,$5)',
    [id, data.brand_id, data.name, numberId, author]);
  await c.query('INSERT INTO catalog.part_numbers(id,part_id,brand_id,number) VALUES($1,$2,$3,$4)',
    [numberId, id, data.brand_id, data.number]);
  if (variants.length) await c.query(`INSERT INTO catalog.part_numbers(part_id,brand_id,number)
    SELECT $1,$2,value FROM unnest($3::text[]) AS input(value)`, [id, data.brand_id, variants]);
  return id;
}

/** Replace the complete number set atomically, without temporary/fake codes. */
export async function updatePart(c: pg.PoolClient, current: { id: string; brand_id: string; primary_number_id: string }, data: PartInput) {
  const variants = data.variants ?? [];
  const keys = await numberKeys(c, [data.number, ...variants]);
  const existing = (await c.query<{ id: string; number: string; strict_key: string; brand_id: string }>(
    'SELECT id,number,strict_key,brand_id FROM catalog.part_numbers WHERE part_id=$1 ORDER BY id FOR UPDATE', [current.id])).rows;
  const wanted = new Map(variants.map((number, i) => [keys[i + 1]!, number]));
  const retained = new Map(existing.filter(n => n.id !== current.primary_number_id
    && wanted.has(n.strict_key) && n.strict_key !== keys[0]).map(n => [n.strict_key, n]));
  const removed = existing.filter(n => n.id !== current.primary_number_id && !retained.has(n.strict_key)).map(n => n.id);
  // Free an alias that becomes primary before updating the permanent primary UUID.
  if (removed.length) await c.query('DELETE FROM catalog.part_numbers WHERE id=ANY($1::uuid[])', [removed]);
  await c.query('UPDATE catalog.parts SET brand_id=$2,name=$3 WHERE id=$1', [current.id, data.brand_id, data.name]);
  const primary = existing.find(n => n.id === current.primary_number_id)!;
  if (primary.number !== data.number || primary.brand_id !== data.brand_id) {
    await c.query('UPDATE catalog.part_numbers SET number=$2,brand_id=$3 WHERE id=$1',
      [current.primary_number_id, data.number, data.brand_id]);
  }
  for (const [key, number] of wanted) {
    const old = retained.get(key);
    if (!old) await c.query('INSERT INTO catalog.part_numbers(part_id,brand_id,number) VALUES($1,$2,$3)', [current.id, data.brand_id, number]);
    else if (old.number !== number || old.brand_id !== data.brand_id) await c.query(
      'UPDATE catalog.part_numbers SET number=$2,brand_id=$3 WHERE id=$1', [old.id, number, data.brand_id]);
  }
  return existing;
}
