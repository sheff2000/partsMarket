import type pg from 'pg';
import { referenceNodes,rankReferences,uniqueReferences,type SnapshotReference } from './snapshots/references.js';
import { loadRubricHints,rankRubricHints } from './snapshots/rubric-hints.js';
import { assessClassification, classificationRule, type Assessment } from './assessment.js';

export async function classificationRecommendations(c:pg.PoolClient,items:Assessment[]) {
  const groups=new Map<string,{part_ids:string[];query:string}>();
  for(const item of items) if(item.outcome==='review'&&item.proposed_type) {
    const paths=[...item.proposed_paths].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const key=JSON.stringify([item.proposed_type,paths]);
    const group=groups.get(key)??{part_ids:[],query:[item.proposed_type,...paths.flat()].join(' ')};
    group.part_ids.push(item.part_id);
    groups.set(key,group);
  }
  if(!groups.size) return [];
  const nodes=await referenceNodes(c);
  const rubric=await loadRubricHints(c);
  return [...groups.values()].map(({part_ids,query})=>({part_ids,
    recommended_paths:rankRubricHints(rubric,query),external_references:rankReferences(nodes,query,12)}));
}

// Group only the latest pending observations by the full type and path set.
// The group is an aid for the manager. The assessment is still per part.
export async function classificationGroups(c:pg.PoolClient) {
  const rows=(await c.query<{part_id:string;snapshot_context:SnapshotReference[]|null}>(`SELECT p.part_id,r.result->'snapshot_context' AS snapshot_context FROM taxonomy.pending p JOIN enrichment.runs r ON r.id=p.run_id
    WHERE NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY p.part_id`)).rows;
  const groups=new Map<string,{
    proposed_type:string;proposed_paths:string[][];parts:string[];
    ready:number;reasons:Record<string,number>;input_references:SnapshotReference[];
  }>();
  const summary={parts:rows.length,ready:0,review:0,none:0};
  for(const row of rows) {
    const item=await assessClassification(c,row.part_id);
    summary[item.outcome]++;
    const paths=[...item.proposed_paths].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const key=item.proposed_type;
    const group=groups.get(key)??{proposed_type:item.proposed_type,proposed_paths:paths,
      parts:[],ready:0,reasons:{},input_references:[]};
    for(const path of paths) if(!group.proposed_paths.some(current=>JSON.stringify(current)===JSON.stringify(path))) group.proposed_paths.push(path);
    group.parts.push(item.part_id);
    if(Array.isArray(row.snapshot_context)) group.input_references=uniqueReferences([...group.input_references,...row.snapshot_context]).slice(0,30);
    if(item.outcome==='ready') group.ready++;
    for(const reason of item.reasons) group.reasons[reason]=(group.reasons[reason]??0)+1;
    groups.set(key,group);
  }
  const ordered=[...groups.values()].sort((a,b)=>b.parts.length-a.parts.length || a.proposed_type.localeCompare(b.proposed_type));
  const nodes=await referenceNodes(c);
  const rubric=await loadRubricHints(c);
  const reports=ordered.map(group=>{
    const query=[group.proposed_type,...group.proposed_paths.flat()].join(' ');
    return {...group,references:rankReferences(nodes,query,12),recommended_paths:rankRubricHints(rubric,query)};
  });
  return {rule:classificationRule,summary,groups:reports};
}
