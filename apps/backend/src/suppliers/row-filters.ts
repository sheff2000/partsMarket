import { z } from 'zod';
import { normalize } from './parser.js';

/** One filter definition for displayed rows and persisted bulk selections. */
export const rowFilterSchema = z.strictObject({
  brand: z.string().max(4096).default(''), category: z.string().max(4096).default(''),
  article: z.string().max(4096).default(''), name: z.string().max(200).default(''),
  active: z.enum(['all', 'true', 'false']).default('all'), eligible: z.enum(['true', 'false']).default('false'),
  link_state: z.enum(['all', 'linked', 'unlinked']).default('all'),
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
  return { values, where: conditions.join(' AND ') };
}
