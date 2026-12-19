import type pg from 'pg';

type Parameter = {
  id:string; name:string; kind:string; unit:string; options:string[]; common:boolean;
  identification:boolean; recommended:boolean; related:boolean; examples:string[];
};
type Attribute = {parameter:string;value:string;unit:string;source_urls:string[]};
const key=(s:string)=>s.trim().replace(/\s+/g,' ').toLowerCase().replaceAll('ё','е');

// Compare terminology, never use another article as evidence. Count a part only once
// even if it shares several categories, and prefer the more specific type match.
export async function vocabulary(db:pg.Pool|pg.PoolClient,id:string,hints?:{type?:string;categories:string[]}) {
  const {rows}=await db.query<Parameter>(`WITH selected AS (
    SELECT coalesce((SELECT type_id FROM taxonomy.part_type_assignments WHERE part_id=$1),$2::uuid) AS type_id
  ), categories AS (
    SELECT category_id FROM taxonomy.part_categories WHERE part_id=$1
    UNION ALL SELECT unnest($3::uuid[]) WHERE NOT EXISTS(SELECT FROM taxonomy.part_categories WHERE part_id=$1)
  ), peers AS (
    SELECT part_id,bool_or(by_type) AS by_type FROM (
      SELECT b.part_id,true AS by_type FROM selected JOIN taxonomy.part_type_assignments b USING(type_id)
      UNION ALL
      SELECT b.part_id,false FROM categories JOIN taxonomy.part_categories b USING(category_id)
    ) matches WHERE part_id<>$1 GROUP BY part_id
  ), usage AS (
    SELECT v.parameter_id, v.value, bool_or(by_type) AS by_type, count(*) AS n
    FROM peers JOIN specs.checked_values v USING(part_id)
    WHERE v.reviewed_at IS NOT NULL AND v.state='known' AND NOT v.stale
    GROUP BY v.parameter_id,v.value
  ), examples AS (
    SELECT parameter_id,bool_or(by_type) AS same_type,
      (array_agg(value ORDER BY by_type DESC,n DESC,value) FILTER (WHERE length(value)<=100))[1:8] AS terms
    FROM usage GROUP BY parameter_id
  )
  SELECT p.id,p.name,p.kind,p.unit,p.options,p.common,p.identification,
    tp.type_id IS NOT NULL AS recommended,e.parameter_id IS NOT NULL AS related,
    CASE WHEN p.kind='text' AND NOT p.identification THEN coalesce(e.terms,'{}') ELSE '{}' END AS examples
  FROM specs.parameters p LEFT JOIN examples e ON e.parameter_id=p.id
  LEFT JOIN specs.type_parameters tp ON tp.parameter_id=p.id AND tp.type_id=(
    SELECT type_id FROM selected)
  ORDER BY recommended DESC,e.same_type DESC NULLS LAST,p.identification DESC,p.common DESC,lower(p.name),p.id`,[id,hints?.type,hints?.categories??[]]);
  for(const p of rows) p.examples=p.examples.filter((v,i,a)=>a.findIndex(x=>key(x)===key(v))===i);
  return rows;
}

export function searchVocabulary(parameters:Parameter[]) {
  const fields=[];
  let remaining=14000;
  for(const p of parameters) {
    const field={name:p.name,kind:p.kind,unit:p.unit||undefined,
      options:p.kind==='boolean'?['Да','Нет']:p.options.length?p.options:undefined,
      examples:p.examples.length?p.examples:undefined,priority:p.recommended||p.related||undefined};
    const size=JSON.stringify(field).length+1;
    if(size>remaining) continue;
    remaining-=size;
    fields.push(field);
  }
  return {fields,partial:fields.length<parameters.length};
}

const aliases=new Map([
  ['сторона установки','Сторона'],['цвет детали','Цвет'],['материал детали','Материал'],
  ['внешний диаметр','Наружный диаметр'],['вес нетто','Масса нетто'],
  ['oem название','Заводское название'],['название по каталогу производителя','Заводское название'],
  ['способ установки','Тип установки'],
]);
const units=new Map([['mm','мм'],['kg','кг'],['V','В'],['W','Вт']]);
const directions:Record<string,Map<string,string>>={
  'Сторона':new Map([['left','Левая'],['слева','Левая'],['right','Правая'],['справа','Правая'],['center','Центр']]),
  'Расположение':new Map([['front','Спереди'],['перед','Спереди'],['rear','Сзади'],['зад','Сзади']]),
};

export function matchParameter(parameters:Parameter[],name:string) {
  const find=(label:string)=>parameters.filter(p=>key(p.name)===key(label));
  const exact=find(name);
  const alias=aliases.get(key(name));
  const matches=exact.length || !alias ? exact : find(alias);
  return matches.length===1?matches[0]:undefined;
}

export function canonicalAttributes(parameters:Parameter[],attributes:Attribute[]) {
  return attributes.map(a=>{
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
      const match=options.filter(o=>key(o)===key(row.value));
      const synonym=Object.hasOwn(directions,p.name)?directions[p.name]!.get(key(row.value)):undefined;
      if(match.length===1) row.value=match[0]!;
      else if(synonym && options.includes(synonym)) row.value=synonym;
    }
    return row;
  });
}
