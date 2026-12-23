import type pg from 'pg';
import { assessClassification, classificationRule } from './assessment.js';

// Group only the latest pending observations by the full type and path set.
// The group is an aid for the manager. The assessment is still per part.
export async function classificationGroups(c:pg.PoolClient) {
  const rows=(await c.query<{part_id:string}>(`SELECT part_id FROM taxonomy.pending ORDER BY part_id`)).rows;
  const groups=new Map<string,{
    proposed_type:string;proposed_paths:string[][];parts:string[];
    ready:number;reasons:Record<string,number>;
  }>();
  const summary={parts:rows.length,ready:0,review:0,none:0};
  for(const row of rows) {
    const item=await assessClassification(c,row.part_id);
    summary[item.outcome]++;
    const paths=[...item.proposed_paths].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const key=item.proposed_type;
    const group=groups.get(key)??{proposed_type:item.proposed_type,proposed_paths:paths,
      parts:[],ready:0,reasons:{}};
    for(const path of paths) if(!group.proposed_paths.some(current=>JSON.stringify(current)===JSON.stringify(path))) group.proposed_paths.push(path);
    group.parts.push(item.part_id);
    if(item.outcome==='ready') group.ready++;
    for(const reason of item.reasons) group.reasons[reason]=(group.reasons[reason]??0)+1;
    groups.set(key,group);
  }
  return {rule:classificationRule,summary,groups:[...groups.values()].sort((a,b)=>
    b.parts.length-a.parts.length || a.proposed_type.localeCompare(b.proposed_type))};
}
