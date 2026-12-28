import type pg from 'pg';
import { copySafe, copyTranslationSafe, type EditorialCopy } from './copy-quality.js';
import type { GeneratedCopy } from './template-copy.js';
import { editorialSpecification } from '../specifications/standard-translations.js';
import { fitmentPage } from '../fitment/report.js';
import { fitmentWording } from '../fitment/wording.js';
import { needsEvidenceCheck, noteKind } from '../fitment/notes.js';

export type SourceRef={id:string;revision:string};
export type SpecificationRef={parameter_id:string;parameter_revision:string;value_revision:string;run_id:string};
export type FitmentRef={id:string;revision:string;run_id:string;source_id:string;source_revision:string};
type SourceLink=SourceRef&{url:string;current:boolean};
type TextRun={id:string;actor:string;block:'text'|'translation';result:unknown};
type LanguageRow={part_id:string;language:'ru'|'uk';copy:EditorialCopy;revision:string;translated_from:string|null;
  brand:string;numbers:string[];runs:TextRun[];sources:SourceLink[];facts_conflict:boolean};
type Page={url:string;findings:string;original_name:string;brand:string;number:string;origin:string};
export type ResearchPair={copy:GeneratedCopy;ruRun:string;ukRun:string;actor:string;sourceRefs:SourceRef[];fitmentRefs:FitmentRef[];specificationRefs:SpecificationRef[]};
type ResearchAssessment={pair:ResearchPair|null;reasons:string[]};

// Select only untouched first drafts whose fields, writer, identity and write
// time identify a single completed research run. A later competing observation
// cannot inherit approval from an earlier draft.
const observations=`WITH selected AS (
  SELECT p.id,b.id AS brand_id,b.name AS brand,n.strict_key,n.number,
    ARRAY(SELECT x.strict_key FROM catalog.part_numbers x WHERE x.part_id=p.id ORDER BY x.strict_key) AS numbers
  FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
  JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE p.id=ANY($1::uuid[])
)
SELECT t.part_id,t.language,t.revision,t.translated_from,p.brand,p.numbers,
  jsonb_build_object('name',t.name,'aliases',t.aliases,'short_description',t.short_description,'description',t.description) AS copy,
  content.research_fact_conflict(p.id,concat_ws(E'\\n',t.name,t.short_description,t.description)) AS facts_conflict,
  coalesce(s.sources,'[]'::jsonb) AS sources,coalesce(r.runs,'[]'::jsonb) AS runs
FROM selected p JOIN content.part_texts t ON t.part_id=p.id AND t.language IN ('ru','uk')
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id',l.source_id,'revision',l.source_revision::text,'url',s.url,'current',
    l.source_revision=s.revision AND s.decision<>'rejected' AND s.brand_id=p.brand_id
      AND catalog.strict_key(s.brand_name)=catalog.strict_key(p.brand) AND catalog.strict_key(s.number)=p.strict_key)
    ORDER BY l.source_id) AS sources
  FROM content.text_sources l JOIN evidence.part_sources s ON s.id=l.source_id AND s.part_id=l.part_id
  WHERE l.part_id=p.id AND l.language=t.language
) s ON true
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id',r.id,'actor',r.started_by,'block',r.block,'result',r.result) ORDER BY r.id) AS runs
  FROM enrichment.runs r
  WHERE t.revision=1 AND t.reviewed_by IS NULL AND t.reviewed_at IS NULL AND r.part_id=p.id
    AND r.language=t.language AND r.block IN ('text','translation') AND r.status='completed' AND r.dismissed_at IS NULL
    AND r.origin IN ('api','codex_mcp') AND r.started_by=t.updated_by AND r.brand_id=p.brand_id
    AND catalog.strict_key(r.brand)=catalog.strict_key(p.brand) AND catalog.strict_key(r.number)=p.strict_key
    AND t.updated_at>=r.started_at AND t.updated_at<=r.finished_at+
      CASE WHEN r.origin='codex_mcp' THEN interval '5 seconds' ELSE interval '0 seconds' END
    AND r.result->>'name'=t.name AND r.result->'aliases'=to_jsonb(t.aliases)
    AND r.result->>'short_description'=t.short_description AND r.result->>'description'=t.description
    AND (r.block='text' OR (r.language='uk' AND r.input_revision=t.translated_from AND r.target_revision=0))
    AND NOT EXISTS(SELECT FROM enrichment.runs newer WHERE newer.part_id=p.id AND newer.language=t.language
      AND newer.block IN ('text','translation') AND newer.brand_id=p.brand_id
      AND catalog.strict_key(newer.brand)=catalog.strict_key(p.brand) AND catalog.strict_key(newer.number)=p.strict_key
      AND (newer.started_at,newer.id)>(r.started_at,r.id) AND (newer.status<>'completed' OR newer.dismissed_at IS NOT NULL
        OR newer.result IS DISTINCT FROM r.result))
) r ON true ORDER BY p.id,t.language`;

function strict(text:string) { return text.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g,'').toLowerCase(); }
function record(value:unknown):Record<string,unknown> {
  return value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:{};
}
function pageList(row:LanguageRow,run:TextRun):Page[]|null {
  const pages=record(run.result).sources;
  if(!Array.isArray(pages)||!pages.length||!row.sources.length||row.sources.some(s=>!s.current))return null;
  const observations:Page[]=[];
  for(const ref of row.sources) {
    const matches=pages.map(record).filter(p=>p.url===ref.url);
    if(matches.length!==1)return null;
    const p=matches[0]!;
    if(typeof p.brand!=='string'||strict(p.brand)!==strict(row.brand)||typeof p.number!=='string'||!row.numbers.includes(strict(p.number))||
      !['manufacturer','catalog','dealer'].includes(String(p.origin))||typeof p.findings!=='string'||!p.findings.trim()||
      typeof p.original_name!=='string')return null;
    observations.push(p as unknown as Page);
  }
  return observations.length===pages.length?observations:null;
}
const uncertaintyConflict=/(?:противореч|расхожд|неоднознач|не совпад|не подтвержд[её]н[а-я]*\s+(?:бренд|артикул|номер|назначение|идентич)|спорн[а-я]*\s+(?:артикул|номер|назначение)|ошибк[а-я]*\s+(?:артикул|номер|идентификац)|conflict|contradict|mismatch|ambiguous identity)/iu;
const serviceText=/(?:чернов[а-я]*|чернет[а-яіїєґ]*|не утвержд[её]н[а-я]*|не затверджен[а-яіїєґ]*|(?:начальная|служебная) версия|(?:менеджер[ау]|оператор[ау])\s+(?:провер|уточн)|(?:результат|ответ)\s+(?:ИИ|модел[иь])|поставщик|постачальник|в наличии|наявності|гарантиру|гаранту[єю])/iu;
function uncertain(run:TextRun) {
  const note=record(run.result).uncertainty;
  // Missing optional fields are not contradictions. Descriptions do not need
  // completeness in the other blocks, but a conflicting identity does matter.
  return typeof note==='string' && uncertaintyConflict.test(note
    .replace(/(?:противоречий|расхождений|неоднозначностей)\s+(?:нет|не обнаружено|не выявлено)|(?:no|without)\s+(?:conflicts|contradictions|mismatches)/giu,''));
}
const technical=(value:string)=>(value.match(/[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z]*\d+(?:[.,]\d+)*[A-Z0-9]*|\b[A-Z]{2,}\b/g)??[]).map(s=>s.replace(/(\d),(?=\d)/g,'$1.'));
function supported(copy:EditorialCopy,pages:Page[],row:LanguageRow) {
  const field=[copy.name,...copy.aliases,copy.short_description,copy.description];
  if(!copy.name.trim()||!copy.short_description.trim()||!copySafe(copy)||serviceText.test(field.join('\n')))return false;
  const sourceText=[row.brand,...row.numbers,...pages.flatMap(p=>[p.original_name,p.findings,p.brand,p.number])].join('\n');
  const evidence=new Set(technical(sourceText));
  if(concepts.slice(0,2).some(pattern=>field.join('\n').match(pattern)&&!sourceText.match(pattern)))return false;
  // VIN is an instruction to verify applicability, not an identified car.
  return technical(field.join('\n')).every(value=>value==='VIN'||evidence.has(value));
}
const concepts=[
  /(?<!\p{L})(?:лев(?:ый|ая|ое|ого|ой|ом|ым|ую)|лів(?:ий|а|е|ого|ої|ому|им|у)|слева|ліворуч|left|LH|LHD|левосторонн[а-я]+|лівосторонн[а-яіїєґ]+)(?!\p{L})/giu,
  /(?<!\p{L})(?:прав(?:ый|ая|ое|ого|ой|ом|ым|ую)|прав(?:ий|а|е|ого|ої|ому|им|у)|справа|праворуч|right|RH|RHD|правосторонн[а-яіїєґ]+)(?!\p{L})/giu,
  /(?<!\p{L})(?:только|лишь|тільки|лише|only)(?!\p{L})/giu,
  /(?<!\p{L})(?:без|without)(?!\p{L})/giu,
  /(?<!\p{L})(?:не|ні|кроме|крім|исключая|за винятком|except|not)(?!\p{L})/giu,
];
function sameMaterialWording(a:EditorialCopy,b:EditorialCopy) {
  return (['name','short_description','description'] as const).every(field=>
    concepts.every(pattern=>(a[field].match(pattern)?.length??0)===(b[field].match(pattern)?.length??0)));
}
function sameSources(a:SourceLink[],b:SourceLink[]) {
  return JSON.stringify(a.map(({id,revision})=>({id,revision})))===JSON.stringify(b.map(({id,revision})=>({id,revision})));
}
function assessPair(rows:LanguageRow[]):ResearchAssessment {
  const ru=rows.find(r=>r.language==='ru'),uk=rows.find(r=>r.language==='uk');
  if(!ru||!uk)return {pair:null,reasons:['text_pair']};
  if(ru.revision!=='1'||uk.revision!=='1'||uk.translated_from!==ru.revision)return {pair:null,reasons:['protected']};
  if(ru.runs.length!==1||uk.runs.length!==1)return {pair:null,reasons:['text_conflict']};
  const rr=ru.runs[0]!,ur=uk.runs[0]!;
  if(ru.facts_conflict||uk.facts_conflict)return {pair:null,reasons:['facts_conflict']};
  if(uncertain(rr)||uncertain(ur))return {pair:null,reasons:['text_uncertain']};
  if(!copyTranslationSafe(ru.copy,uk.copy)||!sameMaterialWording(ru.copy,uk.copy))return {pair:null,reasons:['text_translation']};
  const ruPages=pageList(ru,rr),ukPages=ur.block==='translation'&&sameSources(ru.sources,uk.sources)&&uk.sources.every(s=>s.current)?ruPages:pageList(uk,ur);
  if(!ruPages||!ukPages||!supported(ru.copy,ruPages,ru)||!supported(uk.copy,ukPages,uk))return {pair:null,reasons:['text_evidence']};
  const sourceRefs=[...new Map([...ru.sources,...uk.sources].map(({id,revision})=>[id,{id,revision}])).values()].sort((a,b)=>a.id.localeCompare(b.id));
  return {pair:{copy:{ru:ru.copy,uk:uk.copy},ruRun:rr.id,ukRun:ur.id,actor:rr.actor,sourceRefs,fitmentRefs:[],specificationRefs:[]},reasons:[]};
}

type SpecificationObservation=SpecificationRef&{part_id:string;name:string;kind:string;value:string;unit:string;sources:SourceRef[]};
async function addSpecifications(c:pg.PoolClient,assessments:Map<string,ResearchAssessment>) {
  const ids=[...assessments].filter(([,a])=>a.pair).map(([id])=>id);
  if(!ids.length)return;
  // Reuse only a reviewed, current value with matching original assertion and
  // page identity. Scope, unit and source pins must agree exactly.
  const rows=(await c.query<SpecificationObservation>(`SELECT v.part_id,d.id AS parameter_id,d.revision AS parameter_revision,
    v.revision AS value_revision,r.id AS run_id,d.name,d.kind,v.value,d.unit,
    coalesce((SELECT jsonb_agg(jsonb_build_object('id',l.source_id,'revision',l.source_revision::text) ORDER BY l.source_id)
      FROM specs.value_sources l WHERE l.part_id=v.part_id AND l.parameter_id=d.id),'[]'::jsonb) AS sources
    FROM specs.checked_values v JOIN specs.part_values raw USING(part_id,parameter_id)
    JOIN specs.active_parameters d ON d.id=v.parameter_id
    JOIN enrichment.runs r ON r.id=raw.run_id
    JOIN catalog.parts p ON p.id=v.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE v.part_id=ANY($1::uuid[]) AND v.reviewed_at IS NOT NULL AND NOT v.stale AND v.state='known'
      AND NOT d.identification AND d.kind IN ('number','choice')
      AND NOT content.research_fact_conflict(v.part_id,concat_ws(' ',v.value,d.unit))
      AND r.block='specifications' AND r.status='completed' AND r.dismissed_at IS NULL AND r.part_id=p.id
      AND r.brand_id=b.id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
      AND EXISTS(SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'attributes')='array'
        THEN r.result->'attributes' ELSE '[]' END) a
        WHERE (a->>'parameter'=d.name OR a->>'parameter'=ANY(d.global_aliases))
          AND a->>'value'=v.value AND a->>'unit'=d.unit AND coalesce(a->>'condition','')='' AND coalesce(a->>'basis','')<>''
          AND EXISTS(SELECT FROM specs.value_sources l WHERE l.part_id=v.part_id AND l.parameter_id=d.id)
          AND NOT EXISTS(SELECT FROM specs.value_sources l JOIN evidence.part_sources s ON s.id=l.source_id
            WHERE l.part_id=v.part_id AND l.parameter_id=d.id AND NOT EXISTS(
              SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'sources')='array'
                THEN r.result->'sources' ELSE '[]' END) page
              WHERE page->>'url'=s.url AND (a->'source_urls')?s.url AND catalog.strict_key(page->>'brand')=catalog.strict_key(b.name)
                AND EXISTS(SELECT FROM catalog.part_numbers pn WHERE pn.part_id=p.id AND pn.strict_key=catalog.strict_key(page->>'number'))
                AND page->>'origin' IN ('manufacturer','catalog','dealer') AND coalesce(page->>'findings','')<>''))
          AND NOT EXISTS(SELECT FROM jsonb_array_elements_text(a->'source_urls') AS u(value)
            WHERE NOT EXISTS(SELECT FROM specs.value_sources l JOIN evidence.part_sources s ON s.id=l.source_id
              WHERE l.part_id=v.part_id AND l.parameter_id=d.id AND s.url=u.value)))
    ORDER BY v.part_id,d.sort_order,d.name,d.id`,[ids])).rows;
  const groups=new Map<string,{ru:string[];uk:string[]}>();
  for(const row of rows) {
    const pair=assessments.get(row.part_id)?.pair;
    if(!pair||pair.specificationRefs.length>=3||!row.sources.length)continue;
    const wording=editorialSpecification(row.name,row.kind,row.value,row.unit);
    if(!wording) continue;
    const copy=[pair.copy.ru.short_description,pair.copy.ru.description].join(' ').toLowerCase().replace(/(\d),(?=\d)/g,'$1.');
    const value=(row.value+(row.unit?' '+row.unit:'')).toLowerCase().replace(/(\d),(?=\d)/g,'$1.');
    if(copy.includes(value))continue;
    if(!groups.has(row.part_id))groups.set(row.part_id,{ru:[],uk:[]});
    const group=groups.get(row.part_id)!;
    if(pair.copy.ru.description.length+group.ru.join(' ').length+wording.ru.length+20>6000||
      pair.copy.uk.description.length+group.uk.join(' ').length+wording.uk.length+20>6000)continue;
    group.ru.push(wording.ru+'.');
    group.uk.push(wording.uk+'.');
    pair.specificationRefs.push({parameter_id:row.parameter_id,parameter_revision:row.parameter_revision,
      value_revision:row.value_revision,run_id:row.run_id});
    for(const source of row.sources)if(!pair.sourceRefs.some(ref=>ref.id===source.id))pair.sourceRefs.push(source);
  }
  for(const [id,group] of groups) {
    const pair=assessments.get(id)!.pair!;
    pair.copy.ru.description=[pair.copy.ru.description,'Особенности\n'+group.ru.join(' ')].filter(Boolean).join('\n\n');
    pair.copy.uk.description=[pair.copy.uk.description,'Особливості\n'+group.uk.join(' ')].filter(Boolean).join('\n\n');
  }
}

// The fitment subsystem has already separated production dates from model
// years. A closed source-backed production period may appear as a catalogue
// reference even when no annual vehicle linkage is permissible.
async function addProductionReferences(c:pg.PoolClient,assessments:Map<string,ResearchAssessment>) {
  const ids=[...assessments].filter(([,a])=>a.pair).map(([id])=>id);
  if(!ids.length)return;
  const {rows,suspect}=await fitmentPage(c,ids);
  for(const row of rows) {
    const pair=assessments.get(row.part_id)?.pair;
    if(!pair||pair.fitmentRefs.length>=3||row.page!=='exact'||row.stale||row.conflict||row.protected||row.incomplete||suspect(row)||
      !['fits','uncertain'].includes(row.verdict)||row.decision!=='pending'||row.model_year!==null||row.reference_reason!=='missing_year'||!row.run_id)continue;
    const guidance=record(row.guidance),{production_from:from,production_to:to,...other}=row.details;
    if(guidance.year_basis!=='production'||typeof guidance.basis!=='string'||!from||!to||from>to||
      !/^\d{4}-(?:0[1-9]|1[0-2])(?:-\d{2})?$/.test(from)||!/^\d{4}-(?:0[1-9]|1[0-2])(?:-\d{2})?$/.test(to))continue;
    if(noteKind(row.note,row.make??row.display_make,row.model??row.display_model)==='unresolved'||
      needsEvidenceCheck(row.findings??'',row.details))continue;
    const normalize=(x:string)=>x.toLowerCase().replace(/\s+/g,' ');
    const phrase=normalize([row.make??row.display_make,row.model??row.display_model].join(' '));
    const supports=[guidance.basis,row.findings??''].every(value=>{
      const text=normalize(value);return text.includes(phrase)&&text.includes(from)&&text.includes(to);
    });
    if(!supports||rows.some(r=>r.part_id===row.part_id&&r.make_key===row.make_key&&r.model_key===row.model_key&&r.decision!=='rejected'&&
      r.id!==row.id&&(r.stale||r.conflict||r.verdict==='excluded')))continue;
    // Address conventional steering-rack codes explicitly. Unknown equipment
    // text must still pass the existing fitment wording validator as a whole.
    const equipment=other.equipment;
    let extra={ru:'',uk:''};
    if(equipment && /^(?:C-EPS|R-EPS|P-EPS|EPS)(?: (?:LHD|RHD))?$|^(?:LHD|RHD)$/.test(equipment)) {
      delete other.equipment;
      extra={ru:' Исполнение — '+equipment+'.',uk:' Виконання — '+equipment+'.'};
    }
    const wording=fitmentWording(other);
    if(!wording||![row.display_make,row.display_model].every(s=>/^[\p{L}\p{N} .-]+$/u.test(s)))continue;
    const vehicle=row.display_make+' '+row.display_model;
    const ru=['В каталоге для '+vehicle+' указан период выпуска '+from+'–'+to+'.',Object.keys(other).length?wording.ru:'',extra.ru.trim(),'Подберите исполнение по VIN.'].filter(Boolean).join(' ');
    const uk=['У каталозі для '+vehicle+' зазначено період випуску '+from+'–'+to+'.',Object.keys(other).length?wording.uk:'',extra.uk.trim(),'Доберіть виконання за VIN.'].filter(Boolean).join(' ');
    if(pair.copy.ru.description.includes(from)&&pair.copy.ru.description.includes(to))continue;
    if(pair.copy.ru.description.length+ru.length+2>6000||pair.copy.uk.description.length+uk.length+2>6000)continue;
    if(!copySafe({...pair.copy.ru,aliases:[],description:ru})||!copySafe({...pair.copy.uk,aliases:[],description:uk}))continue;
    pair.copy.ru.description=[pair.copy.ru.description,ru].filter(Boolean).join('\n\n');
    pair.copy.uk.description=[pair.copy.uk.description,uk].filter(Boolean).join('\n\n');
    const rev=(row as typeof row & {revision:string;source_revision:string});
    pair.fitmentRefs.push({id:row.id,revision:rev.revision,run_id:row.run_id,source_id:row.source_id,source_revision:rev.source_revision});
    if(!pair.sourceRefs.some(ref=>ref.id===row.source_id))pair.sourceRefs.push({id:row.source_id,revision:rev.source_revision});
  }
  for(const {pair} of assessments.values())if(pair)pair.sourceRefs.sort((a,b)=>a.id.localeCompare(b.id));
}

export async function researchCopies(c:pg.PoolClient,parts:string[]) {
  const rows=(await c.query<LanguageRow>(observations,[parts])).rows;
  const grouped=new Map<string,LanguageRow[]>();
  for(const row of rows){if(!grouped.has(row.part_id))grouped.set(row.part_id,[]);grouped.get(row.part_id)!.push(row);}
  const results=new Map([...grouped].map(([id,group])=>[id,assessPair(group)]));
  await addSpecifications(c,results);
  await addProductionReferences(c,results);
  return results;
}
