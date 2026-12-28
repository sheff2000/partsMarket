import { z } from 'zod';
import { normalize } from './parser.js';

const integerBound = z.union([
  z.string().regex(/^(?:\d{1,14})?$/, 'Укажите целое неотрицательное число.'),
  z.number().int().min(0).max(99_999_999_999_999).transform(String),
]).default('');
const stockBound = z.union([
  z.string().regex(/^(?:\d{1,14}(?:\.\d{1,6})?)?$/, 'Укажите неотрицательный остаток.'),
  z.number().min(0).max(99_999_999_999_999).transform(String)
    .pipe(z.string().regex(/^\d{1,14}(?:\.\d{1,6})?$/)),
]).default('');
export const importChanges = ['untracked','new','missing','rejected','increased','decreased','unchanged','unknown'] as const;
export const presentChanges = ['new','increased','decreased','unchanged','unknown'] as const;

const stopWords = z.string().max(1000).default('').transform(value =>
  [...new Set(value.split(/\r\n?|\n/u).map(word => word.trim()).filter(Boolean))].join('\n'));

/** One filter definition for displayed rows and persisted bulk selections. */
export const rowFilterSchema = z.strictObject({
  brand: z.string().max(4096).default(''), category: z.string().max(4096).default(''),
  article: z.string().max(4096).default(''), name: z.string().max(200).default(''),
  stop_words: stopWords,
  active: z.enum(['all', 'true', 'false']).default('all'), eligible: z.enum(['true', 'false']).default('false'),
  link_state: z.enum(['all', 'linked', 'unlinked']).default('all'),
  price_min: integerBound, price_max: integerBound, stock_gt: stockBound,
  change: z.enum(['all', ...importChanges, 'zero']).default('all'),
}).superRefine((filters, context) => {
  if (filters.price_min !== '' && filters.price_max !== '' && Number(filters.price_min) > Number(filters.price_max)) {
    context.addIssue({ code: 'custom', path: ['price_max'], message: 'Цена до должна быть не меньше цены от.' });
  }
});
export type RowFilters = z.infer<typeof rowFilterSchema>;

export function rowConditions(sourceId: string, filters: RowFilters) {
  const values: unknown[] = [sourceId], conditions = ['d.source_id=$1'];
  for (const key of ['brand', 'category'] as const) if (filters[key]) {
    values.push(filters[key]); conditions.push(`d.${key}=$${values.length}`);
  }
  const escaped = (value: string) => value.replace(/[\\%_]/g, '\\$&');
  if (filters.article) {
    values.push(escaped(normalize(filters.article)) + '%');
    conditions.push(`d.article_search LIKE $${values.length} ESCAPE '\\'`);
  }
  for (const fragment of new Set(filters.name.split(/\s+/u).filter(Boolean))) {
    values.push(`%${escaped(fragment)}%`);
    conditions.push(`(d.data->>'name') COLLATE "und-x-icu" ILIKE $${values.length} ESCAPE '\\'`);
  }
  if (filters.active !== 'all') { values.push(filters.active === 'true'); conditions.push(`d.active=$${values.length}`); }
  if (filters.eligible === 'true') conditions.push(`d.active AND EXISTS(SELECT 1 FROM supply.source_state state WHERE state.id=d.source_id AND state.blocked_by IS NULL)`);
  if (filters.link_state !== 'all') conditions.push(`${filters.link_state === 'unlinked' ? 'NOT ' : ''}EXISTS(SELECT 1 FROM supply.part_links l WHERE l.draft_row_id=d.id)`);
  for (const [key, column, operator] of [
    ['price_min', 'purchase_price', '>='], ['price_max', 'purchase_price', '<='], ['stock_gt', 'stock', '>'],
  ] as const) {
    if (filters[key] !== '') {
      values.push(filters[key]); conditions.push(`d.${column}${operator}$${values.length}::numeric`);
    }
  }
  if (filters.change === 'zero') {
    values.push(presentChanges);
    conditions.push(`d.stock=0 AND d.import_change=ANY($${values.length}::text[])`);
  } else if (filters.change !== 'all') {
    values.push(filters.change); conditions.push(`d.import_change=$${values.length}`);
  }
  const baseWhere = conditions.join(' AND ');
  const stopConditions = [];
  for (const phrase of filters.stop_words.split('\n').filter(Boolean)) {
    values.push(`%${escaped(phrase)}%`);
    stopConditions.push(`COALESCE(d.data->>'name','') COLLATE "und-x-icu" NOT ILIKE $${values.length} ESCAPE '\\'`);
  }
  const stopWordsWhere = stopConditions.join(' AND ');
  return { values, baseWhere, stopWordsWhere, where: [...conditions, ...stopConditions].join(' AND ') };
}
