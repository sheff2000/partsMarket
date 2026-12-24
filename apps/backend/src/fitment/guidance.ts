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

// The page can cover other models. Only the rationale for this row can
// corroborate the boundaries. Never derive a model year from production.
function supportedYear(row:Observation,kind:z.infer<typeof yearBasis>,basis:string) {
  const {source_year_from:from,source_year_to:to,model_year:year}=row;
  if(!from || !to || !year || year<from || year>to) return false;
  if(kind!=='listed' && kind!=='range') return false;
  if((kind==='listed')!==(from===to)) return false;
  if(/(?:список|таблица|история) (?:недавних )?покупок|recently purchased/iu.test(row.findings??'')) return false;
  if(/текущ\p{L}* год|открыт\p{L}* период|заголов|дат\p{L}* (?:выпуска|производства)|по настоящее|н\.в\.|покупал|покупок|недавн\p{L}* покуп|год\p{L}* (?:выпуска|производства)|с \d{4} (?:года )?без|\b(?:present|ongoing|purchased|production)\b/iu.test(basis)) return false;
  const normalized=yearText(row,basis).replace(/\s*[-–—]\s*/gu,'-');
  const periods=normalized.match(/(?<![\p{L}\p{N}])\d{4}(?:-\d{4})?(?![\p{L}\p{N}])/gu);
  if(periods?.length!==1 || periods[0]!==(from===to?String(from):from+'-'+to)) return false;
  // A bare year inside 2020-09, 03/2020 or an open interval is insufficient.
  return !/(?<!\d)(?:\d{4}[-/.]\d{1,2}(?!\d)|\d{1,2}[-/.]\d{4}(?!\d)|\d{4}-(?!\d))/u.test(normalized);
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
  const raw=row.guidance;
  if(raw===undefined || (raw && typeof raw==='object' && !Array.isArray(raw) && !Object.keys(raw).length))
    return row.findings && needsEvidenceCheck(row.findings,row.details)?null:{checks:[]};
  const parsed=guidance.safeParse(raw);
  if(!parsed.success) return null;
  const {basis,checks,restriction,year_basis}=parsed.data;
  if(year_basis && !supportedYear(row,year_basis,basis)) return null;
  const clause=restriction?clauses[restriction]:null;
  const phrases=(value:string)=>value.split(/(?<=[.!?;])\s+/u);
  const explains=(s:string)=>!!clause && clause.exec(s)?.[0]===s.replace(/[.;!]$/u,'');
  const strip=(value:string)=>phrases(value).filter(s=>!explains(s)).join(' ');
  if(clause && !phrases(basis).some(explains)) return null;
  if([basis,row.findings??''].some(s=>questionable(strip(s),row.details))) return null;
  return {checks,...(restriction && {restriction})};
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
