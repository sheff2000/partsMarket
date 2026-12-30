import { createHash } from 'node:crypto';
import type pg from 'pg';
import { parkedResearch, resumableResearch } from '../enrichment/status.js';

type Row=pg.QueryResultRow;
type Card={brand:string;number:string;type:string|null;paths:Row[];identification:Row[];specifications:Row[];media:Row[];fitment:Row[];relations:Row[]};
type Phrase={key:string;block:string;context:string;source:string;shared:boolean;value:string;revision:string;draft:string};
const digest=(items:unknown)=>createHash('sha256').update(JSON.stringify(items)).digest('hex');

// Preserve numbers and technical identifiers, including leading zeros and hyphens.
export function sameIdentifiers(source:string,text:string) {
  const tokens=(value:string)=>value.match(/[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+|[A-Z]*\d+(?:[.,]\d+)*[A-Z0-9]*|\b[A-Z]{2,}\b/g)??[];
  return JSON.stringify(tokens(source))===JSON.stringify(tokens(text));
}

// Enumerate only fields already cleared for the buyer. A missing translation drops the
// complete assertion, so an applicability restriction cannot disappear from a positive claim.
function project<T extends Card>(card:T,ukNames:string[],translate:(block:string,context:string,source:string,shared:boolean)=>string,
    ukConditions:(string|undefined)[]=[],literalParameters:string[]=[]) {
  const copy=structuredClone(card);
  const rows=(items:Row[],block:string,apply:(row:Row,field:(obj:Row,key:string,label:string,shared?:boolean)=>void,index:number)=>void)=>{
    return items.filter((row,index)=>{
      let complete=true;
      const field=(obj:Row,key:string,label:string,shared=false)=>{
        const source=obj[key];
        if(!source || !/\p{L}/u.test(source)) return;
        // Keep commercial designations, OEM codes and international abbreviations as entered.
        if(!/\p{Script=Cyrillic}/u.test(source) && (/^[A-Z0-9./+;:,() -]+$/.test(source) ||
          ['Комплектация','Поколение','Двигатель','Модификация','Рынок'].includes(label))) return;
        if(key==='unit' && /^(мм|см|м|км|г|кг|л|мл|мм²|см²|м²|м³|см³|шт\.?)$/i.test(source)) return;
        const value=translate(block,label,source,shared);
        if(!value) complete=false;
        obj[key]=value;
      };
      apply(row,field,index);
      return complete;
    });
  };
  if(copy.type) copy.type=translate('classification','Тип детали',copy.type,true)||null;
  copy.paths=copy.paths.filter(item=>{
    item.path=item.path.map((name:string)=>translate('classification','Рубрика',name,true));
    return item.path.every(Boolean);
  });
  for(const group of ['identification','specifications'] as const) {
    copy[group]=rows(copy[group],group,(row,field)=>{
      const parameter=row.name;
      field(row,'name','Параметр',true);
      const literal=group==='identification' && (parameter==='Производитель' || parameter==='Заводское название' || literalParameters.includes(parameter));
      if(row.state!=='absent' && !literal) field(row,'value','Значение · '+parameter,group==='specifications');
      field(row,'unit','Единица измерения',true);
    });
  }
  copy.media=rows(copy.media,'media',(row,field)=>{
    field(row,'caption','Подпись к изображению');
    field(row,'view','Ракурс',true);
  });
  copy.fitment=rows(copy.fitment,'fitment',(row,field)=>{
    field(row,'generation','Поколение');
    field(row,'market','Рынок',true);
    field(row,'modification','Модификация');
    field(row.details,'trim','Комплектация');
    field(row.details,'body','Кузов',true);
    field(row.details,'engine','Двигатель');
    field(row.details,'drive','Привод',true);
    field(row.details,'transmission','Коробка передач',true);
    field(row.details,'equipment','Оснащение');
    field(row,'note','Условия применяемости');
  });
  if(copy.fitment.length!==card.fitment.length) copy.fitment=[];
  copy.relations=rows(copy.relations,'relations',(row,field,index)=>{
    if(ukNames[index]) row.name=ukNames[index];
    else if(ukConditions[index]!==undefined) delete row.name;
    else field(row,'name','Название связанной детали');
    if(ukConditions[index]!==undefined) row.conditions=ukConditions[index];
    else field(row,'conditions','Условия связи');
  });
  return copy;
}

// Batch the same reviewed dictionary lookups for catalog facets and summaries.
export async function localizeSpecs(c:pg.PoolClient,groups:Map<string,Row[]>) {
  const keys=new Set<string>();
  const translate=(id:string,specifications:Row[],values?:Map<string,string>)=>{
    const card={brand:'',number:'',type:null,paths:[],identification:[],specifications,media:[],fitment:[],relations:[]};
    return project(card,[],(_block,context,source,shared)=>{
      const key=digest([shared?null:id,context,source]);
      keys.add(key);
      return values?values.get(key)??'':source;
    }).specifications;
  };
  for(const [id,rows] of groups) translate(id,rows);
  const saved=keys.size?(await c.query('SELECT phrase_key,value FROM content.card_translations WHERE phrase_key=ANY($1::text[])',[[...keys]])).rows:[];
  const values=new Map(saved.map(r=>[r.phrase_key,r.value]));
  const untranslated=new Set<string>();
  for(const [id,rows] of groups) {
    const translated=translate(id,rows,values);
    if(translated.length===rows.length) groups.set(id,translated);
    else untranslated.add(id);
  }
  return untranslated;
}

export async function localize<T extends Card>(c:pg.PoolClient,id:string,card:T,ukNames:string[],ukConditions:(string|undefined)[]=[],literalParameters:string[]=[],storefront=false,actor?:string) {
  const fields=new Map<string,Phrase>();
  function phrase(block:string,context:string,source:string,shared:boolean) {
    const key=digest([shared?null:id,context,source]);
    if(!fields.has(key)) fields.set(key,{key,block,context,source,shared,value:'',revision:'0',draft:''});
    return fields.get(key)!;
  }
  project(card,ukNames,(...args)=>phrase(...args).source,ukConditions,literalParameters);
  const items=[...fields.values()];
  if(items.length) {
    const saved=await c.query('SELECT phrase_key,value,revision FROM content.card_translations WHERE phrase_key=ANY($1::text[])',[[...fields.keys()]]);
    for(const r of saved.rows) Object.assign(fields.get(r.phrase_key)!,{value:r.value,revision:r.revision});
    const drafts=storefront?{rows:[]} : await c.query(`SELECT DISTINCT ON (d.item->>'key') d.item FROM enrichment.runs r
      CROSS JOIN LATERAL jsonb_array_elements(r.result->'phrases') d(item)
      WHERE r.part_id=$1 AND r.block='localization' AND r.status='completed' AND r.dismissed_at IS NULL
        AND r.brand_id=(SELECT brand_id FROM catalog.parts WHERE id=$1) AND r.number=$2 AND r.brand=$3
      ORDER BY d.item->>'key',r.started_at DESC`,[id,card.number,card.brand]);
    for(const {item} of drafts.rows) {
      const entry=fields.get(item.key);
      if(entry && !entry.value && entry.revision===item.revision) entry.draft=item.text;
    }
  }
  const latest=storefront?undefined:(await c.query(`SELECT r.status,r.error,r.model,r.phrase_token,
    enrichment.run_expired(r.id,r.dispatched_at) AS expired,${parkedResearch('r')} AS parked,
    ${resumableResearch('r','$4')} AS resume_allowed FROM enrichment.runs r
    WHERE r.part_id=$1 AND r.block='localization' AND r.brand=$2 AND r.number=$3 ORDER BY r.started_at DESC,r.id DESC LIMIT 1`,
    [id,card.brand,card.number,actor??null])).rows[0];
  const batch:Phrase[]=[];
  let size=0;
  // Repeated reads during dispatch can order equal-valued source rows differently.
  for(const item of items.filter(t=>!t.value && !t.draft).sort((a,b)=>a.key.localeCompare(b.key))) {
    size+=item.source.length+item.context.length;
    if(batch.length && (batch.length>=40 || size>4500)) break;
    batch.push(item);
  }
  const token=batch.length?digest(batch.map(t=>[t.key,t.revision])):null;
  const translations={items,token,count:batch.length,running:latest?.status==='running' && !latest.expired && !latest.parked,
    parked:!!latest?.parked,resume_allowed:!!latest?.resume_allowed && latest.phrase_token===token,model:latest?.model??null,
    error:latest?.status==='failed'?latest.error:latest?.status==='running' && latest.expired?'Время ожидания истекло.':''};
  return {uk:project(card,ukNames,(...args)=>phrase(...args).value,ukConditions,literalParameters),translations};
}
