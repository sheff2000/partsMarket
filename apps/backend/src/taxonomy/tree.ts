import { createHash } from 'node:crypto';
import type pg from 'pg';

export type Category = {
  id: string; parent_id: string | null; name: string; name_key: string; names: string[];
  path: string; depth: number; revision: string; description: string; sort_order: number;
  unpublished: boolean; effectively_unpublished: boolean; classification_revision: string;
};

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export async function categoryTree(c: pg.PoolClient|pg.Pool) {
  return (await c.query<Category>(`WITH RECURSIVE tree AS (
    SELECT c.*, ARRAY[c.name] AS names,c.unpublished AS effectively_unpublished
    FROM taxonomy.categories c WHERE parent_id IS NULL
    UNION ALL
    SELECT c.*, t.names || c.name,c.unpublished OR t.effectively_unpublished
    FROM taxonomy.categories c JOIN tree t ON t.id=c.parent_id
  ) SEARCH DEPTH FIRST BY sort_order, name, id SET ordering
  SELECT id,parent_id,name,catalog.strict_key(name) AS name_key,description,sort_order,names,
    array_to_string(names,' / ') AS path,cardinality(names)-1 AS depth,revision,unpublished,effectively_unpublished,classification_revision
    FROM tree ORDER BY ordering`)).rows;
}
