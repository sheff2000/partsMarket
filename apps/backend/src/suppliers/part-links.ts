import type pg from 'pg';
import { insertPart } from '../catalog/store.js';

export type RowSnapshot = { brand: string | null; article: string | null; article_with_separators: string | null; name: string | null };
export type LinkOutcome = 'linked' | 'created' | 'already_linked' | 'not_found' | 'unknown_brand' | 'conflict' | 'candidate' | 'changed' | 'unavailable' | 'invalid';
export type LinkResult = { outcome: LinkOutcome; part_id?: string; reason?: string };
type Row = Record<string, any>;
type PartSummary = { id: string; name: string; brand_id: string; brand_name: string; number: string };

export function rowSnapshot(row: { data: Record<string, unknown> }): RowSnapshot {
  const value = (key: string) => typeof row.data[key] === 'string' ? row.data[key] as string : null;
  return { brand: value('brand'), article: value('article'), article_with_separators: value('article_with_separators'), name: value('name') };
}

function sameSnapshot(a: RowSnapshot, b: RowSnapshot): boolean {
  return a.brand === b.brand && a.article === b.article && a.article_with_separators === b.article_with_separators && a.name === b.name;
}

async function audit(c: pg.PoolClient, author: string, event: string, resource: string, id: string, details: Record<string, unknown>) {
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success',$3,$4,$5)`, [author, event, resource, id, details]);
}

async function numberKeys(c: pg.PoolClient, expected: RowSnapshot): Promise<{ raw: string; strict: string; search: string }[]> {
  return (await c.query(`SELECT value AS raw,catalog.strict_key(value) AS strict,
    translate(catalog.strict_key(value),E'- \\t\\n\\r\\f\\013','') AS search
    FROM unnest($1::text[]) value WHERE value IS NOT NULL AND length(catalog.strict_key(value))>0`,
  [[expected.article, expected.article_with_separators]])).rows;
}

async function matching(c: pg.PoolClient, brandId: string, expected: RowSnapshot) {
  const keys = await numberKeys(c, expected);
  const exact = (await c.query<PartSummary>(`SELECT DISTINCT p.id,p.name,p.brand_id,b.name AS brand_name,n.number
    FROM catalog.part_numbers matched JOIN catalog.parts p ON p.id=matched.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE matched.brand_id=$1 AND matched.strict_key=ANY($2::text[]) ORDER BY p.id LIMIT 3`,
  [brandId, keys.map(k => k.strict)])).rows;
  const candidates = exact.length ? [] : (await c.query<PartSummary>(`SELECT DISTINCT p.id,p.name,p.brand_id,b.name AS brand_name,n.number
    FROM catalog.part_numbers matched JOIN catalog.parts p ON p.id=matched.part_id
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE matched.brand_id=$1 AND matched.search_key=ANY($2::text[]) ORDER BY p.id LIMIT 20`,
  [brandId, keys.map(k => k.search).filter(Boolean)])).rows;
  return { keys, exact, candidates };
}

export async function inspectRow(c: pg.PoolClient, rowId: string) {
  const row: Row | undefined = (await c.query(`SELECT d.*,s.supplier_id,s.warehouse_id,
    d.active AND state.blocked_by IS NULL AS eligible FROM supply.draft_rows d
    JOIN supply.sources s ON s.id=d.source_id JOIN supply.source_state state ON state.id=s.id WHERE d.id=$1`, [rowId])).rows[0];
  if (!row) return null;
  const expected = rowSnapshot(row as { data: Record<string, unknown> });
  const brand = (await c.query(`SELECT id,name,revision FROM catalog.brands
    WHERE (catalog.strict_key(name) COLLATE "C")=(catalog.strict_key($1) COLLATE "C")`, [expected.brand])).rows[0] ?? null;
  const matches = brand ? await matching(c, brand.id, expected) : null;
  const link = (await c.query(`SELECT l.*,p.name AS part_name,b.name AS brand_name,n.number
    FROM supply.part_links l JOIN catalog.parts p ON p.id=l.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE l.draft_row_id=$1`, [rowId])).rows[0] ?? null;
  return { row, expected, brand, exact_parts: matches?.exact ?? [], candidates: matches?.candidates ?? [], link };
}

async function lockRow(c: pg.PoolClient, rowId: string): Promise<Row | null> {
  const hint = (await c.query('SELECT source_id FROM supply.draft_rows WHERE id=$1', [rowId])).rows[0];
  if (!hint) return null;
  const source = (await c.query('SELECT * FROM supply.sources WHERE id=$1 FOR SHARE', [hint.source_id])).rows[0];
  if (!source) return null;
  await c.query('SELECT id FROM supply.suppliers WHERE id=$1 FOR SHARE', [source.supplier_id]);
  if (source.warehouse_id) await c.query('SELECT id FROM supply.warehouses WHERE id=$1 FOR SHARE', [source.warehouse_id]);
  return (await c.query('SELECT * FROM supply.draft_rows WHERE id=$1 FOR UPDATE', [rowId])).rows[0] ?? null;
}

/** The caller owns the transaction and retries bounded serialization/unique conflicts. */
export async function processRow(c: pg.PoolClient, rowId: string, actorId: string, options: {
  mode: 'link' | 'create'; expected?: RowSnapshot; partId?: string; brandId?: string;
}): Promise<LinkResult> {
  const row = await lockRow(c, rowId);
  if (!row) return { outcome: 'changed', reason: 'Строка удалена.' };
  const expected = rowSnapshot(row as { data: Record<string, unknown> });
  if (options.expected && !sameSnapshot(expected, options.expected)) return { outcome: 'changed', reason: 'Данные строки изменились после выбора.' };
  const old = (await c.query('SELECT part_id FROM supply.part_links WHERE draft_row_id=$1', [rowId])).rows[0];
  if (old) {
    if (options.partId && old.part_id !== options.partId) return { outcome: 'conflict', part_id: old.part_id, reason: 'Строка уже связана с другой деталью. Сначала снимите связь.' };
    return { outcome: 'already_linked', part_id: old.part_id };
  }
  const available = (await c.query('SELECT blocked_by FROM supply.source_state WHERE id=$1', [row.source_id])).rows[0];
  if (!row.active || !available || available.blocked_by !== null) return { outcome: 'unavailable', reason: 'Строка или прайс недоступны для обработки.' };

  let selected: string | undefined = options.partId;
  let created = false;
  if (selected) {
    const hint = (await c.query('SELECT brand_id FROM catalog.parts WHERE id=$1', [selected])).rows[0];
    if (!hint) return { outcome: 'invalid', reason: 'Выбранная деталь не найдена.' };
    await c.query('SELECT id FROM catalog.brands WHERE id=$1 FOR SHARE', [hint.brand_id]);
    const part = (await c.query('SELECT id,brand_id FROM catalog.parts WHERE id=$1 FOR SHARE', [selected])).rows[0];
    if (!part || part.brand_id !== hint.brand_id) return { outcome: 'changed', reason: 'Бренд выбранной детали изменился.' };
  } else {
    const brand = options.brandId
      ? (await c.query('SELECT id FROM catalog.brands WHERE id=$1 FOR SHARE', [options.brandId])).rows[0]
      : (await c.query(`SELECT id FROM catalog.brands WHERE (catalog.strict_key(name) COLLATE "C")=
          (catalog.strict_key($1) COLLATE "C") FOR SHARE`, [expected.brand])).rows[0];
    if (!brand) return { outcome: 'unknown_brand', reason: 'Бренд не найден в справочнике каталога.' };
    const matches = await matching(c, brand.id, expected);
    if (matches.exact.length > 1) return { outcome: 'conflict', reason: 'Коды строки указывают на разные детали.' };
    if (matches.exact.length === 1) {
      selected = matches.exact[0]!.id;
      // A concurrent catalog edit may have committed while this lock waited.
      await c.query('SELECT id FROM catalog.parts WHERE id=$1 FOR SHARE', [selected]);
      const rechecked = await matching(c, brand.id, expected);
      if (rechecked.exact.length !== 1 || rechecked.exact[0]!.id !== selected) return { outcome: 'changed', reason: 'Номера каталога изменились во время сопоставления.' };
    } else {
      if (matches.candidates.length) return { outcome: 'candidate', reason: 'Найдены похожие номера: требуется выбор детали вручную.' };
      if (options.mode === 'link') return { outcome: 'not_found', reason: 'Точное совпадение не найдено.' };
      if (!expected.name || !/[^ \t\n\r\f\v]/.test(expected.name) || !expected.article || expected.name.length > 500 || expected.article.length > 200
        || (expected.article_with_separators?.length ?? 0) > 200
        || !matches.keys.some(k => k.raw === expected.article && k.strict.length)) {
        return { outcome: 'invalid', reason: 'Для создания нужны название до 500 символов и основной код до 200 символов.' };
      }
      const main = matches.keys.find(k => k.raw === expected.article)!;
      const variants = [...new Map(matches.keys.filter(k => k.strict !== main.strict).map(k => [k.strict, k.raw])).values()];
      selected = await insertPart(c, { brand_id: brand.id, name: expected.name, number: expected.article, variants }, actorId);
      created = true;
      await audit(c, actorId, 'catalog.part.created', 'catalog.parts', selected, { source_id: row.source_id, draft_row_id: rowId });
    }
  }
  const method = created ? 'created' : options.partId ? 'manual' : 'automatic';
  await c.query('INSERT INTO supply.part_links(draft_row_id,part_id,method,created_by,basis) VALUES($1,$2,$3,$4,$5)',
    [rowId, selected, method, actorId, expected]);
  await audit(c, actorId, 'supply.part_link.created', 'supply.draft_rows', rowId,
    { part_id: selected, source_id: row.source_id, method, basis: expected });
  return { outcome: created ? 'created' : 'linked', part_id: selected };
}

export async function removeLink(c: pg.PoolClient, rowId: string, actorId: string, expected: RowSnapshot, partId: string): Promise<LinkResult> {
  const row = await lockRow(c, rowId);
  if (!row || !sameSnapshot(rowSnapshot(row as { data: Record<string, unknown> }), expected)) return { outcome: 'changed', reason: 'Данные строки изменились.' };
  const link = (await c.query('SELECT part_id FROM supply.part_links WHERE draft_row_id=$1', [rowId])).rows[0];
  if (!link) return { outcome: 'not_found', reason: 'Связь уже отсутствует.' };
  if (link.part_id !== partId) return { outcome: 'conflict', reason: 'Связь изменена другим действием.' };
  await c.query("SELECT set_config('partsmarket.unlink_reason','manual',true)");
  await c.query('DELETE FROM supply.part_links WHERE draft_row_id=$1', [rowId]);
  await audit(c, actorId, 'supply.part_link.unlinked', 'supply.draft_rows', rowId, { part_id: partId });
  await c.query("SELECT set_config('partsmarket.unlink_reason','',true)");
  return { outcome: 'linked', part_id: partId, reason: 'Связь снята.' };
}
