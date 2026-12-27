import type pg from 'pg';
import { canonicalAttributes, matchParameter, termKey, type Parameter } from './vocabulary.js';

export type IgnoredProposal={
  type_id:string|null; parameter_id:string|null; term_key:string;
  unit:string; value:string|null;
};
export type ValueMapping={
  type_id:string|null;source_parameter_id:string;source_unit:string;source_value:string;target_parameter_id:string;
};
export type ProposalRules={ignored:IgnoredProposal[];mappings:ValueMapping[]};
export const noProposalRules:ProposalRules={ignored:[],mappings:[]};

export async function ignoredProposals(db:pg.Pool|pg.PoolClient,typeIds:(string|null)[]) {
  if(!typeIds.length) return new Map<string|null,IgnoredProposal[]>();
  const {rows}=await db.query<IgnoredProposal>(`SELECT i.type_id,
    coalesce(p.merged_into,i.parameter_id) AS parameter_id,i.term_key,i.unit,i.value
    FROM specs.proposal_ignores i LEFT JOIN specs.parameters p ON p.id=i.parameter_id
    WHERE i.revoked_at IS NULL AND (i.type_id=ANY($1::uuid[]) OR ($2 AND i.type_id IS NULL))`,
    [typeIds.filter(id=>id!==null),typeIds.includes(null)]);
  const grouped=new Map<string|null,IgnoredProposal[]>();
  for(const row of rows) {
    if(!grouped.has(row.type_id)) grouped.set(row.type_id,[]);
    grouped.get(row.type_id)!.push(row);
  }
  return grouped;
}

export async function proposalRules(db:pg.Pool|pg.PoolClient,typeIds:(string|null)[]) {
  if(!typeIds.length) return new Map<string|null,ProposalRules>();
  const ignored=await ignoredProposals(db,typeIds);
  const {rows}=await db.query<ValueMapping>(`SELECT m.type_id,coalesce(source.merged_into,source.id) AS source_parameter_id,
    m.source_unit,m.source_value,coalesce(target.merged_into,target.id) AS target_parameter_id
    FROM specs.proposal_value_mappings m JOIN specs.parameters source ON source.id=m.source_parameter_id
    JOIN specs.parameters target ON target.id=m.target_parameter_id
    JOIN specs.active_parameters active_source ON active_source.id=coalesce(source.merged_into,source.id)
    JOIN specs.active_parameters active_target ON active_target.id=coalesce(target.merged_into,target.id)
    WHERE m.revoked_at IS NULL AND (m.type_id=ANY($1::uuid[]) OR ($2 AND m.type_id IS NULL))`,
    [typeIds.filter(id=>id!==null),typeIds.includes(null)]);
  const result=new Map(typeIds.map(typeId=>[typeId,{ignored:ignored.get(typeId)??[],mappings:[] as ValueMapping[]}]));
  for(const row of rows) if(row.source_parameter_id!==row.target_parameter_id) result.get(row.type_id)!.mappings.push(row);
  return result;
}

export async function proposalRulesForPart(db:pg.Pool|pg.PoolClient,partId:string) {
  const typeId=(await db.query<{type_id:string|null}>(
    'SELECT type_id FROM taxonomy.part_type_assignments WHERE part_id=$1',[partId])).rows[0]?.type_id??null;
  return (await proposalRules(db,[typeId])).get(typeId)??noProposalRules;
}

type Claim={parameter:string;unit:string;value:string};

export function ignoredClaim(ignored:IgnoredProposal[],raw:Claim,normalized:Claim,parameterId?:string) {
  return ignored.some(rule=>!rule.parameter_id
    ? rule.term_key===termKey(raw.parameter) && rule.unit===raw.unit
    : rule.parameter_id===parameterId && rule.unit===normalized.unit && rule.value===normalized.value);
}

export function mappedValueClaim<T extends Claim & {source_urls:string[]}>(rules:ProposalRules,claim:T,
  sourceId:string|undefined,parameters:Parameter[]) {
  const candidates=rules.mappings.filter(mapping=>mapping.source_parameter_id===sourceId &&
    mapping.source_unit===claim.unit && mapping.source_value===claim.value);
  const targets=[...new Set(candidates.map(mapping=>mapping.target_parameter_id))];
  if(targets.length!==1) return null;
  const target=parameters.find(p=>p.id===targets[0]);
  if(!target) return null;
  const normalized=canonicalAttributes([target],[{...claim,parameter:target.name}])[0]!;
  return {...claim,...normalized,target_id:target.id};
}

// Results from a saved search may predate recognition of the field. Apply
// explicit format decisions after the same normalization as assessment.
export function applyProposalRules<T>(items:T[],rules:ProposalRules,parameters:Parameter[],terms?:Map<string,Parameter>):T[] {
  if(!rules.ignored.length && !rules.mappings.length) return items;
  return items.flatMap(item=>{
    const raw=item as Partial<Claim>|null;
    if(typeof raw?.parameter!=='string' || typeof raw.value!=='string' || typeof raw.unit!=='string') return [item];
    const claim={parameter:raw.parameter,value:raw.value,unit:raw.unit};
    const field=matchParameter(parameters,claim.parameter) ??
      terms?.get(termKey(claim.parameter)) ??
      parameters.find(p=>p.aliases?.some(label=>termKey(label)===termKey(claim.parameter)));
    const normalized=field?canonicalAttributes([field],[{...claim,parameter:field.name,source_urls:[]}])[0]!:
      {...claim,source_urls:[]};
    if(ignoredClaim(rules.ignored,claim,normalized,field?.id)) return [];
    const mapped=mappedValueClaim(rules,normalized,field?.id,parameters);
    if(!mapped) return [item];
    if(ignoredClaim(rules.ignored,claim,mapped,mapped.target_id)) return [];
    return [{...item,parameter:mapped.parameter,value:mapped.value,unit:mapped.unit}];
  });
}

// A dismissed label must not get normalized into a different raw label
// before retention in the research history. The saved observation itself is
// still canonicalized normally for all other claims.
export function canonicalResearchAttributes<T extends Claim & {source_urls:string[]}>(parameters:Parameter[],items:T[],
  deleted:ReadonlySet<string>,rules:ProposalRules) {
  return canonicalAttributes(parameters,items,deleted).map((row,i)=>
    applyProposalRules([items[i]!],rules,parameters).length?row:items[i]!);
}
