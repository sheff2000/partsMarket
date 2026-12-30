import { modelRule } from './model.js';
import { checkedGuidance, checkedReviewedGuidance, conflictingGuidance, type ReviewedNote } from './guidance.js';
import { noteKind, reminder } from './notes.js';
import { fitmentWording } from './wording.js';

// Group keys and approved aliases come from vehicles.name_key and fitment.review_claims.
// These recommendations cannot authorize a write or an unconditional whole-year fit.
export const fitmentRule='annual-fitment-v8';
export type Evidence={
  id:string; part_id:string; source_id:string; make_key:string; model_key:string; model_year:number|null;
  display_make:string; display_model:string; matched_vehicle:string|null;
  verdict:'fits'|'excluded'|'uncertain'; decision:'pending'|'confirmed'|'rejected';
  details:Record<string,string>; note:string; reference_reason:string|null;
  protected:boolean; stale:boolean; conflict:boolean; page:'exact'|'missing'|'mismatch'|'weak';
  run_id?:string|null; findings?:string|null; incomplete?:boolean;
  run_origin?:string|null;origin?:string|null;accessed_on?:string|null;
  original_make?:string;original_model?:string;original_year?:number|null;
  make?:string;model?:string;guidance?:unknown;
  source_year_from?:number|null;source_year_to?:number|null;linked?:boolean;article_numbers?:string[];
};
export type Spelling={scope:string;key:string};

// Only flag near matches. No edit distance, suffix or abbreviation may decide identity.
const lookalikes:Record<string,string>={а:'a',в:'b',е:'e',к:'k',м:'m',н:'h',о:'o',р:'p',с:'c',т:'t',у:'y',х:'x',і:'i'};
const compact=(key:string)=>key.replace(/[^\p{L}\p{N}]/gu,'').replace(/[авекмнорстухі]/gu,c=>lookalikes[c]!);
function variants(key:string) {
  const text=compact(key);
  const result=[text];
  if(text.length>=5) for(let i=0;i<text.length;i++) {
    if(/\p{L}/u.test(text[i]!)) result.push(text.slice(0,i)+text.slice(i+1));
  }
  return result;
}

export function spellingCheck(names:Spelling[]) {
  const index=new Map<string,string|null>();
  for(const {scope,key} of names) for(const variant of variants(key)) {
    const token=JSON.stringify([scope,variant]);
    index.set(token,index.has(token) && index.get(token)!==key?null:key);
  }
  const ambiguous=(scope:string,key:string)=>variants(key).some(v=>{
    const known=index.get(JSON.stringify([scope,v]));
    return known!==undefined && known!==key;
  });
  return (r:Evidence)=>{
    const make=r.make_key.slice(5),model=r.model_key.slice(5);
    const suspicious=(value:string)=>/[\/|()[\]?,;<>@]|\b(?:19|20)\d{2}\b|(?:^|\s)(?:unknown|other|n\/a|неизвестно|прочие)(?:$|\s)/iu.test(value)
      || (/\p{Script=Cyrillic}/u.test(value) && /\p{Script=Latin}/u.test(value));
    if(r.make_key.startsWith('name:') && (suspicious(r.display_make) || !/\p{L}/u.test(make)
      || make.length<3 || ambiguous('',make))) return true;
    if(!r.model_key.startsWith('name:')) return false;
    const label=r.display_model.normalize('NFKC').toLowerCase();
    const brand=r.display_make.normalize('NFKC').toLowerCase();
    return suspicious(label) || !compact(model) || label===brand || label.startsWith(brand+' ')
      || /[ -](?:ex|ex-l|lx|sport|touring|limited|premium|platinum|le|xle|se|sel|gt|gls|hev|phev)$/u.test(label)
      || /(?:^|\s)(?:hybrid|awd|fwd|4wd|turbo|sedan|hatchback|diesel|гибрид|седан|дизель|\d[.,]\d[lл]?)(?:$|\s)/u.test(label)
      || ambiguous(r.make_key,model);
  };
}

type Reason='protected'|'stale'|'conflict'|'excluded'|'undated_exclusion'|'uncertain'|'name'|'note'|'missing'|'mismatch'|'weak'|'unsafe_details'|'wording'|'incomplete'|'findings';
export const classifyNote=(row:Evidence)=>noteKind(row.note,row.make??row.display_make,row.model??row.display_model);
export const noteKey=(row:Evidence)=>JSON.stringify([row.part_id,row.run_id,row.source_id,row.note]);
const detailsKey=(row:Evidence)=>JSON.stringify(Object.entries(row.details).sort(([a],[b])=>a<b?-1:a>b?1:0));
export function assessFitment(rows:Evidence[],suspect:(r:Evidence)=>boolean,reviewed?:ReadonlyMap<string,ReviewedNote>) {
  const groups=new Map<string,Evidence[]>();
  const undated=new Set<string>(),protectedKeys=new Set<string>();
  for(const row of rows) {
    if(row.model_year===null && row.verdict==='excluded' && row.decision!=='rejected')
      undated.add(JSON.stringify([row.part_id,row.make_key,row.model_key]));
    if(row.protected && row.original_year)
      protectedKeys.add(JSON.stringify([row.part_id,row.original_make,row.original_model,row.original_year]));
    const key=JSON.stringify([row.part_id,row.make_key,row.model_key,row.model_year]);
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(row);
  }
  return [...groups.values()].flatMap(group=>{
    const pending=group.filter(r=>r.decision==='pending' && r.reference_reason===null && r.model_year!==null);
    if(!pending.length) return [];
    const first=pending[0]!;
    const reasons=new Set<Reason>();
    if(protectedKeys.has(JSON.stringify([first.part_id,first.make_key,first.model_key,first.model_year]))) reasons.add('protected');
    if(undated.has(JSON.stringify([first.part_id,first.make_key,first.model_key]))) reasons.add('undated_exclusion');
    const bundles=new Map<string,Evidence[]>();
    const hints=[];
    for(const row of group) {
      if(row.linked || row.protected || row.decision!=='pending') reasons.add('protected');
      if(row.stale) reasons.add('stale');
      if(row.conflict) reasons.add('conflict');
      if(row.decision!=='pending') continue;
      if(row.verdict!=='fits') reasons.add(row.verdict);
      const reviewedNote=reviewed?.get(row.id);
      if(classifyNote(row)==='unresolved' && !reviewedNote) reasons.add('note');
      if(row.incomplete) reasons.add('incomplete');
      const hint=checkedGuidance(row)??(reviewedNote && checkedReviewedGuidance(row,reviewedNote));
      if(!hint || (hint.restriction && row.page!=='exact')) reasons.add('findings');
      else hints.push({details:row.details,hint:reviewedNote??hint});
      if(suspect(row) || modelRule(row.display_make,row.display_model)) reasons.add('name');
      if(Object.values(row.details).some(value=>typeof value!=='string' || /https?:|www\.|[<>@]/i.test(value))) reasons.add('unsafe_details');
      if(row.page==='mismatch') reasons.add('mismatch');
      if(row.verdict!=='fits') continue;
      const key=detailsKey(row);
      if(!bundles.has(key)) bundles.set(key,[]);
      bundles.get(key)!.push(row);
    }
    if(conflictingGuidance(hints)) reasons.add('conflict');
    // Each configuration needs its own evidence. A second, weaker page does
    // not disqualify direct evidence for exactly the same conditions.
    const conditions=[...bundles.values()].map(bundle=>{
      const direct=bundle.filter(r=>r.page==='exact' && !r.stale && !r.protected);
      if(!direct.length) for(const r of bundle) if(r.page!=='exact') reasons.add(r.page);
      const details=bundle[0]!.details,wording=fitmentWording(details);
      return {details,wording,claims:direct.map(r=>r.id),sources:[...new Set(direct.map(r=>r.source_id))]};
    });
    const outcome=!conditions.length?'no_positive':!reasons.size?'ready':
      reasons.size===1 && reasons.has('note')?'check_notes':'review';
    return [{first:first.id,part:first.part_id,make:first.make_key,model:first.model_key,year:first.model_year!,
      existing:first.matched_vehicle!==null,conditions,outcome,reasons:[...reasons].sort(),
      reminder:reminder(pending.map(classifyNote)),
      notes:[...new Set(pending.filter(r=>classifyNote(r)==='unresolved').map(noteKey))]}];
  });
}
