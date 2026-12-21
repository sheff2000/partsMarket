import type pg from 'pg';
import type { Fail } from '../catalog/routes.js';
import { categoryTree, fingerprint, type Category } from './tree.js';

// Both preview and commit build the same plan under the tree lock. Only exact
// sibling names collapse recursively. Other subtrees keep their IDs intact.
export async function mergePlan(c: pg.PoolClient, sourceId: string, targetId: string, fail: Fail) {
  await c.query('SELECT pg_advisory_xact_lock(742001,8)');
  const tree = await categoryTree(c);
  const nodes = new Map(tree.map(n => [n.id, n]));
  const source = nodes.get(sourceId) ?? fail(409, 'Исходная ветка больше не существует. Обновите список.');
  const target = nodes.get(targetId) ?? fail(409, 'Целевая ветка больше не существует. Обновите список.');
  const branch = (root: Category) => tree.filter(n => root.names.every((s, i) => n.names[i] === s));
  const from = branch(source), to = branch(target);
  if (from.includes(target) || to.includes(source)) fail(400, 'Выберите две независимые ветки дерева.');
  const children = new Map(to.map(n => [JSON.stringify([n.parent_id, n.name_key]), n]));
  const pairs = new Map([[source.id, target.id]]);
  const moves: {id:string; parent:string; path:string; next:string}[] = [];
  for (const node of from.slice(1)) {
    const parent = node.parent_id && pairs.get(node.parent_id);
    if (!parent) continue; // Descendant of a subtree that moves as a whole.
    const duplicate = children.get(JSON.stringify([parent, node.name_key]));
    if (duplicate) pairs.set(node.id, duplicate.id);
    else moves.push({id:node.id, parent, path:node.path, next:nodes.get(parent)!.path+' / '+node.name});
  }
  // A different set of links can have the same count. Check both at confirmation.
  const links = (await c.query(`SELECT * FROM (
    SELECT count(DISTINCT part_id)::int AS parts,
      md5(string_agg((part_id,category_id,is_primary)::text,',' ORDER BY part_id,category_id)) AS part_links
    FROM taxonomy.part_categories WHERE category_id=ANY($1::uuid[])
  ) p CROSS JOIN (
    SELECT count(DISTINCT type_id)::int AS types,
      md5(string_agg((type_id,category_id)::text,',' ORDER BY type_id,category_id)) AS type_links
    FROM taxonomy.type_categories WHERE category_id=ANY($1::uuid[])
  ) t`, [from.map(n => n.id)])).rows[0];
  const merged = [...pairs].map(([id, dest]) => ({
    id, dest, names:nodes.get(id)!.names, path:nodes.get(id)!.path, next:nodes.get(dest)!.path,
  }));
  const token = fingerprint([from, to, links]);
  return {source:source.path, target:target.path, merged, moves, parts:links.parts, types:links.types, token};
}

type Plan = Awaited<ReturnType<typeof mergePlan>>;

export async function applyMerge(c: pg.PoolClient, plan: Plan) {
  const ids = plan.merged.map(n => n.id);
  const mapping = [ids, plan.merged.map(n => n.dest)];
  const pairs = 'unnest($1::uuid[],$2::uuid[]) AS m(old_id,new_id)';
  // Revisions protect open editors. Preserve updated_at: merging is not an
  // operator's decision on a pending AI draft (see taxonomy.pending).
  await c.query(`UPDATE taxonomy.part_type_assignments SET revision=revision+1 WHERE part_id IN (
    SELECT part_id FROM taxonomy.part_categories WHERE category_id=ANY($1))`, [ids]);
  await c.query(`UPDATE taxonomy.part_types SET revision=revision+1 WHERE id IN (
    SELECT type_id FROM taxonomy.type_categories WHERE category_id=ANY($1))`, [ids]);
  await c.query(`WITH removed AS (
    DELETE FROM taxonomy.part_categories WHERE category_id=ANY($1) RETURNING *
  ) INSERT INTO taxonomy.part_categories AS existing(part_id,category_id,is_primary,created_by,created_at)
    SELECT part_id,m.new_id,is_primary,created_by,created_at FROM removed JOIN ${pairs} ON category_id=m.old_id
    ON CONFLICT(part_id,category_id) DO UPDATE SET is_primary=existing.is_primary OR EXCLUDED.is_primary`, mapping);
  await c.query(`WITH removed AS (
    DELETE FROM taxonomy.type_categories WHERE category_id=ANY($1) RETURNING *
  ) INSERT INTO taxonomy.type_categories(type_id,category_id)
    SELECT type_id,m.new_id FROM removed JOIN ${pairs} ON category_id=m.old_id ON CONFLICT DO NOTHING`, mapping);
  await c.query(`UPDATE taxonomy.category_redirects r SET category_id=m.new_id FROM ${pairs}
    WHERE r.category_id=m.old_id`, mapping);
  await c.query(`INSERT INTO taxonomy.category_redirects(old_id,old_path,category_id)
    SELECT id,names,dest FROM jsonb_to_recordset($1) AS r(id uuid,names text[],dest uuid)`, [JSON.stringify(plan.merged)]);
  if (plan.moves.length) await c.query(`UPDATE taxonomy.categories c SET parent_id=m.new_id
    FROM ${pairs} WHERE c.id=m.old_id`, [plan.moves.map(n=>n.id),plan.moves.map(n=>n.parent)]);
  await c.query('UPDATE taxonomy.categories SET revision=revision+1 WHERE id=ANY($1)', [mapping[1]]);
  await c.query('DELETE FROM taxonomy.categories WHERE id=ANY($1)', [ids]);
}
