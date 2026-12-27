import { relatedParts } from '../taxonomy/peers.js';
import type pg from 'pg';

export type Parameter = {
  id:string; name:string; kind:string; unit:string; options:string[]; common:boolean;
  identification:boolean; recommended:boolean; related:boolean; examples:string[]; aliases?:string[];
  global_aliases?:string[]; revision?:string; sort_order?:number; global_sort_order?:number;
};
type Attribute = {parameter:string;value:string;unit:string;source_urls:string[]};
export const termKey=(s:string)=>s.trim().replace(/\s+/g,' ').toLowerCase().replaceAll('ё','е');

export async function vocabulary(db:pg.Pool|pg.PoolClient,id:string,hints?:{type?:string;categories:string[]}) {
  const {rows}=await db.query<Parameter>(`${relatedParts}, usage AS (
    SELECT v.parameter_id, v.value, bool_or(by_type) AS by_type, count(*) AS n
    FROM peers JOIN specs.checked_values v USING(part_id)
    WHERE v.reviewed_at IS NOT NULL AND v.state='known' AND NOT v.stale
    GROUP BY v.parameter_id,v.value
  ), examples AS (
    SELECT parameter_id,bool_or(by_type) AS same_type,
      (array_agg(value ORDER BY by_type DESC,n DESC,value) FILTER (WHERE length(value)<=100))[1:8] AS terms
    FROM usage GROUP BY parameter_id
  )
  SELECT p.id,p.name,p.kind,p.unit,p.options,p.common,p.identification,p.revision,p.global_aliases,
    p.sort_order AS global_sort_order,coalesce(tp.sort_order,p.sort_order) AS sort_order,
    tp.type_id IS NOT NULL AS recommended,e.parameter_id IS NOT NULL AS related,
    CASE WHEN p.kind='text' AND NOT p.identification THEN coalesce(e.terms,'{}') ELSE '{}' END AS examples
  FROM specs.active_parameters p LEFT JOIN examples e ON e.parameter_id=p.id
  LEFT JOIN specs.type_parameters tp ON tp.parameter_id=p.id AND tp.type_id=(
    SELECT type_id FROM selected)
  ORDER BY recommended DESC,CASE WHEN tp.type_id IS NOT NULL THEN coalesce(tp.sort_order,p.sort_order) END,
    e.same_type DESC NULLS LAST,p.identification DESC,p.common DESC,coalesce(tp.sort_order,p.sort_order),lower(p.name),p.id`,[id,hints?.type,hints?.categories??[]]);
  for(const p of rows) p.examples=p.examples.filter((v,i,a)=>a.findIndex(x=>termKey(x)===termKey(v))===i);
  // A suggested classification may prioritize the vocabulary, but only a
  // saved assignment authorizes a manager's type-specific equivalence.
  if((await db.query("SELECT to_regclass('specs.current_terms') IS NOT NULL AS ready")).rows[0].ready) {
    const terms=await db.query(`SELECT t.label,t.parameter_id FROM taxonomy.part_type_assignments a
      JOIN specs.current_terms t ON t.type_id=a.type_id WHERE a.part_id=$1 AND t.parameter_id IS NOT NULL
      ORDER BY t.term_key`,[id]);
    for(const t of terms.rows) {
      const p=rows.find(p=>p.id===t.parameter_id);
      if(p && !matchParameter(rows,t.label)) (p.aliases??=[]).push(t.label);
    }
  }
  return rows;
}

export function searchVocabulary(parameters:Parameter[],drafts:{name:string;unit:string}[] = []) {
  const fields=[];
  const draft_fields=[];
  let remaining=14000;
  for(const item of drafts) {
    const size=JSON.stringify(item).length+1;
    if(remaining-size<12400) break;
    remaining-=size;
    draft_fields.push(item);
  }
  for(const p of parameters) {
    const aliases=[...(p.global_aliases??[]),...(p.aliases??[])].filter(s=>/^[\p{L}][\p{L}\p{M} ()\-/,]{1,79}$/u.test(s)).slice(0,5);
    const field={name:p.name,kind:p.kind,unit:p.unit||undefined,aliases:aliases?.length?aliases:undefined,
      options:p.kind==='boolean'?['Да','Нет']:p.options.length?p.options:undefined,
      examples:p.examples.length?p.examples:undefined,priority:p.recommended||p.related||undefined};
    const size=JSON.stringify(field).length+1;
    if(size>remaining) continue;
    remaining-=size;
    fields.push(field);
  }
  return {fields,...(draft_fields.length?{draft_fields}:{}),partial:fields.length<parameters.length||drafts.length>draft_fields.length};
}

const aliases=new Map([
  ['сторона установки','Сторона'],['цвет детали','Цвет'],['материал детали','Материал'],
  ['внешний диаметр','Наружный диаметр'],['вес нетто','Масса нетто'],
  ['oem название','Заводское название'],['название по каталогу производителя','Заводское название'],
  ['способ установки','Тип установки'],
]);

function withBuiltinAliases(names:Set<string>) {
  for(const [alias,name] of aliases) if(names.has(termKey(name))) names.add(termKey(alias));
  return names;
}

export async function deletedParameterNames(db:pg.Pool|pg.PoolClient):Promise<Set<string>> {
  const {rows}=await db.query<{label:string}>('SELECT label FROM specs.deleted_parameter_names');
  return withBuiltinAliases(new Set(rows.map(row=>termKey(row.label))));
}

export async function deletedTypeTerms(db:pg.Pool|pg.PoolClient,typeIds:string[]) {
  const result=new Map<string,Set<string>>();
  if(!typeIds.length) return result;
  const {rows}=await db.query<{type_id:string;label:string}>(`SELECT type_id,label FROM specs.deleted_type_terms
    WHERE type_id=ANY($1::uuid[])`,[typeIds]);
  for(const row of rows) {
    if(!result.has(row.type_id)) result.set(row.type_id,new Set());
    result.get(row.type_id)!.add(termKey(row.label));
  }
  return result;
}

export function deletedNamesForType(global:ReadonlySet<string>,types:Map<string,Set<string>>,typeId?:string|null) {
  const specific=typeId?types.get(typeId):undefined;
  return specific?.size?new Set([...global,...specific]):global;
}

export async function deletedParameterNamesForPart(db:pg.Pool|pg.PoolClient,partId:string) {
  const type=(await db.query<{type_id:string|null}>('SELECT type_id FROM taxonomy.part_type_assignments WHERE part_id=$1',[partId])).rows[0]?.type_id;
  const global=await deletedParameterNames(db);
  return deletedNamesForType(global,await deletedTypeTerms(db,type?[type]:[]),type);
}

// The stored research stays intact for history. Only current proposals omit
// names the manager has withdrawn, including the original spellings.
export function withoutDeletedAttributes<T>(items:T[],deleted:ReadonlySet<string>):T[] {
  return items.filter(item=>{
    const label=(item as {parameter?:unknown}|null)?.parameter;
    return typeof label!=='string' || !deleted.has(termKey(label));
  });
}

const units=new Map([['mm','мм'],['kg','кг'],['V','В'],['W','Вт']]);
const directions:Record<string,Map<string,string>>={
  'Сторона':new Map([['left','Левая'],['слева','Левая'],['right','Правая'],['справа','Правая'],['center','Центр']]),
  'Расположение':new Map([['front','Спереди'],['перед','Спереди'],['rear','Сзади'],['зад','Сзади']]),
};

export function matchParameter(parameters:Parameter[],name:string) {
  const find=(label:string)=>{
    const key=termKey(label),exact=parameters.filter(p=>termKey(p.name)===key);
    return exact.length?exact:parameters.filter(p=>p.global_aliases?.some(alias=>termKey(alias)===key));
  };
  const exact=find(name);
  const alias=aliases.get(termKey(name));
  const matches=exact.length || !alias ? exact : find(alias);
  return matches.length===1?matches[0]:undefined;
}

export function canonicalAttributes(parameters:Parameter[],attributes:Attribute[],deleted:ReadonlySet<string>=new Set()) {
  return attributes.map(a=>{
    // Preserve the original deleted label in research history so it cannot
    // be reintroduced by a normalization to an unrelated active label.
    if(deleted.has(termKey(a.parameter))) return a;
    const p=matchParameter(parameters,a.parameter);
    if(!p) return a;
    const row={...a,parameter:p.name};
    // Units are case-sensitive. Only equivalent spellings are interchangeable.
    if(row.unit!==p.unit) {
      if(units.get(row.unit)!==p.unit) return row;
      row.unit=p.unit;
    }
    if(p.kind==='number') {
      const numeric=row.value.replace(',','.');
      if(/^-?\d{1,15}(\.\d{1,8})?$/.test(numeric))
        row.value=numeric.replace(/^(-?)0+(?=\d)/,'$1').replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');
    } else {
      const options=p.kind==='boolean'?['Да','Нет']:p.kind==='choice'?p.options:p.examples;
      const match=options.filter(o=>termKey(o)===termKey(row.value));
      const direction=[p.name,...(p.global_aliases??[])].find(name=>Object.hasOwn(directions,name));
      const synonym=direction?directions[direction]!.get(termKey(row.value)):undefined;
      if(match.length===1) row.value=match[0]!;
      else if(synonym && options.includes(synonym)) row.value=synonym;
    }
    return row;
  });
}
