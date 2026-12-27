import { specConflicts } from './conflicts.js';
import { z } from 'zod';
import { canonicalAttributes, matchParameter, termKey, withoutDeletedAttributes, type Parameter } from './vocabulary.js';
import { ignoredClaim, mappedValueClaim, noProposalRules, type ProposalRules, type ValueMapping } from './proposal-rules.js';

export const ruleVersion = 'specifications-2';
const attribute = z.object({
  parameter:z.string().trim().min(1).max(120), value:z.string().trim().min(1).max(500),
  unit:z.string().trim().max(24), source_urls:z.array(z.string().min(1)),
  condition:z.string().optional(), basis:z.string().optional(),
});
const attributes = z.array(attribute);
type Attribute = z.infer<typeof attribute> & {original_parameter?:string;original_unit?:string;value_mapped?:boolean;historical_mapping?:boolean};
type Source = {
  id?:string; original?:boolean; url:string; revision:string|null; decision:string|null; stale:boolean;
  identity:'exact'|'missing'|'mismatch';
};
type Current = {
  parameter_id:string; state:string; value:string|null; reviewed:boolean; stale:boolean;
  revision:string; run_id:string|null; urls:string[];
  initial?:{run_id:string|null;value:string|null;urls:string[]}|null;
};
export type Snapshot = {
  type_id?:string|null; part_id:string; part_revision:string; brand_revision:string;
  run_id:string; batch_id:string|null; origin:'api'|'codex_mcp'; status:string;
  dismissed:boolean; seen:boolean; stale:boolean; attributes:unknown;
  sources:Source[]; current:Current[]; prior_rejections:string[];
  historical_terms?:{term_key:string;parameter_id:string}[];
  historical_mappings?:ValueMapping[];
};

const key=(s:string)=>s.trim().replace(/\s+/g,' ').toLowerCase();
export function validParameterValue(p:Parameter, value:string) {
  switch(p.kind) {
    case 'number': return /^-?[0-9]{1,15}([.][0-9]{1,8})?$/.test(value);
    case 'boolean': return ['Да','Нет'].includes(value);
    case 'choice': return p.options.includes(value);
    case 'text': return true;
    default: return false;
  }
}

// Only assess untouched drafts from this attempt. An editor's PUT increments
// revision even if the original run_id survives and the value looks identical.
function assessGroup(run:Snapshot, p:Parameter|undefined, claims:Attribute[], rejected:Set<string>, original:Attribute[]) {
  const first=claims[0]!;
  const name=p?.name ?? first.parameter;
  const current=p && run.current.find(v=>v.parameter_id===p.id);
  const urls=[...new Set(claims.flatMap(a=>a.source_urls))].sort();
  const evidence=urls.map(url=>run.sources.find(s=>s.url===url) ?? null);
  const protection:string[]=[], issues:string[]=[];
  if(run.dismissed || rejected.has(key(name))) protection.push('dismissed');
  if(run.seen) protection.push('seen');
  if(current?.state==='unknown') protection.push('cleared');
  else if(current?.reviewed) protection.push('reviewed');
  else if(current && (!current.run_id || current.revision!=='1')) protection.push('manual');
  if(evidence.some(s=>s?.decision==='rejected')) protection.push('rejected_source');

  if(run.stale) issues.push('identity_changed');
  if(!p) issues.push('unknown_parameter');
  else {
    if(p.identification) issues.push('identification');
    if(p.kind==='text') issues.push('free_text');
    if(claims.some(a=>a.unit!==p.unit)) issues.push('unit');
    if(claims.some(a=>!validParameterValue(p,a.value))) issues.push('format');
  }
  if(!current?.reviewed && claims.some(a=>a.historical_mapping)) issues.push('historical_mapping');
  if(claims.some(a=>a.condition?.trim())) issues.push('conditional');
  if(new Set(claims.map(a=>a.value)).size>1) issues.push('conflict');
  if(!current) issues.push('no_draft');
  else {
    if(current.stale) issues.push('stale_value');
    if(current.run_id!==run.run_id) issues.push('different_run');
    if(current.state!=='known' || current.value!==first.value) issues.push('different_value');
    if(current.urls.length!==urls.length || urls.some(url=>!current.urls.includes(url))) issues.push('different_sources');
  }
  if(claims.some(a=>!a.source_urls.length) || evidence.some(s=>!s?.revision)) issues.push('missing_source');
  if(evidence.some(s=>s?.stale)) issues.push('stale_source');
  if(evidence.some(s=>s?.identity==='mismatch')) issues.push('source_mismatch');
  const missing=evidence.some(s=>s?.identity==='missing');
  if(run.origin==='codex_mcp' && (missing || claims.some(a=>!a.basis?.trim()))) issues.push('incomplete_evidence');

  // The legacy API recorded the requested number on the run, not on each
  // page. Keep potential coverage separate from explicit page-level matches.
  if(p && !protection.length && issues.filter(reason=>reason!=='no_draft').length===0 &&
    specConflicts([{name,state:'known',value:current?.value??first.value,unit:p.unit,global_aliases:p.global_aliases}],original).includes(key(name)))
    issues.push('storefront_conflict');
  const outcome:'protected'|'review'|'legacy'|'exact'=protection.length?'protected':issues.length?'review':missing?'legacy':'exact';
  return {parameter:name, parameter_id:p?.id??null, outcome, reasons:[...protection,...issues],
    would_enter_storefront:outcome==='exact' || outcome==='legacy', claims, evidence, current:current??null};
}

// Strict local actions require the original pinned page and a per-value
// proof, including for API results that predate the current evidence contract.
type ProofItem=ReturnType<typeof assessGroup>;
export function hasOriginalProof(item:ProofItem) {
  return item.claims.length>0 && item.claims.every(a=>!!a.basis?.trim() && !a.condition?.trim() && a.source_urls.length>0)
    && item.evidence.length>0 && item.evidence.every(s=>!!s?.id && !!s.revision && s.original===true
      && s.identity==='exact' && !s.stale && s.decision!=='rejected');
}

// A reviewed value can settle a proposal without rewriting a run; actual
// contradictions and stale evidence still require a manager to inspect it.
export function specificationDecisionResolved(item:ProofItem) {
  if(item.reasons.some(reason=>reason==='dismissed'||reason==='cleared'||reason==='seen')) return true;
  return !!item.current?.reviewed && !item.current.stale &&
    !item.reasons.some(reason=>['conflict','conditional','different_value','unit','format',
      'stale_source','stale_value','identity_changed','source_mismatch','storefront_conflict','historical_mapping'].includes(reason));
}

// A rule can be revised without undoing an earlier assignment. Do not make
// another value from that same raw claim while its previous target survives.
// Revision one retains the source even after a manager clears the old field.
function alreadyMapped(run:Snapshot,parameters:Parameter[],raw:Attribute,targetId:string|undefined) {
  if(!targetId || !raw.source_urls.length || !run.historical_terms?.length && !run.historical_mappings?.length) return false;
  const terms=(run.historical_terms??[]).filter(t=>t.term_key===termKey(raw.parameter));
  const global=matchParameter(parameters,raw.parameter);
  const sources=new Set([...terms.map(t=>t.parameter_id),...(global?[global.id]:[])]);
  const candidates=new Map<string,Set<string>>();
  const remember=(id:string,value:string)=>{
    if(!candidates.has(id)) candidates.set(id,new Set());
    candidates.get(id)!.add(value);
  };
  for(const id of sources) {
    const field=parameters.find(p=>p.id===id);
    if(!field) continue;
    const normalized=canonicalAttributes([field],[{...raw,parameter:field.name}])[0]!;
    // This first candidate covers a changed type synonym as well as a newly
    // mapped source that had already been stored under its original label.
    if(normalized.unit===field.unit) remember(id,normalized.value);
    for(const mapping of run.historical_mappings??[]) {
      if(mapping.source_parameter_id!==id || mapping.source_unit!==normalized.unit || mapping.source_value!==normalized.value) continue;
      const previous=parameters.find(p=>p.id===mapping.target_parameter_id);
      if(!previous) continue;
      const old=canonicalAttributes([previous],[{...normalized,parameter:previous.name}])[0]!;
      if(old.unit===previous.unit) remember(previous.id,old.value);
    }
  }
  return run.current.some(old=>{
    if(old.parameter_id===targetId || !candidates.has(old.parameter_id)) return false;
    const initial=old.initial;
    return initial?.run_id===run.run_id && initial.value!==null && candidates.get(old.parameter_id)!.has(initial.value)
      && raw.source_urls.every(url=>initial.urls.includes(url));
  });
}

export function assessSpecifications(run:Snapshot, parameters:Parameter[],terms?:Map<string,Parameter>,
  deleted:ReadonlySet<string>=new Set(),rules:ProposalRules=noProposalRules) {
  const {part_id,part_revision,brand_revision,run_id,batch_id,origin}=run;
  const context={rule:ruleVersion,type_id:run.type_id??null,part_id,part_revision,brand_revision,run_id,batch_id,origin};
  if(run.status!=='completed') return {...context,status:run.status,items:[]};
  const parsed=attributes.safeParse(Array.isArray(run.attributes)?withoutDeletedAttributes(run.attributes,deleted):run.attributes);
  if(!parsed.success) return {...context,status:'invalid',items:[]};
  const groups=new Map<string,Attribute[]>();
  // Resolve old and new proposals at read time. Keep the source label and
  // the stored result intact, including when a manager withdraws the rule.
  function mapped(name:string) {
    return terms?.size && !matchParameter(parameters,name)?terms.get(termKey(name)):undefined;
  }
  const input=parsed.data.map(a=>{
    const target=mapped(a.parameter);
    return target?{...a,original_parameter:a.parameter,original_unit:a.unit,parameter:target.name}:a;
  });
  const original:Attribute[]=[];
  for(const [i,a] of canonicalAttributes(parameters,input).entries()) {
    const raw=parsed.data[i]!;
    const source=matchParameter(parameters,a.parameter);
    if(ignoredClaim(rules.ignored,raw,a,source?.id)) continue;
    const mapped=mappedValueClaim(rules,a,source?.id,parameters);
    if(mapped && ignoredClaim(rules.ignored,raw,mapped,mapped.target_id)) continue;
    const targetId=mapped?.target_id??source?.id;
    const normalized=mapped?{...a,parameter:mapped.parameter,value:mapped.value,unit:mapped.unit,
      original_parameter:raw.parameter,original_unit:raw.unit,value_mapped:true}:a;
    const claim=alreadyMapped(run,parameters,raw,targetId)?{...normalized,historical_mapping:true}:normalized;
    original.push(mapped?{...raw,parameter:claim.parameter,value:claim.value,unit:claim.unit}:raw);
    const k=key(claim.parameter);
    if(!groups.has(k)) groups.set(k,[]);
    groups.get(k)!.push(claim);
  }
  const rejected=new Set(run.prior_rejections.map(name=>key(mapped(name)?.name??matchParameter(parameters,name)?.name??name)));
  for(const claims of groups.values()) for(const claim of claims) if(claim.value_mapped && claim.original_parameter) {
    const name=claim.original_parameter;
    if(rejected.has(key(mapped(name)?.name??matchParameter(parameters,name)?.name??name))) rejected.add(key(claim.parameter));
  }
  const items=[...groups.values()].map(rows=>assessGroup(run,matchParameter(parameters,rows[0]!.parameter),rows,rejected,original));
  const status=run.stale?'stale':run.dismissed?'dismissed':run.seen?'seen':items.length?'open':'empty';
  return {...context,status,items};
}
