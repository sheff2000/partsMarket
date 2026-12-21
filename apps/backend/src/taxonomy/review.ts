import type pg from 'pg';
import { fingerprint, type Category } from './tree.js';

type Draft = {
  category_paths?: string[][]; anchors?: ({id:string; names:string[]} | null)[];
  part_type?: string; type_anchor?: {id:string} | null;
};
const norm = (s: string) => s.trim().toLowerCase();
const key = (names: string[]) => JSON.stringify(names.map(norm));
// Similarity only produces unchecked options. It never changes the unique key,
// decides a merge, or silently assigns a category.
function similarKey(s: string) {
  const words = norm(s).replaceAll('ё','е').split(/[^\p{L}\p{N}]+/u)
    .filter(word => word && !['и','их','для','та'].includes(word));
  const specific = words.filter(word => !['комплектующие','компоненты','комплектуючі','компоненти','элементы','детали'].includes(word));
  return (specific.length ? specific : words).sort().join(' ');
}

// Old drafts can refer to a merged node by ID or just by the words in its path.
// Resolve both representations for the editor and for subsequent AI prompts.
export async function pathResolver(c: pg.PoolClient | pg.Pool, tree: Pick<Category,'id'|'names'>[]) {
  const aliases = (await c.query<{old_id:string; old_path:string[]; category_id:string}>(
    'SELECT old_id,old_path,category_id FROM taxonomy.category_redirects ORDER BY merged_at,old_id')).rows;
  const nodes = new Map(tree.map(node => [node.id, node]));
  const byPath = new Map(tree.map(node => [key(node.names), node]));
  const moved = new Map(aliases.map(a => [a.old_id, a.category_id]));
  const oldPaths = new Map(aliases.map(a => [key(a.old_path), a.category_id]));
  return (draft: Draft) => (draft.category_paths ?? []).map((original, i) => {
    const anchor = draft.anchors?.[i];
    const current = anchor && nodes.get(moved.get(anchor.id) ?? anchor.id);
    const names = current ? [...current.names, ...original.slice(anchor.names.length)] : original;
    for (let length=names.length; length>0; length--) {
      const prefix = key(names.slice(0,length));
      const hit = byPath.get(prefix) ?? nodes.get(oldPaths.get(prefix) ?? '');
      if (hit) return {names:[...hit.names,...names.slice(length)], prefix:hit.id};
    }
    return {names, prefix:null};
  });
}

export async function reviewDraft(c: pg.PoolClient, tree: Category[], draft: Draft, partId: string) {
  const resolve = await pathResolver(c,tree);
  const nodes = new Map(tree.map(node => [node.id, node]));
  const byPath = new Map(tree.map(node => [key(node.names), node]));
  const choices = new Map<string,{id:string; path:string; reason:string; exact:boolean}>();
  function suggest(node: Category, reason: string, exact = false) {
    if (exact || !choices.has(node.id)) choices.set(node.id, {id:node.id, path:node.path, reason, exact});
  }
  const paths = resolve(draft).map(({names,prefix}, i) => {
    const original = draft.category_paths![i]!;
    const exact = byPath.get(key(names));
    if (exact) suggest(exact, key(original)===key(names) ? 'Точный путь' : 'Обновлённый путь', true);
    const leaf = names.at(-1)!;
    const token = similarKey(leaf);
    const parents: {id:string; path:string; length:number}[] = [];
    let similar = false;
    for (const node of tree) {
      if (node === exact) continue;
      if (norm(node.name) === norm(leaf) || (token && similarKey(node.name) === token)) {
        suggest(node, norm(node.name) === norm(leaf) ? 'То же название' : 'Похожее название');
        similar = true;
      }
      if (!exact && node.depth < names.length-1 && key(node.names) !== key(names.slice(0,node.names.length)) &&
          node.names.every((s,j) => similarKey(s) && similarKey(s) === similarKey(names[j]!)) &&
          !byPath.has(key([...node.names,...names.slice(node.names.length)]))) {
        parents.push({id:node.id, path:node.path, length:node.names.length});
      }
    }
    return {names, prefix, exact:exact?.id, similar, parents:parents.filter(p => !parents.some(q => q.length>p.length && q.path.startsWith(p.path+' / ')))};
  });
  // Confirmed classifications can reveal other paths even with unrelated wording.
  const peers = await c.query<{category_id:string; recommended:boolean}>(`WITH chosen AS (
    SELECT id FROM taxonomy.part_types WHERE CASE WHEN $1::uuid IS NULL THEN
      catalog.strict_key(name)=catalog.strict_key($2) ELSE id=$1 END
  ) SELECT category_id,bool_or(recommended) AS recommended FROM (
    SELECT category_id,true AS recommended FROM taxonomy.type_categories WHERE type_id IN (SELECT id FROM chosen)
    UNION ALL
    SELECT category_id,false FROM taxonomy.part_type_assignments JOIN taxonomy.part_categories USING(part_id)
      WHERE type_id IN (SELECT id FROM chosen) AND part_id<>$3
  ) related GROUP BY category_id ORDER BY recommended DESC,count(*) DESC,category_id LIMIT 8`,
  [draft.type_anchor?.id ?? null, draft.part_type ?? '', partId]);
  for (const row of peers.rows) {
    const n = nodes.get(row.category_id);
    if (n) suggest(n, row.recommended ? 'Рекомендация типа' : 'У деталей того же типа');
  }
  const matches = [...choices.values()].sort((a,b) => Number(b.exact)-Number(a.exact));
  return {paths, matches, token:fingerprint([paths,matches])};
}
