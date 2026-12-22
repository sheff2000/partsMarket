import { storefrontSettings } from '../configuration/storefront.js';
import { retailOffers } from '../suppliers/preview-price.js';
import type pg from 'pg';
import { z } from 'zod';
import { preview } from '../preview/routes.js';

// Local pilot only. Both the primary identity and a current reviewed edition are required.
const pilot = [
  ['MAZDA','KB7W52111'], ['MAZDA','DFR552110'], ['HYUNDAI','86550NI000'],
  ['HONDA','04711TRTA90ZZ'], ['HONDA','04711TG7A50ZZ'],
];
const filter=z.string().max(500).optional();
export const query=z.strictObject({
  lang:z.enum(['uk','ru']).default('uk'), q:z.string().trim().max(120).default(''),
  page:z.coerce.number().int().min(1).max(1000).default(1),
  cat:z.uuid().optional(), brand:filter, type:filter, spec:z.string().max(2000).optional(),
  car:z.uuid().optional(), part:z.uuid().optional(),
});
type Query=z.infer<typeof query>;
type Row=pg.QueryResultRow;
const fields=(rows:Row[])=>rows.map(({name,value,unit,state})=>({name,value,unit,state}));
const specKey=(s:Row)=>JSON.stringify([s.name,s.value,s.unit]);

async function identities(c:pg.PoolClient,q:string,id?:string) {
  return (await c.query(`SELECT p.id,p.brand_id,b.name brand_name,n.number,
    p.revision part_revision,b.revision brand_revision,
    (SELECT max(CASE WHEN v.strict_key=catalog.strict_key($3) THEN 2 ELSE 1 END)
      FROM catalog.part_numbers v WHERE v.part_id=p.id AND
      (v.strict_key=catalog.strict_key($3) OR (v.search_key<>'' AND
       v.search_key=translate(catalog.strict_key($3),E'- \\t\\n\\r\\f\\013','')))) score
    FROM unnest($1::text[],$2::text[]) AS seed(brand,num)
    JOIN catalog.brands b ON catalog.strict_key(b.name)=catalog.strict_key(seed.brand) COLLATE "C"
    JOIN catalog.part_numbers n ON n.brand_id=b.id AND n.strict_key=catalog.strict_key(seed.num)
    JOIN catalog.parts p ON p.primary_number_id=n.id
    WHERE ($4::uuid IS NULL OR p.id=$4) ORDER BY score DESC NULLS LAST,b.name,n.number`,
    [pilot.map(x=>x[0]),pilot.map(x=>x[1]),q,id??null])).rows;
}

async function project(c:pg.PoolClient,key:Row,lang:string) {
  const {id,brand_id,brand_name,number,part_revision,brand_revision}=key;
  const result=await preview(c,id,{brand_id,brand_name,number,part_revision,brand_revision},true);
  const ru=result.card, uk=result.languages.find(l=>l.language==='uk')!.card!;
  const edition=result.languages.find(l=>l.language===lang && l.copy)??result.languages.find(l=>l.copy);
  if(!edition?.copy) return;
  const ruBlocks:string[]=edition.language===lang?[]:['copy'];
  // Keep conditions and exceptions together when a translation is incomplete.
  function block(name:'paths'|'media'|'identification'|'specifications'|'fitment'|'relations'):Row[] {
    if(lang==='ru') return ru[name];
    if(uk[name].length===ru[name].length) return uk[name];
    ruBlocks.push(name);
    return ru[name];
  }
  if(lang==='uk' && !uk.type && ru.type) ruBlocks.push('type');
  const media=block('media').filter(m=>m.local).map(m=>({
    image_url:'/api/images/'+id+'/'+m.image_url.split('/').pop(),kind:m.kind,main:m.main,
    reference:m.reference,caption:m.caption,view:m.view,callout:m.callout,regions:m.regions,
  }));
  return {
    id,brand:ru.brand,number,copy:edition.copy,ruBlocks,type:lang==='uk'?uk.type||ru.type:ru.type,
    paths:block('paths').map(({path,ids})=>({path,ids})),
    specifications:fields(block('specifications')),identification:fields(block('identification')),media,
    fitment:block('fitment').map(({make,model,generation,modification,market,year_from,year_to,verdict,certainty,details})=>{
      const {trim,body,engine,drive,transmission,equipment,production_from,production_to}=details;
      return {make,model,generation,modification,market,year_from,year_to,verdict,certainty,
        details:{trim,body,engine,drive,transmission,equipment,production_from,production_to}};
    }),
    relations:block('relations').map(({kind,brand,number,incoming,conditions,quantity,part_id})=>
      ({kind,brand,number,incoming,conditions,quantity,part_id})),
    names:result.languages.map(l=>l.copy?.name).filter(Boolean),score:key.score,
  };
}

export async function image(c:pg.PoolClient,id:string,item:string,thumb:boolean) {
  const [key]=await identities(c,'',id);
  if(!key) return;
  const card=await project(c,key,'ru');
  if(!card?.media.some(m=>m.image_url==='/api/images/'+id+'/'+item)) return;
  return (await c.query(`SELECT ${thumb?'thumbnail':'image'} bytes FROM media.items i
    JOIN media.files f ON f.digest=i.file_digest WHERE i.part_id=$1 AND i.id=$2`,[id,item])).rows[0]?.bytes;
}

export async function catalog(c:pg.PoolClient,q:Query) {
  const cards=[];
  for(const key of await identities(c,q.q)) {
    const card=await project(c,key,q.lang);
    if(card) cards.push(card);
  }
  if(q.part) {
    const found=cards.find(p=>p.id===q.part);
    if(!found) return;
    const {names,score,...card}=found;
    for(const r of card.relations) if(!cards.some(p=>p.id===r.part_id)) delete r.part_id;
    const offers=await retailOffers(c,[card.id]);
    return {card:{...card,offer:offers.get(card.id)}};
  }
  const links=(await c.query(`SELECT a.part_id,d.id,d.make,d.model,d.model_year AS year,a.certainty
    FROM fitment.active_links a JOIN vehicles.directory d ON d.id=a.vehicle_id
    WHERE a.part_id=ANY($1::uuid[]) ORDER BY d.make,d.model,d.model_year DESC`,[cards.map(p=>p.id)])).rows;
  const cars=[...new Map(links.map(({id,make,model,year})=>[id,{id,make,model,year}])).values()];
  const certainty=(id:string)=>links.find(l=>l.id===q.car && l.part_id===id)?.certainty;
  const categories=new Map<string,{id:string,parent:string|null,name:string,count:number}>();
  const specs=new Map<string,string>();
  const matched=cards.filter(p=>{
    const text=[p.brand,p.number,p.type,...p.names].join(' ').toLowerCase();
    return (!q.car || certainty(p.id)) && (p.score || q.q.toLowerCase().split(/\s+/).every(w=>text.includes(w)));
  });
  for(const p of matched) {
    const seen=new Set<string>();
    for(const {path,ids} of p.paths) ids.forEach((id:string,i:number)=>{
      if(seen.has(id)) return;
      seen.add(id);
      const count=(categories.get(id)?.count??0)+1;
      categories.set(id,{id,parent:ids[i-1]??null,name:path[i],count});
    });
    for(const s of p.specifications) if(s.value && specKey(s).length<=2000)
      specs.set(specKey(s),[s.name,s.value,s.unit].filter(Boolean).join(' · '));
  }
  const filtered=matched.filter(p=>(!q.cat || p.paths.some(a=>a.ids.includes(q.cat))) &&
    (!q.brand || p.brand===q.brand) && (!q.type || p.type===q.type) &&
    (!q.spec || p.specifications.some(s=>specKey(s)===q.spec)));
  const {page_size:size}=await storefrontSettings(c);
  const pages=Math.ceil(filtered.length/size);
  const current=Math.min(q.page,Math.max(1,pages));
  const page=filtered.slice((current-1)*size,current*size);
  const offers=await retailOffers(c,page.map(p=>p.id));
  return {cars,categories:[...categories.values()],brands:[...new Set(matched.map(p=>p.brand))],
    types:[...new Set(matched.map(p=>p.type).filter(Boolean))],specs:[...specs],
    total:filtered.length,page:current,pages,page_size:size,
    items:page.map(p=>({
      offer:offers.get(p.id),
      id:p.id,brand:p.brand,number:p.number,name:p.copy.name,ruBlocks:p.ruBlocks,
      specs:p.specifications.filter(s=>s.value).slice(0,2),
      image:p.media.find(m=>m.main)??p.media[0],candidate:p.score===1,certainty:certainty(p.id),
    }))};
}
