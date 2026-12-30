import { specConflicts } from '../specifications/conflicts.js';
import { deletedParameterNamesForPart, vocabulary, withoutDeletedAttributes } from '../specifications/vocabulary.js';
import { applyProposalRules, proposalRulesForPart } from '../specifications/proposal-rules.js';
import { localize, sameIdentifiers } from './translations.js';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { previewPriceUah } from '../suppliers/preview-price.js';
import { lockEvidence, readContent } from '../content/routes.js';
import { copySafe, copyFormatError } from '../content/copy-quality.js';
import { publishedFitment } from '../fitment/wording.js';

const uuid=z.uuid().transform(id=>id.toLowerCase());
const revision=z.string().regex(/^[1-9]\d{0,18}$/);
const field=(max:number)=>z.string().trim().max(max).refine(s=>!s.includes('\0')).transform(s=>s.replace(/\s+/g,' '));
const phraseKey=z.string().regex(/^[a-f0-9]{64}$/);
const translationsEdit=z.strictObject({
  part_revision:revision,brand_revision:revision,
  items:z.array(z.strictObject({key:phraseKey,revision:z.union([revision,z.literal('0')]),value:field(2400).refine(Boolean)}))
    .min(1).max(100).refine(items=>new Set(items.map(t=>t.key)).size===items.length),
});
const edit=z.strictObject({
  revision:z.union([revision,z.literal('0')]),part_revision:revision,brand_revision:revision,text_revision:revision,
  title:field(200),description:field(500),
});
type Identity=Awaited<ReturnType<typeof lockEvidence>>;
const clean=(s:string)=>s.trim().replace(/\s+/g,' ');
function shorten(s:string,limit:number) {
  const chars=Array.from(clean(s));
  if(chars.length<=limit) return chars.join('');
  const line=chars.slice(0,limit-1).join('');
  return (line.lastIndexOf(' ')>limit*0.65?line.slice(0,line.lastIndexOf(' ')):line)+'…';
}

async function editions(c:pg.PoolClient,id:string,key:Identity) {
  const {texts,generated:derived}=await readContent(c,id,key);
  const published=(await c.query('SELECT * FROM content.published_copies WHERE part_id=$1',[id])).rows;
  const rows=(await c.query('SELECT language,title,description,text_revision,revision FROM content.part_seo WHERE part_id=$1',[id])).rows;
  const slug=Array.from((key.brand_name+' '+key.number).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu,'-')).slice(0,100).join('').replace(/^-|-$/g,'');
  return ['ru','uk'].map(language=>{
    const row=texts.find(r=>r.language===language);
    const edition=published.find(r=>r.language===language);
    const copy=edition ? {
      name:edition.name,summary:edition.short_description,description:edition.description,
    }:null;
    const saved=rows.find(r=>r.language===language);
    const manual=!!(saved?.title || saved?.description);
    const stale=manual && (!copy || edition?.generated || saved.text_revision!==edition?.revision ||
      !copySafe({name:saved.title,aliases:[],short_description:saved.description,description:''}));
    const name=' '+clean(copy?.name??'').toLowerCase()+' ';
    const suffix=[key.brand_name,key.number].filter(s=>!name.includes(' '+clean(s).toLowerCase()+' ')).join(' ');
    const generated=copy?{
      title:clean([copy.name,suffix].filter(Boolean).join(' — ')),description:shorten(copy.summary,160),
    }:null;
    return {language,copy,generated:!!edition?.generated,status:copy?'reviewed':row?.status==='stale'?'stale':row?'draft':derived?.stored_active?'stale':'missing',
      text_revision:edition?.revision??row?.revision,sources:edition?.source_count??0,
      seo:{generated,stale,revision:saved?.revision??'0',title:saved?.title??'',description:saved?.description??'',
        path:'/'+language+'/parts/'+(slug?slug+'-':'')+id}};
  });
}

export const eligibleMedia=`decision IN ('exact','reference') AND rights='allowed' AND rights_note<>'' AND (file_digest IS NOT NULL OR image_url<>'')`;

export async function preview(c:pg.PoolClient,id:string,key:Identity,storefront=false,actor?:string) {
  await c.query('SET LOCAL jit=off');
  const languages=await editions(c,id,key);
  const info=(await c.query(`SELECT t.name AS type,EXISTS(SELECT FROM taxonomy.pending WHERE part_id=$1) AS pending,
    d.deferred_at,d.reason AS deferred_reason FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id LEFT JOIN catalog.part_deferrals d ON d.part_id=p.id WHERE p.id=$1`,[id])).rows[0];
  const paths=(await c.query(`WITH RECURSIVE paths AS (
    SELECT c.parent_id,ARRAY[c.id] AS ids,ARRAY[c.name] AS path,a.is_primary FROM taxonomy.part_categories a
    JOIN ${storefront?'taxonomy.published_categories':'taxonomy.categories'} c ON c.id=a.category_id WHERE a.part_id=$1
    UNION ALL SELECT c.parent_id,c.id||p.ids,c.name||p.path,p.is_primary FROM paths p JOIN taxonomy.categories c ON c.id=p.parent_id
  ) SELECT path,is_primary${storefront?",ids":""} FROM paths WHERE parent_id IS NULL ORDER BY is_primary DESC,path`,[id])).rows;

  const specs=(await c.query(`SELECT p.name,p.unit,p.identification,p.global_aliases,v.state,v.value,v.stale,v.reviewed_at IS NULL AS pending
    FROM specs.checked_values v JOIN specs.active_parameters p ON p.id=v.parameter_id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=v.part_id
    LEFT JOIN specs.type_parameters tp ON tp.type_id=a.type_id AND tp.parameter_id=p.id
    WHERE v.part_id=$1 AND v.state<>'unknown' ORDER BY coalesce(tp.sort_order,p.sort_order),p.name,p.id`,[id])).rows;
  const proposal=(await c.query(`SELECT CASE WHEN seen_at IS NULL AND dismissed_at IS NULL THEN result->'attributes' END AS items FROM enrichment.runs
    WHERE part_id=$1 AND block='specifications' AND status='completed' AND brand_id=$2
    AND catalog.strict_key(brand)=catalog.strict_key($3) AND catalog.strict_key(number)=catalog.strict_key($4)
    ORDER BY started_at DESC,id DESC LIMIT 1`,
    [id,key.brand_id,key.brand_name,key.number])).rows[0];
  const rules=Array.isArray(proposal?.items)?await proposalRulesForPart(c,id):null;
  const proposalItems=Array.isArray(proposal?.items) && rules
    ?applyProposalRules(withoutDeletedAttributes<pg.QueryResultRow>(proposal.items,await deletedParameterNamesForPart(c,id)),
      rules,rules.ignored.length || rules.mappings.length?await vocabulary(c,id):[]):[];
  const conflicts=specConflicts(specs,proposalItems);
  const media=(await c.query(`SELECT id,kind,caption,image_url,file_digest,callout,view,stale,is_main,width,height,
    derived_from,parent_callout,region,decision='pending' AS pending,
    ${eligibleMedia} AS eligible,
    decision='reference' AS reference,decision IN ('exact','reference') AND rights<>'allowed' AS restricted
    FROM media.gallery_items WHERE part_id=$1 AND decision<>'rejected' ORDER BY display_index`,[id])).rows;
  const withAutomation=storefront && (await c.query("SELECT to_regclass('fitment.changes') IS NOT NULL AS ready")).rows[0].ready;
  const cars=(await c.query(`SELECT f.display_make AS make,f.display_model AS model,
    coalesce(f.details->>'generation','') AS generation,coalesce(f.details->>'modification','') AS modification,
    coalesce(f.details->>'market','') AS market,f.model_year AS year_from,f.model_year AS year_to,
    f.details-'generation'-'market'-'modification' AS details,f.verdict,f.stale,f.conflict,f.decision='pending' AS pending,
    a.certainty,f.note${withAutomation?',change.public_text':''}
    FROM fitment.review_claims f LEFT JOIN fitment.active_links a ON a.part_id=f.part_id AND a.vehicle_id=f.vehicle_id
    ${withAutomation?'LEFT JOIN fitment.changes change ON change.claim_id=f.id AND change.revision_after=f.revision':''}
    WHERE f.part_id=$1 AND f.decision<>'rejected' AND f.reference_reason IS NULL ORDER BY make,model,year_from,f.verdict,f.id`,[id])).rows;
  const current=(r:pg.QueryResultRow)=>!r.pending && !r.stale && !r.conflict;
  const visibleCars=cars.filter(r=>current(r) && (r.verdict==='excluded' || r.certainty));
  // Look up an unresolved opposite proposal on either endpoint, including variants of a number.
  const links=(await c.query(`WITH edges AS (
    SELECT r.kind,r.conditions,r.quantity,r.stale,r.decision='pending' AS pending,r.part_id<>$1 AS incoming,
      CASE WHEN r.part_id=$1 THEN r.target_id ELSE r.part_id END AS other,
      CASE WHEN r.part_id=$1 THEN r.other_key ELSE r.owner_key END AS identity_key,
      r.brand AS reference_brand,r.number AS reference_number,
      r.decision='confirmed' AND (r.opposed OR r.owner_key=r.other_key) AS conflict,change.public_text
    FROM relations.resolved_claims r LEFT JOIN relations.changes change ON change.claim_id=r.id AND change.revision_after=r.revision
    WHERE (r.part_id=$1 OR r.target_id=$1) AND r.decision<>'rejected'
  ) SELECT e.*,
    CASE WHEN $2 AND d.part_id IS NOT NULL THEN e.reference_brand ELSE coalesce(b.name,e.reference_brand) END AS brand,
    CASE WHEN $2 AND d.part_id IS NOT NULL THEN e.reference_number ELSE coalesce(n.number,e.reference_number) END AS number,
    ($2 AND d.part_id IS NOT NULL) AS other_deferred,
    labels.ru,labels.uk
    FROM edges e LEFT JOIN catalog.parts t ON t.id=e.other LEFT JOIN catalog.brands b ON b.id=t.brand_id
    LEFT JOIN catalog.part_numbers n ON n.id=t.primary_number_id
    LEFT JOIN catalog.part_deferrals d ON d.part_id=e.other AND d.deferred_at IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT max(x.name) FILTER (WHERE x.language='ru') AS ru,max(x.name) FILTER (WHERE x.language='uk') AS uk
      FROM content.published_copies x WHERE x.part_id=e.other
    ) labels ON true WHERE NOT $2 OR d.part_id IS NULL OR NOT e.incoming
    ORDER BY e.kind,b.name,n.number,e.conditions,e.quantity,e.incoming`,[id,storefront])).rows;

  const stats=(rows:pg.QueryResultRow[])=>({
    pending:rows.filter(r=>r.pending && !r.stale).length,stale:rows.filter(r=>r.stale).length,
    conflicts:rows.filter(r=>r.conflict).length,
  });
  // Whitelist buyer-facing fields. No supplier prices, staff, evidence, internal notes or draft values.
  const allowed=media.filter(r=>current(r) && r.eligible);
  const main=allowed.find(r=>r.is_main && r.file_digest)??allowed.find(r=>r.file_digest);
  // Collapse equivalent observations on the buyer's card. Distinct
  // directions and conditions remain separate. The underlying evidence is retained.
  const originals=new Set(links.filter(r=>current(r) && r.kind==='original').map(r=>r.identity_key));
  const seenRelations=new Set<string>();
  const related=links.filter(current).filter(r=>{
    if(r.kind==='alternative' && originals.has(r.identity_key)) return false;
    const direction=r.kind==='replaced_by'||r.kind==='replaces'
      ? ((r.kind==='replaced_by')!==r.incoming?'newer':'older')
      : ['pair','same_assembly'].includes(r.kind)?r.kind:r.kind+':'+r.incoming;
    const key=JSON.stringify([r.identity_key,direction,r.public_text?.ru??r.conditions,r.public_text?.uk??null,r.quantity]);
    if(seenRelations.has(key)) return false;
    seenRelations.add(key);
    return true;
  });
  const reviewedFields=(identification:boolean)=>specs.filter(r=>r.identification===identification &&
    current(r) && r.state!=='na' && !conflicts.includes(clean(r.name).toLowerCase()))
    .map(({name,value,unit,state})=>({name,value,unit,state}));
  const card={
    brand:key.brand_name,number:key.number,type:info.type,paths,price_uah:storefront?null:await previewPriceUah(c,id),
    identification:reviewedFields(true),specifications:reviewedFields(false),
    media:allowed.map(r=>({
      kind:r.kind,caption:r.caption,reference:r.reference,view:r.view,callout:r.reference?'':r.callout,main:r===main,
      image_url:r.file_digest?'/api/media/parts/'+id+'/files/'+r.id:r.image_url,local:!!r.file_digest,
      regions:r.reference?[]:allowed.filter(child=>!child.reference && child.derived_from===r.id && (!child.parent_callout || child.parent_callout===r.callout) && child.kind==='outline')
        .map(child=>child.region),
    })),
    fitment:visibleCars.map(({make,model,generation,modification,market,year_from,year_to,details,verdict,note,certainty,public_text})=>
      public_text ? {make,model,year_from,year_to,verdict,certainty,details:{},generation:'',modification:'',market:'',note:'',
        compatibility:publishedFitment(public_text,{...details,generation,modification,market})} :
        {make,model,generation,modification,market,year_from,year_to,details,verdict,note,certainty}),
    relations:related.map(({kind,brand,number,incoming,conditions,quantity,other,other_deferred,ru,public_text})=>
      ({kind,brand,number,incoming,conditions:public_text?.ru??conditions,quantity,...(public_text?{conditions_uk:public_text.uk}:{}),
        ...(ru&&!other_deferred?{name:ru}:{}),...(storefront || kind==='original'?{part_id:other_deferred?null:other}:{})})),
  };
  const review={
    classification:{pending:Number(info.pending)},specifications:{...stats(specs),conflicts:conflicts.length,parameters:conflicts,proposal:!!proposalItems.length},
    media:{...stats(media),restricted:media.filter(r=>r.restricted && !r.stale).length},fitment:stats(cars),relations:stats(links),
  };
  const disputed=review.fitment.conflicts+review.relations.conflicts+review.specifications.conflicts;
  const literalParameters=specs.filter(r=>r.identification&&r.global_aliases?.some((name:string)=>
    ['Производитель','Заводское название'].includes(name))).map(r=>r.name);
  const {uk,translations}=await localize(c,id,card,related.map(r=>r.other_deferred?'':r.uk),related.map(r=>r.public_text?.uk),literalParameters,storefront,actor);
  return {part_revision:key.part_revision,brand_revision:key.brand_revision,card,review,translations,
    ...(storefront?{}:{deferred_at:info.deferred_at,deferred_reason:info.deferred_reason}),
    languages:languages.map(l=>{
      const ua=l.language==='uk',localized=ua?uk:card;
      const checks={text:!!l.copy,type:!!localized.type,category:!!localized.paths.length,specifications:!!localized.specifications.length};
      const incomplete=ua && translations.items.some(t=>!t.value);
      return {...l,...(ua?{card:uk}:{}),checks,ready_for_review:Object.values(checks).every(Boolean) && !incomplete && !disputed && !l.seo.stale};
    })};
}

export async function translationOrder(c:pg.PoolClient,id:string,token:string,fail:Fail) {
  const {translations}=await preview(c,id,await lockEvidence(fail,c,id));
  if(!translations.count || translations.token!==token) fail(409,'Список переводов изменился. Откройте предпросмотр заново.');
  return translations.items.filter(t=>!t.value && !t.draft).slice(0,translations.count);
}

export function registerPreview(route:Route,fail:Fail,audit:Audit) {
  const path='/api/preview/parts/:id';
  route('get',path,'catalog.read',async(c,req,_res,actor)=>{
    const id=uuid.parse(req.params.id);
    return preview(c,id,await lockEvidence(fail,c,id),false,actor.id);
  });
  route('put',path+'/translations','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id),d=translationsEdit.parse(req.body);
    const key=await lockEvidence(fail,c,id,d);
    const {translations}=await preview(c,id,key);
    const fields=new Map(translations.items.map(t=>[t.key,t]));
    for(const item of d.items.sort((a,b)=>a.key.localeCompare(b.key))) {
      const entry=fields.get(item.key);
      if(!entry || entry.revision!==item.revision) fail(409,'Исходная строка или перевод изменились. Откройте предпросмотр заново.');
      if(item.value && !sameIdentifiers(entry.source,item.value))
        fail(400,'Сохраните числа и обозначения в переводе «'+shorten(entry.source,100)+'».');
      if(item.value===entry.value) continue;
      const saved=entry.revision==='0'?await c.query(`INSERT INTO content.card_translations
        (phrase_key,part_id,context,source,value,updated_by) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING`,[item.key,entry.shared?null:id,entry.context,entry.source,item.value,actor.id]):
        await c.query(`UPDATE content.card_translations SET value=$3,revision=revision+1,updated_by=$4,updated_at=clock_timestamp()
          WHERE phrase_key=$1 AND revision=$2`,[item.key,item.revision,item.value,actor.id]);
      if(!saved.rowCount) fail(409,'Перевод изменился. Откройте предпросмотр заново.');
    }
    await audit(c,actor,'content.translations.saved','catalog.parts',id,'success',{items:JSON.stringify(d.items.map(t=>t.key))});
    return preview(c,id,key,false,actor.id);
  });
  route('put',path+'/seo/:language','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id),language=z.enum(['ru','uk']).parse(req.params.language),d=edit.parse(req.body);
    const key=await lockEvidence(fail,c,id,d);
    const version=(await editions(c,id,key)).find(l=>l.language===language)!;
    if(!version.copy || version.generated || version.text_revision!==d.text_revision || version.seo.revision!==d.revision)
      fail(409,'Текст, источник или SEO изменились. Откройте предпросмотр заново и сверьте данные.');
    if(!copySafe({name:d.title,aliases:[],short_description:d.description,description:''})) fail(400,copyFormatError);
    const saved=(await c.query(`INSERT INTO content.part_seo AS s(part_id,language,title,description,text_revision,updated_by)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(part_id,language) DO UPDATE SET title=excluded.title,
      description=excluded.description,text_revision=excluded.text_revision,updated_by=excluded.updated_by,
      updated_at=clock_timestamp(),revision=s.revision+1 RETURNING revision`,[id,language,d.title,d.description,d.text_revision,actor.id])).rows[0];
    await audit(c,actor,'content.seo.saved','content.part_seo',id,'success',{language,revision:saved.revision,text_revision:d.text_revision});
    return preview(c,id,key,false,actor.id);
  });
}
