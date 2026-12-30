import { z } from 'zod';
import { yearBasis } from './claims.js';
import { checkCodes, checkReminder, researchRestrictions, restrictedCodes, restrictionText } from './checks.js';
import { needsEvidenceCheck } from './notes.js';

export const reviewedNote=z.strictObject({
  category:z.enum(['reference','other','version']),
  checks:z.array(z.enum(checkCodes)).max(checkCodes.length),
  restriction:z.enum(restrictedCodes).optional(),
  year_basis:z.enum(['listed','range']).optional(),
});
export type ReviewedNote=z.infer<typeof reviewedNote>;
const guidance=z.strictObject({
  basis:z.string().trim().max(600),
  checks:z.array(z.enum(checkCodes)).max(checkCodes.length),
  restriction:z.enum(researchRestrictions).optional(),
  year_basis:yearBasis.optional(),
});
type Hint=Pick<ReviewedNote,'checks'|'restriction'>;
type Observation={details:Record<string,string>;guidance?:unknown;findings?:string|null;
  model_year?:number|null;source_year_from?:number|null;source_year_to?:number|null;
  run_origin?:string|null;origin?:string|null;accessed_on?:string|null;
  page?:string;article_numbers?:string[]};

// A complete, registered article on an exact page can contain year-like
// segments. Exclude only that article from date parsing. Pure year and date
// shaped numbers still require an unambiguous justification.
function yearText(row:Observation,basis:string) {
  if(row.page!=='exact') return basis;
  const numbers=(row.article_numbers??[]).filter(n=>/\d/u.test(n) && (/\p{L}/u.test(n) || /\d{5}/u.test(n)));
  for(const number of numbers.sort((a,b)=>b.length-a.length)) {
    const code=number.trim().split(/\s*[-–—]\s*/u)
      .map(segment=>segment.replace(/[.*+?^{}$()|[\]\\]/g,'\\$&')).join('\\s*[-–—]\\s*');
    const pattern=new RegExp('(?<![\\p{L}\\p{N}–—-])'+code+'(?![\\p{L}\\p{N}–—-])','giu');
    basis=basis.replace(pattern,' ');
  }
  return basis;
}

const nonModelPeriod=/(?:текущ\p{L}* год|відкрит\p{L}* період|открыт\p{L}* период|(?:дат\p{L}*|год\p{L}*|рок\p{L}*|период|період) (?:выпуска|производства|випуску|виробництва|сборки|складання)|(?:по настоящее|до настоящего)|н\.в\.|с \d{4} (?:года )?без|\b(?:present|ongoing|production|manufactur\p{L}*|dates? of assembly|assembly dates?|build dates?|built (?:from|in|between)|made (?:from|in|between))\b)/iu;
const generationContext=/(?:\bgeneration\b|поколени\p{L}*|поколін\p{L}*)/iu;
const indirectYearEvidence=/(?:заголов|покупал|покупок|недавн\p{L}* покуп|год\p{L}* поколени\p{L}*|рок\p{L}* поколін\p{L}*|(?:соседн|друг|сусідн|інш)\p{L}* (?:артикул|детал|модел)\p{L}*|\b(?:purchased|generation years?|years? of (?:the )?generation|(?:adjacent|another|other|different) (?:article|part(?: number)?|model)s?|years? (?:shown )?in (?:the )?heading)\b)/iu;
const impreciseDate=/(?<!\d)(?:\d{4}[-/.]\d{1,2}(?!\d)|\d{1,2}[-/.]\d{4}(?!\d)|\d{4}-(?!\d)|\d{4}\/\d{4}(?!\d))/u;
const measuredNumber=/(?<![\p{L}\p{N}])\d{4}(?:-\d{4})?\s*(?:mm|мм|cm[3³]?|см[3³]?|cc|ml|мл|kg|кг|rpm|об\/мин|kw|квт)(?![\p{L}\p{N}])/giu;
const modelYearLabel=/(?<![\p{L}\p{N}])(?:model years?|модельн\p{L}* (?:год|рок|рік|річ)\p{L}*)\s*[:№]?\s*(\d{4}(?:-\d{4})?)(?![\p{L}\p{N}]|[-/.]\d)/giu;
const modelYearAbbreviation=/(?<![\p{L}\p{N}])MY\s*[:№]?\s*(\d{4}(?:-\d{4})?)(?![\p{L}\p{N}]|[-/.]\d)/gu;
const deniedModelYear=/(?:не модельн\p{L}* (?:год|рок|рік)\p{L}*|модельн\p{L}* (?:год|рок|рік)\p{L}* не (?:подтверж|підтвердж|указан|вказан|зазначен)|\bnot model years?\b)/iu;

function normalizedYearText(row:Observation,text:string) {
  return yearText(row,text).replace(/\s*[-–—]\s*/gu,'-');
}

function originalFindings(row:Observation) {
  const findings=row.findings??'';
  if(row.run_origin!=='codex_mcp' || !row.origin || !row.accessed_on) return findings;
  // MCP save adds origin and access date before the source observation.
  // Remove exactly that generated prefix, leaving dates in the evidence itself.
  const prefix=row.origin+' · '+row.accessed_on+' · ';
  return findings.startsWith(prefix)?findings.slice(prefix.length):findings;
}

function explicitModelYears(text:string) {
  return [...text.matchAll(modelYearLabel),...text.matchAll(modelYearAbbreviation)].map(m=>m[1]);
}

function yearPeriods(text:string) {
  return text.match(/(?<![\p{L}\p{N}])\d{4}(?:-\d{4})?(?![\p{L}\p{N}])/gu)??[];
}

// A page with production or indirect dates needs independently identified
// model years. A bare number in the rationale cannot override that evidence.
// Accept an explicitly labelled matching model year even when the page also
// documents the production period separately.
function supportedYear(row:Observation,kind:z.infer<typeof yearBasis>,basis:string) {
  const {source_year_from:from,source_year_to:to,model_year:year}=row;
  if(!from || !to || !year || year<from || year>to) return false;
  if(kind!=='listed' && kind!=='range') return false;
  if((kind==='listed')!==(from===to)) return false;
  if(nonModelPeriod.test(basis) || indirectYearEvidence.test(basis) || deniedModelYear.test(basis)) return false;
  const expected=from===to?String(from):from+'-'+to;
  const findings=normalizedYearText(row,originalFindings(row));
  if(deniedModelYear.test(findings) || indirectYearEvidence.test(findings)) return false;
  // Technical dimensions and displacement in findings are not year evidence.
  const dateFindings=findings.replace(measuredNumber,' ');
  const explicitPeriods=explicitModelYears(dateFindings);
  const observedPeriods=yearPeriods(dateFindings).filter(period=>period.split('-').every(y=>+y>=1886 && +y<=2200));
  const ambiguousFindings=nonModelPeriod.test(findings) || impreciseDate.test(dateFindings) ||
    explicitPeriods.length>0 || observedPeriods.some(period=>period!==expected) ||
    (observedPeriods.length>0 && generationContext.test(findings));
  if(ambiguousFindings && !explicitPeriods.includes(expected)) return false;
  const normalized=normalizedYearText(row,basis);
  const periods=yearPeriods(normalized);
  if(periods.length!==1 || periods[0]!==expected) return false;
  if(generationContext.test(normalized) && !explicitModelYears(normalized).includes(expected)) return false;
  // A bare year inside 2020-09, 03/2020 or an open interval is insufficient.
  return !impreciseDate.test(normalized);
}

const clauses={
  no_manual:/(?:исключены (?:автомобили|машины|версии) с МКПП|МКПП исключена|исключена МКПП|не подходит для (?:версий с )?МКПП)/iu,
  no_automatic:/(?:исключены (?:автомобили|машины|версии) с АКПП|АКПП исключена|исключена АКПП|не подходит для (?:версий с )?АКПП)/iu,
  manual_only_evidence:/(?:подтверждена (?:только )?МКПП|указана МКПП)[,;.]?\s*(?:для АКПП (?:нет данных|не подтверждено)|по АКПП нет данных)/iu,
  auto_only_evidence:/(?:подтверждена (?:только )?АКПП|указана АКПП)[,;.]?\s*(?:для МКПП (?:нет данных|не подтверждено)|по МКПП нет данных)/iu,
};

// Only remove an entire corroborated clause for this observation. A qualifier,
// a second exclusion or an unstructured doubt still needs review.
function questionable(text:string,details:Record<string,string>) {
  return needsEvidenceCheck(text,details) ||
    /(?:исключ|только|не (?:для|подтверж|совмест|указ|установ|совпад|входит)|нет (?:данных|подтверж)|под вопросом|неясн|противореч|расхожд|аналог|кросс|возможно|предполож|для других|без (?:кондиц|опци)|\b(?:only|without|not|except|uncertain|excluded)\b)/iu.test(text);
}
export function checkedGuidance(row:Observation):Hint|null {
  const parsed=guidance.safeParse(row.guidance);
  if(!parsed.success) return null;
  const {basis,checks,restriction,year_basis}=parsed.data;
  if(!year_basis || !supportedYear(row,year_basis,basis)) return null;
  const clause=restriction?clauses[restriction]:null;
  const phrases=(value:string)=>value.split(/(?<=[.!?;])\s+/u);
  const explains=(s:string)=>!!clause && clause.exec(s)?.[0]===s.replace(/[.;!]$/u,'');
  const strip=(value:string)=>phrases(value).filter(s=>!explains(s)).join(' ');
  if(clause && !phrases(basis).some(explains)) return null;
  if([basis,row.findings??''].some(s=>questionable(strip(s),row.details))) return null;
  return {checks,...(restriction && {restriction})};
}

// Local maintenance may explicitly review the year of an old observation.
// It cannot silently reinterpret a structured or contradictory result.
export function checkedReviewedGuidance(row:Observation,reviewed:ReviewedNote):Hint|null {
  if(row.page!=='exact' || !reviewed.year_basis || Object.keys(row.guidance??{}).length) return null;
  const {source_year_from:from,source_year_to:to}=row;
  if(!from || !to) return null;
  const confirmedPeriod=from===to?String(from):from+'-'+to;
  if(!supportedYear(row,reviewed.year_basis,confirmedPeriod) ||
    needsEvidenceCheck(row.findings??'',row.details)) return null;
  return reviewed;
}

export function conflictingGuidance(rows:{details:Record<string,string>;hint:Hint}[]) {
  const has=(code:NonNullable<Hint['restriction']>)=>rows.some(r=>r.hint.restriction===code);
  const manual=has('no_automatic') || has('manual_only_evidence');
  const auto=has('no_manual') || has('auto_only_evidence');
  if(manual && auto) return true;
  // An exclusion of one gearbox does not prove a fit for the other.
  return rows.some(({details})=>{
    const t=details.transmission?.trim();
    if(!t) return false;
    return (manual && !/^(?:МКПП|механика|механическая|manual|\d{0,2}MT)$/iu.test(t))
      || (auto && !/^(?:АКПП|автомат|автоматическая|automatic|\d{0,2}AT)$/iu.test(t));
  });
}

export function buyerHint(hints:Hint[]) {
  const codes=[...new Set(hints.map(h=>h.restriction))];
  const texts=codes.flatMap(code=>code?[restrictionText(code)]:[]);
  const check=checkReminder(hints.flatMap(h=>h.checks));
  if(check) texts.push(check);
  return texts.length?{ru:texts.map(t=>t.ru).join(' '),uk:texts.map(t=>t.uk).join(' ')}:null;
}
