import type pg from 'pg';
import { categoryTree, type Category } from '../tree.js';
import { pathResolver } from '../review.js';
import { path as publicPath } from './contract.js';
import { matchesTerm,pathTerms } from './references.js';
import { compactPathTree } from './compact-paths.js';

export type RubricHint={path:string[];uk_path:string[];state:'proposed'|'existing';category_id:string|null};
type Current=Pick<Category,'id'|'names'>;
type DraftNode={code:string;parent_code:string|null;ru:string;uk:string;category_id:string|null};
const key=(path:string[])=>JSON.stringify(path.map(name=>name.trim().toLowerCase()));

export async function loadRubricHints(db:pg.Pool|pg.PoolClient,current?:Current[]):Promise<RubricHint[]> {
  const tree=current??await categoryTree(db);
  const actual=new Map(tree.map(node=>[node.id,node]));
  const byPath=new Map(tree.map(node=>[key(node.names),node]));
  const resolve=await pathResolver(db,tree);
  const {rows}=await db.query<DraftNode>(`WITH RECURSIVE project AS (
    SELECT *,0 AS depth FROM taxonomy.rubric_draft_nodes WHERE parent_code IS NULL
    UNION ALL SELECT d.*,p.depth+1 FROM taxonomy.rubric_draft_nodes d JOIN project p ON p.code=d.parent_code
  ) SELECT code,parent_code,ru,uk,category_id FROM project ORDER BY depth,sort_order,code`);
  const resolved=new Map<string,RubricHint>();
  for(const node of rows) {
    const parent=node.parent_code?resolved.get(node.parent_code):undefined;
    const linked=node.category_id?actual.get(node.category_id):undefined;
    const names=linked?.names??[...(parent?.path??[]),node.ru];
    const path=resolve({category_paths:[names]})[0]!.names;
    const existing=linked??byPath.get(key(path));
    resolved.set(node.code,{path,uk_path:[...(parent?.uk_path??[]),node.uk],
      state:existing?'existing':'proposed',category_id:existing?.id??null});
  }
  return [...new Map([...resolved.values()].map(hint=>[key(hint.path),hint])).values()];
}

export function rankRubricHints(hints:RubricHint[],query:string,limit=12) {
  const terms=[...new Set(pathTerms(query))];
  const candidates=hints.map(hint=>({hint,leaf:pathTerms([hint.path.at(-1),hint.uk_path.at(-1)].join(' ')),
    all:pathTerms([...hint.path,...hint.uk_path].join(' '))}));
  // A specific part name matters more than a term shared by many catalog branches.
  const weights=terms.map(term=>({term,weight:1+Math.log((hints.length+1)/
    (candidates.filter(candidate=>matchesTerm(candidate.all,term)).length+1))}));
  const score=(words:string[])=>weights.reduce((sum,{term,weight})=>sum+(matchesTerm(words,term)?weight:0),0);
  const ranked=candidates.map(({hint,leaf,all})=>({hint,score:score(leaf)*3+score(all)*2}))
    .filter(item=>item.score>0).sort((a,b)=>b.score-a.score||a.hint.path.length-b.hint.path.length);
  const minimum=(ranked[0]?.score??0)*0.75;
  return ranked.filter(item=>item.score>=minimum).slice(0,limit).map(item=>item.hint);
}

// All current seed paths fit the character budget, even when the item name
// is just an article number. Rank first so useful branches survive expansion.
export function rubricPrompt(hints:RubricHint[],query:string) {
  const ordered=[...new Set([...rankRubricHints(hints,query,hints.length),...hints])]
    .filter(hint=>hint.path.length<=10&&publicPath.safeParse(hint.path).success);
  const complete=compactPathTree(ordered.map(hint=>hint.path));
  if(JSON.stringify(complete).length<=14000) return {tree:complete,partial:ordered.length<hints.length};
  const paths:string[][]=[];
  let tree=compactPathTree(paths);
  for(const hint of ordered) {
    const candidate=compactPathTree([...paths,hint.path]);
    if(JSON.stringify(candidate).length>14000) continue;
    paths.push(hint.path);
    tree=candidate;
  }
  return {tree,partial:paths.length<hints.length};
}
