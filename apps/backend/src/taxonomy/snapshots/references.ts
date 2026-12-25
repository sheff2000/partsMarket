import type pg from 'pg';
import type { SnapshotNode } from './contract.js';

export type SnapshotReference=SnapshotNode & {
  source_name:string;snapshot_date:string;snapshot_id:string;section_id:string;complete:boolean;coverage:string;
};
export type ReferenceSelection={snapshot_id:string;path:string[]};

export const pathTerms=(value:string)=>value.toLocaleLowerCase('ru').split(/[^\p{L}\p{N}]+/u)
  .filter(word=>word.length>=4).map(word=>word.length>5?word.slice(0,-2):word);
export const matchesTerm=(words:string[],term:string)=>words.some(word=>word.startsWith(term)||term.startsWith(word));

export async function referenceNodes(c:pg.Pool|pg.PoolClient,ids?:string[]):Promise<SnapshotReference[]> {
  const {rows}=await c.query<{
    source_name:string;snapshot_id:string;snapshot_date:string;section_id:string;scope:string[];nodes:SnapshotNode[];complete:boolean;coverage:string;
  }>(`SELECT s.name AS source_name,t.id AS snapshot_id,x.finished_at::date::text AS snapshot_date,x.id AS section_id,x.nodes,x.scope,x.complete,x.coverage
    FROM taxonomy.snapshot_sources s JOIN taxonomy.snapshots t ON t.source_id=s.id
    JOIN taxonomy.snapshot_effective_sections x ON x.version_id=t.id
    WHERE CASE WHEN $1::uuid[] IS NULL THEN s.enabled AND t.active ELSE t.id=ANY($1) AND t.activated_at IS NOT NULL END
    ORDER BY t.id,x.inherited DESC,x.started_at,x.id`,[ids??null]);
  const nodes=new Map<string,SnapshotReference>();
  for(const row of rows) {
    const {source_name,snapshot_id,snapshot_date,section_id,complete,coverage}=row;
    for(const node of row.nodes) nodes.set(JSON.stringify([snapshot_id,node.path]),{...node,source_name,snapshot_id,snapshot_date,section_id,complete,coverage});
  }
  return [...nodes.values()];
}

export function pathRanker(query:string) {
  const terms=[...new Set(pathTerms(query))];
  const match=(list:string[])=>terms.filter(term=>matchesTerm(list,term)).length;
  return (paths:string[][])=>match(pathTerms(paths.map(path=>path.at(-1)).join(' ')))*4+
    match(pathTerms(paths.flat().join(' ')));
}

export function rankReferences(nodes:SnapshotReference[],query:string,limit=20):SnapshotReference[] {
  const scorePath=pathRanker(query);
  const matches=[];
  for(const node of nodes) {
    const score=scorePath([node.path,node.ru_path]);
    if(score) matches.push({score,row:node});
  }
  let budget=9500;
  const result:SnapshotReference[]=[];
  for(const {row} of matches.sort((a,b)=>b.score-a.score||a.row.ru_path.length-b.row.ru_path.length)) {
    const size=JSON.stringify(row).length;
    if(size>budget) continue;
    result.push(row);budget-=size;
    if(result.length===limit) break;
  }
  return result;
}

export async function referencePaths(c:pg.Pool|pg.PoolClient,query:string,limit=20) {
  return rankReferences(await referenceNodes(c),query,limit);
}

export function publicReferences(references:SnapshotReference[]) {
  return references.map(({source_name,snapshot_date,path,ru_path,complete})=>({source_name,snapshot_date,path,ru_path,complete}));
}

export function uniqueReferences(references:SnapshotReference[]) {
  return [...new Map(references.map(row=>[JSON.stringify([row.snapshot_id,row.path]),row])).values()];
}

export async function selectedReferences(c:pg.PoolClient,selections:ReferenceSelection[]) {
  if(!selections.length) return [];
  const nodes=await referenceNodes(c,[...new Set(selections.map(selection=>selection.snapshot_id))]);
  return uniqueReferences(selections.flatMap(selection=>nodes.filter(node=>node.snapshot_id===selection.snapshot_id
    && JSON.stringify(node.path)===JSON.stringify(selection.path))));
}
