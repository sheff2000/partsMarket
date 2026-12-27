import { specConflicts } from './conflicts.js';
import { z } from 'zod';
import { canonicalAttributes, matchParameter, termKey, withoutDeletedAttributes, type Parameter } from './vocabulary.js';

export const ruleVersion = 'specifications-2';
const attribute = z.object({
  parameter:z.string().trim().min(1).max(120), value:z.string().trim().min(1).max(500),
  unit:z.string().trim().max(24), source_urls:z.array(z.string().min(1)),
  condition:z.string().optional(), basis:z.string().optional(),
});
const attributes = z.array(attribute);
type Attribute = z.infer<typeof attribute> & {original_parameter?:string;original_unit?:string};
type Source = {
  id?:string; original?:boolean; url:string; revision:string|null; decision:string|null; stale:boolean;
  identity:'exact'|'missing'|'mismatch';
};
type Current = {
  parameter_id:string; state:string; value:string|null; reviewed:boolean; stale:boolean;
  revision:string; run_id:string|null; urls:string[];
};
export type Snapshot = {
  type_id?:string|null; part_id:string; part_revision:string; brand_revision:string;
  run_id:string; batch_id:string|null; origin:'api'|'codex_mcp'; status:string;
  dismissed:boolean; seen:boolean; stale:boolean; attributes:unknown;
  sources:Source[]; current:Current[]; prior_rejections:string[];
};

const key=(s:string)=>s.trim().replace(/\s+/g,' ').toLowerCase();
function valid(p:Parameter, value:string) {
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
    if(claims.some(a=>!valid(p,a.value))) issues.push('format');
  }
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
  if(p && current && !issues.length && !protection.length &&
    specConflicts([{name,state:current.state,value:current.value,unit:p.unit,global_aliases:p.global_aliases}],original).includes(key(name)))
    issues.push('storefront_conflict');
  const outcome:'protected'|'review'|'legacy'|'exact'=protection.length?'protected':issues.length?'review':missing?'legacy':'exact';
  return {parameter:name, parameter_id:p?.id??null, outcome, reasons:[...protection,...issues],
    would_enter_storefront:outcome==='exact' || outcome==='legacy', claims, evidence, current:current??null};
}

export function assessSpecifications(run:Snapshot, parameters:Parameter[],terms?:Map<string,Parameter>,deleted:ReadonlySet<string>=new Set()) {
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
  for(const a of canonicalAttributes(parameters,input)) {
    const k=key(a.parameter);
    if(!groups.has(k)) groups.set(k,[]);
    groups.get(k)!.push(a);
  }
  const rejected=new Set(run.prior_rejections.map(name=>key(mapped(name)?.name??matchParameter(parameters,name)?.name??name)));
  const items=[...groups.values()].map(rows=>assessGroup(run,matchParameter(parameters,rows[0]!.parameter),rows,rejected,parsed.data));
  const status=run.stale?'stale':run.dismissed?'dismissed':run.seen?'seen':items.length?'open':'empty';
  return {...context,status,items};
}
