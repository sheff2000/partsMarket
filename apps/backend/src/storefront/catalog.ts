import { specConflicts } from '../specifications/conflicts.js';
import { deletedNamesForType, deletedParameterNames, deletedTypeTerms, withoutDeletedAttributes } from '../specifications/vocabulary.js';
import { definitions, typeTerms } from '../specifications/report.js';
import { applyProposalRules, noProposalRules, proposalRules } from '../specifications/proposal-rules.js';
import { vehicleDirectory, vehicleMatches } from './vehicles.js';
import { storefrontSettings } from '../configuration/storefront.js';
import { retailOffers } from '../suppliers/preview-price.js';
import type pg from 'pg';
import { z } from 'zod';
import { eligibleMedia, preview } from '../preview/routes.js';
import { localizeSpecs } from '../preview/translations.js';

const filter=z.string().max(500).optional();
export const query=z.strictObject({
  lang:z.enum(['uk','ru']).default('uk'), q:z.string().trim().max(120).default(''),
  page:z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(1),
  cat:z.uuid().optional(), brand:filter, type:filter, spec:z.string().max(2000).optional(),
  make:z.uuid().optional(),model:z.uuid().optional(),car:z.uuid().optional(),part:z.uuid().optional(),
}).refine(q=>[q.make,q.model,q.car].filter(Boolean).length<=1);
type Query=z.infer<typeof query>;
type Row=pg.QueryResultRow;
const fields=(rows:Row[])=>rows.map(({name,value,unit,state})=>({name,value,unit,state}));
const specKey=(s:Row)=>JSON.stringify([s.name,s.value,s.unit]);

async function project(c:pg.PoolClient,key:Row,lang:string) {
  const {id,brand_id,brand_name,number,part_revision,brand_revision}=key;
  const result=await preview(c,id,{brand_id,brand_name,number,part_revision,brand_revision},true);
  const ru=result.card, uk=result.languages.find(l=>l.language==='uk')!.card!;
  const edition=result.languages.find(l=>l.language===lang && l.copy)??result.languages.find(l=>l.copy);
  const ruBlocks:string[]=lang==='uk' && edition?.language==='ru'?['copy']:[];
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
    id,brand:ru.brand,number,copy:edition?.copy??null,copyLanguage:edition?.language,ruBlocks,type:lang==='uk'?uk.type||ru.type:ru.type,
    paths:block('paths').map(({path,ids})=>({path,ids})),
    specifications:fields(block('specifications')),identification:fields(block('identification')),media,
    fitment:block('fitment').map(({make,model,generation,modification,market,year_from,year_to,verdict,certainty,details,compatibility})=>{
      const {trim,body,engine,drive,transmission,equipment,production_from,production_to}=details;
      return {make,model,generation,modification,market,year_from,year_to,verdict,certainty,
        ...(compatibility?{compatibility:compatibility[lang]}:{}),
        details:{trim,body,engine,drive,transmission,equipment,production_from,production_to}};
    }),
    relations:block('relations').map(({kind,brand,number,incoming,conditions,conditions_uk,quantity,part_id})=>
      ({kind,brand,number,incoming,conditions:lang==='uk'?(conditions_uk??conditions):conditions,quantity,part_id})),
  };
}

export async function image(c:pg.PoolClient,id:string,item:string,thumb:boolean) {
  return (await c.query(`SELECT ${thumb?'f.thumbnail':'f.image'} bytes FROM (
    SELECT file_digest FROM media.gallery_items WHERE part_id=$1 AND id=$2 AND NOT stale AND ${eligibleMedia}
  ) i JOIN media.files f ON f.digest=i.file_digest
    JOIN catalog.public_parts p ON p.id=$1`,[id,item])).rows[0]?.bytes;
}

// The list never loads full previews, supplier records, editorial notes or image bytes.
const selection=`WITH RECURSIVE names AS MATERIALIZED (
    SELECT t.part_id,max(t.name) FILTER (WHERE t.language='uk') uk,max(t.name) FILTER (WHERE t.language='ru') ru
    FROM content.published_copies t
    WHERE ($3::uuid[] IS NULL OR t.part_id=ANY($3))
    GROUP BY t.part_id
  ), numbers AS (
    SELECT part_id,max(CASE WHEN strict_key=catalog.strict_key($1) THEN 2 ELSE 1 END) score
    FROM catalog.part_numbers WHERE $1<>'' AND (strict_key=catalog.strict_key($1)
      OR (search_key<>'' AND search_key=translate(catalog.strict_key($1),E'- \\t\\n\\r\\f\\013','')))
    GROUP BY part_id
  ), kinds AS (
    SELECT t.id,coalesce(nullif(tr.value,''),t.name) AS type,t.name AS original
    FROM taxonomy.part_types t LEFT JOIN content.card_translations tr ON $2='uk'
      AND tr.part_id IS NULL AND tr.context='Тип детали' AND tr.source=t.name
  ), matched AS MATERIALIZED (
    SELECT p.id,b.name brand,n.number,x.uk,x.ru,k.type,k.original,m.score
    FROM catalog.public_parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN names x ON x.part_id=p.id LEFT JOIN numbers m ON m.part_id=p.id
    LEFT JOIN taxonomy.part_type_assignments t ON t.part_id=p.id LEFT JOIN kinds k ON k.id=t.type_id
    WHERE ($3 IS NULL OR p.id=ANY($3))
      AND ($1='' OR m.score IS NOT NULL OR NOT EXISTS (
        SELECT FROM unnest($4::text[]) word WHERE strpos(lower(concat_ws(' ',b.name,n.number,k.type,k.original,x.uk,x.ru)),word)=0))
  )`;

type SelectionArgs=[search:string,lang:string,partIds:string[]|null,words:string[]];

async function specifications(c:pg.PoolClient,args:SelectionArgs) {
  const groups=new Map<string,Row[]>();
  // Without a text search the facets need only the selected vehicle's part IDs.
  const [search,lang,partIds]=args;
  const source=search?selection:`WITH matched AS (
    SELECT p.id,b.name AS brand,n.number FROM catalog.public_parts p
    JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE ($1::uuid[] IS NULL OR p.id=ANY($1))
  )`;
  const {rows}=await c.query<Row>(`${source}, reviewed AS (
      SELECT v.part_id,json_agg(json_build_object('name',p.name,'unit',p.unit,'state',v.state,
        'value',v.value,'identification',p.identification,'global_aliases',p.global_aliases)
        ORDER BY coalesce(tp.sort_order,p.sort_order),p.name,p.id) AS fields
      FROM specs.checked_values v JOIN specs.active_parameters p ON p.id=v.parameter_id
      JOIN matched m ON m.id=v.part_id
      LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=v.part_id
      LEFT JOIN specs.type_parameters tp ON tp.type_id=a.type_id AND tp.parameter_id=p.id
      WHERE v.reviewed_at IS NOT NULL AND NOT v.stale AND v.state NOT IN ('unknown','na')
      GROUP BY v.part_id
    )
    SELECT r.*,proposal.items,a.type_id FROM reviewed r JOIN matched m ON r.part_id=m.id
    JOIN catalog.parts p ON p.id=m.id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=r.part_id
    LEFT JOIN LATERAL (
      SELECT CASE WHEN seen_at IS NULL AND dismissed_at IS NULL THEN result->'attributes' END AS items
      FROM enrichment.runs WHERE part_id=m.id AND block='specifications' AND status='completed' AND brand_id=p.brand_id
        AND catalog.strict_key(brand)=catalog.strict_key(m.brand) AND catalog.strict_key(number)=catalog.strict_key(m.number)
      ORDER BY started_at DESC,id DESC LIMIT 1
    ) proposal ON true`,search?args:[partIds]);
  const deleted=await deletedParameterNames(c);
  const idsByType=[...new Set(rows.map(row=>row.type_id as string|null))];
  const typeIds=idsByType.filter((id):id is string=>!!id);
  const deletedTerms=await deletedTypeTerms(c,typeIds);
  const rules=await proposalRules(c,idsByType);
  const active=[...rules.values()].some(r=>r.ignored.length || r.mappings.length);
  const parameters=active?await definitions(c):[];
  const mappedTerms=active?await typeTerms(c,typeIds,parameters):new Map();
  for(const row of rows) {
    const items=Array.isArray(row.items)?applyProposalRules(
      withoutDeletedAttributes(row.items,deletedNamesForType(deleted,deletedTerms,row.type_id)),
      rules.get(row.type_id)??noProposalRules,parameters,row.type_id?mappedTerms.get(row.type_id):undefined):[];
    const conflicts=specConflicts(row.fields,items);
    groups.set(row.part_id,fields(row.fields.filter((s:Row)=>!s.identification &&
      !conflicts.includes(s.name.trim().replace(/\s+/g,' ').toLowerCase()))));
  }
  const untranslated=lang==='uk'?await localizeSpecs(c,groups):new Set<string>();
  const options=new Map<string,string>();
  for(const specs of groups.values()) for(const s of specs) if(s.value && specKey(s).length<=2000)
    options.set(specKey(s),[s.name,s.value,s.unit].filter(Boolean).join(' · '));
  return {groups,untranslated,options};
}

export async function catalog(c:pg.PoolClient,q:Query) {
  await c.query('SET LOCAL jit=off');
  if(q.part) {
    const key=(await c.query(`SELECT p.id,p.brand_id,b.name brand_name,n.number,
      p.revision part_revision,b.revision brand_revision FROM catalog.public_parts p
      JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE p.id=$1`,[q.part])).rows[0];
    if(!key) return;
    const card=await project(c,key,q.lang);
    const offers=await retailOffers(c,[card.id]);
    return {card:{...card,offer:offers.get(card.id)}};
  }
  const {page_size:size}=await storefrontSettings(c);
  if(q.cat) {
    const {rows:[category]}=await c.query<{unpublished:boolean}>(`SELECT NOT EXISTS(
      SELECT FROM taxonomy.published_categories p WHERE p.id=c.id) AS unpublished
      FROM taxonomy.categories c WHERE c.id=$1`,[q.cat]);
    if(category?.unpublished) return {category_unpublished:true,cars:[],categories:[],brands:[],types:[],specs:[],
      total:0,page:1,pages:0,page_size:size,items:[]};
  }
  const matches=await vehicleMatches(c,q);
  const args:SelectionArgs=[q.q,q.lang,matches?[...matches.keys()]:null,q.q.toLowerCase().split(/\s+/)];
  const {groups,untranslated,options}=await specifications(c,args);
  const ids=q.spec?[...groups].filter(([,rows])=>rows.some(s=>specKey(s)===q.spec)).map(([id])=>id):null;
  const {rows:[data]}=await c.query(`${selection}, paths AS (
      SELECT pc.part_id,pc.category_id FROM taxonomy.part_categories pc JOIN matched m ON m.id=pc.part_id
      JOIN taxonomy.published_categories c ON c.id=pc.category_id
      UNION SELECT p.part_id,c.parent_id FROM paths p JOIN taxonomy.categories c ON c.id=p.category_id
      WHERE c.parent_id IS NOT NULL
    ), categories AS (
      SELECT c.id,c.parent_id parent,coalesce(nullif(tr.value,''),c.name) AS name,count(*)::int AS count
      FROM paths p JOIN taxonomy.categories c ON c.id=p.category_id
      LEFT JOIN content.card_translations tr ON $2='uk' AND tr.part_id IS NULL AND tr.context='Рубрика' AND tr.source=c.name
      GROUP BY c.id,tr.value
    ), filtered AS MATERIALIZED (
      SELECT * FROM matched m WHERE ($5::uuid IS NULL OR EXISTS (
        SELECT FROM paths p WHERE p.part_id=m.id AND p.category_id=$5))
      AND ($6::text IS NULL OR brand=$6) AND ($7::text IS NULL OR type=$7)
      AND ($8::uuid[] IS NULL OR m.id=ANY($8))
    ), totals AS (
      SELECT count(*)::int total,ceil(count(*)::numeric/$9::int)::int pages FROM filtered
    ), results AS (
      SELECT * FROM filtered ORDER BY score DESC NULLS LAST,(uk IS NOT NULL OR ru IS NOT NULL) DESC,brand,number,id
      LIMIT $9 OFFSET (SELECT (least($10::bigint,greatest(1,pages))-1)*$9 FROM totals)
    )
    SELECT totals.*,
      ARRAY(SELECT DISTINCT brand FROM matched ORDER BY brand) brands,
      ARRAY(SELECT DISTINCT type FROM matched WHERE type IS NOT NULL ORDER BY type) types,
      (SELECT json_agg(c ORDER BY name,id) FROM categories c) categories,
      (SELECT json_agg(r ORDER BY score DESC NULLS LAST,(uk IS NOT NULL OR ru IS NOT NULL) DESC,brand,number,id)
        FROM results r) items FROM totals`,[...args,q.cat??null,q.brand??null,q.type??null,ids,size,q.page]);
  const page:Row[]=data.items??[];
  const partIds=page.map(p=>p.id);
  const offers=await retailOffers(c,partIds);
  const media=await c.query(`SELECT DISTINCT ON (part_id) part_id,id,decision='reference' AS reference
    FROM media.gallery_items WHERE part_id=ANY($1::uuid[]) AND NOT stale AND file_digest IS NOT NULL AND ${eligibleMedia}
    ORDER BY part_id,is_main DESC,display_index`,[partIds]);
  const images=new Map(media.rows.map(r=>[r.part_id,{image_url:'/api/images/'+r.part_id+'/'+r.id,reference:r.reference}]));
  const cars=await vehicleDirectory(c);
  return {cars,categories:data.categories??[],brands:data.brands,types:data.types,specs:[...options],
    total:data.total,page:Math.min(q.page,Math.max(1,data.pages)),pages:data.pages,page_size:size,
    items:page.map(p=>{
      const name=p[q.lang]||p.uk||p.ru||p.type;
      const ruBlocks=[];
      if(q.lang==='uk') {
        if(!p.uk && (p.ru || (p.type && p.type===p.original))) ruBlocks.push('copy');
        if(untranslated.has(p.id)) ruBlocks.push('specifications');
      }
      const nameLanguage=p[q.lang]?q.lang:p.uk?'uk':p.ru||p.type===p.original?'ru':q.lang;
      return {id:p.id,brand:p.brand,number:p.number,name,nameLanguage,ruBlocks,offer:offers.get(p.id),
        specs:(groups.get(p.id)??[]).filter(s=>s.value).slice(0,2),
        image:images.get(p.id),candidate:p.score===1,certainty:matches?.get(p.id)};
    })};
}
