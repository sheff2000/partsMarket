import { localize, sameIdentifiers } from './translations.js';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { previewPriceUah } from '../suppliers/preview-price.js';
import { lockEvidence, readContent } from '../content/routes.js';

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
  const {texts}=await readContent(c,id,key);
  const rows=(await c.query('SELECT language,title,description,text_revision,revision FROM content.part_seo WHERE part_id=$1',[id])).rows;
  const slug=Array.from((key.brand_name+' '+key.number).normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu,'-')).slice(0,100).join('').replace(/^-|-$/g,'');
  return ['ru','uk'].map(language=>{
    const row=texts.find(r=>r.language===language);
    const copy=row?.status==='reviewed' && row.sources.length ? {
      name:row.name,summary:row.short_description,description:row.description,
    }:null;
    const saved=rows.find(r=>r.language===language);
    const manual=!!(saved?.title || saved?.description);
    const stale=manual && (!copy || saved.text_revision!==row.revision);
    const name=' '+clean(copy?.name??'').toLowerCase()+' ';
    const suffix=[key.brand_name,key.number].filter(s=>!name.includes(' '+clean(s).toLowerCase()+' ')).join(' ');
    const generated=copy?{
      title:clean([copy.name,suffix].filter(Boolean).join(' — ')),description:shorten(copy.summary,160),
    }:null;
    return {language,copy,status:copy?'reviewed':row?.status==='stale'?'stale':row?'draft':'missing',
      text_revision:row?.revision,sources:copy?row.sources.length:0,
      seo:{generated,stale,revision:saved?.revision??'0',title:saved?.title??'',description:saved?.description??'',
        path:'/'+language+'/parts/'+(slug?slug+'-':'')+id}};
  });
}

export const eligibleMedia=`decision IN ('exact','reference') AND rights='allowed' AND rights_note<>'' AND (file_digest IS NOT NULL OR image_url<>'')`;

export function specConflicts(specs:pg.QueryResultRow[],items?:pg.QueryResultRow[]) {
  const values=new Map<string,Set<string>>();
  for(const a of items??[]) {
    const name=clean(a.parameter).toLowerCase();
    if(!values.has(name)) values.set(name,new Set());
    values.get(name)!.add(clean(a.value+' '+a.unit).toLowerCase());
  }
  for(const spec of specs) {
    if(spec.pending || spec.stale || spec.state==='na') continue;
    const set=values.get(clean(spec.name).toLowerCase());
    if(set) set.add(spec.state==='absent'?'':clean(spec.value+' '+spec.unit).toLowerCase());
  }
  return [...values].filter(([,set])=>set.size>1).map(([name])=>name);
}

export async function preview(c:pg.PoolClient,id:string,key:Identity,storefront=false) {
  await c.query('SET LOCAL jit=off');
  const languages=await editions(c,id,key);
  const info=(await c.query(`SELECT t.name AS type,EXISTS(SELECT FROM taxonomy.pending WHERE part_id=$1) AS pending
    FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id WHERE p.id=$1`,[id])).rows[0];
  const paths=(await c.query(`WITH RECURSIVE paths AS (
    SELECT c.parent_id,ARRAY[c.id] AS ids,ARRAY[c.name] AS path,a.is_primary FROM taxonomy.part_categories a
    JOIN taxonomy.categories c ON c.id=a.category_id WHERE a.part_id=$1
    UNION ALL SELECT c.parent_id,c.id||p.ids,c.name||p.path,p.is_primary FROM paths p JOIN taxonomy.categories c ON c.id=p.parent_id
  ) SELECT path,is_primary${storefront?",ids":""} FROM paths WHERE parent_id IS NULL ORDER BY is_primary DESC,path`,[id])).rows;

  const specs=(await c.query(`SELECT p.name,p.unit,p.identification,v.state,v.value,v.stale,v.reviewed_at IS NULL AS pending
    FROM specs.checked_values v JOIN specs.parameters p ON p.id=v.parameter_id
    WHERE v.part_id=$1 AND v.state<>'unknown' ORDER BY p.name`,[id])).rows;
  const proposal=(await c.query(`SELECT CASE WHEN seen_at IS NULL AND dismissed_at IS NULL THEN result->'attributes' END AS items FROM enrichment.runs
    WHERE part_id=$1 AND block='specifications' AND status='completed' AND brand_id=$2
    AND catalog.strict_key(brand)=catalog.strict_key($3) AND catalog.strict_key(number)=catalog.strict_key($4)
    ORDER BY started_at DESC,id DESC LIMIT 1`,
    [id,key.brand_id,key.brand_name,key.number])).rows[0];
  const conflicts=specConflicts(specs,proposal?.items);
  const media=(await c.query(`SELECT id,kind,caption,image_url,file_digest,callout,view,stale,is_main,width,height,
    derived_from,parent_callout,region,decision='pending' AS pending,
    ${eligibleMedia} AS eligible,
    decision='reference' AS reference,decision IN ('exact','reference') AND rights<>'allowed' AS restricted
    FROM media.gallery_items WHERE part_id=$1 AND decision<>'rejected' ORDER BY display_index`,[id])).rows;
  const cars=(await c.query(`SELECT f.display_make AS make,f.display_model AS model,
    coalesce(f.details->>'generation','') AS generation,coalesce(f.details->>'modification','') AS modification,
    coalesce(f.details->>'market','') AS market,f.model_year AS year_from,f.model_year AS year_to,
    f.details-'generation'-'market'-'modification' AS details,f.verdict,f.stale,f.conflict,f.decision='pending' AS pending,
    a.certainty,f.note
    FROM fitment.review_claims f LEFT JOIN fitment.active_links a ON a.part_id=f.part_id AND a.vehicle_id=f.vehicle_id
    WHERE f.part_id=$1 AND f.decision<>'rejected' AND f.reference_reason IS NULL ORDER BY make,model,year_from,f.verdict,f.id`,[id])).rows;
  const current=(r:pg.QueryResultRow)=>!r.pending && !r.stale && !r.conflict;
  const visibleCars=cars.filter(r=>current(r) && (r.verdict==='excluded' || r.certainty));
  // Look up an unresolved opposite proposal on either endpoint, including variants of a number.
  const links=(await c.query(`WITH edges AS (
    SELECT r.kind,r.conditions,r.quantity,r.stale,r.decision='pending' AS pending,r.part_id<>$1 AS incoming,
      CASE WHEN r.part_id=$1 THEN r.target_id ELSE r.part_id END AS other,
      CASE r.kind WHEN 'replaced_by' THEN r.part_id WHEN 'replaces' THEN r.target_id END AS older
    FROM relations.checked_claims r WHERE (r.part_id=$1 OR r.target_id=$1) AND r.decision<>'rejected'
  ) SELECT e.*,b.name AS brand,n.number,labels.ru,labels.uk,
    (e.older IS NOT NULL OR e.kind='original') AND NOT e.pending AND EXISTS (
      SELECT FROM relations.checked_claims x JOIN catalog.brands xb ON catalog.strict_key(xb.name)=catalog.strict_key(x.brand)
      JOIN catalog.part_numbers xn ON xn.brand_id=xb.id AND xn.strict_key=catalog.strict_key(x.number)
      WHERE x.decision='pending' AND NOT x.stale
        AND ((x.part_id=$1 AND xn.part_id=e.other) OR (x.part_id=e.other AND xn.part_id=$1))
        AND ((e.kind='original' AND x.kind='original' AND x.part_id=CASE WHEN e.incoming THEN $1 ELSE e.other END)
          OR (x.kind IN ('replaces','replaced_by') AND
            (CASE x.kind WHEN 'replaced_by' THEN x.part_id ELSE xn.part_id END)<>e.older))
    ) AS conflict
    FROM edges e LEFT JOIN catalog.parts t ON t.id=e.other LEFT JOIN catalog.brands b ON b.id=t.brand_id
    LEFT JOIN catalog.part_numbers n ON n.id=t.primary_number_id
    LEFT JOIN LATERAL (
      SELECT max(x.name) FILTER (WHERE x.language='ru') AS ru,max(x.name) FILTER (WHERE x.language='uk') AS uk
      FROM content.part_texts x JOIN enrichment.progress s ON s.part_id=x.part_id
      WHERE x.part_id=e.other AND s.text_states->>x.language='ready'
        AND EXISTS (SELECT FROM content.text_sources l WHERE l.part_id=x.part_id AND l.language=x.language)
    ) labels ON true ORDER BY e.kind,b.name,n.number,e.conditions,e.quantity,e.incoming`,[id])).rows;

  const stats=(rows:pg.QueryResultRow[])=>({
    pending:rows.filter(r=>r.pending && !r.stale).length,stale:rows.filter(r=>r.stale).length,
    conflicts:rows.filter(r=>r.conflict).length,
  });
  // Whitelist buyer-facing fields. No supplier prices, staff, evidence, internal notes or draft values.
  const allowed=media.filter(r=>current(r) && r.eligible);
  const main=allowed.find(r=>r.is_main && r.file_digest)??allowed.find(r=>r.file_digest);
  // Multiple sources can corroborate the same OE number. Keep distinct conditions, not duplicate rows.
  const originals=new Set(links.filter(r=>current(r) && r.kind==='original').map(r=>r.other));
  const seenOriginals=new Set<string>();
  const related=links.filter(current).filter(r=>{
    if(r.kind==='alternative' && originals.has(r.other)) return false;
    if(r.kind!=='original') return true;
    const key=JSON.stringify([r.other,r.conditions,r.quantity]);
    if(seenOriginals.has(key)) return false;
    seenOriginals.add(key);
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
    fitment:visibleCars.map(({make,model,generation,modification,market,year_from,year_to,details,verdict,note,certainty})=>
      ({make,model,generation,modification,market,year_from,year_to,details,verdict,note,certainty})),
    relations:related.map(({kind,brand,number,incoming,conditions,quantity,other,ru})=>
      ({kind,brand,number,incoming,conditions,quantity,...(ru?{name:ru}:{}),...(storefront || kind==='original'?{part_id:other}:{})})),
  };
  const review={
    classification:{pending:Number(info.pending)},specifications:{...stats(specs),conflicts:conflicts.length,parameters:conflicts,proposal:!!proposal?.items?.length},
    media:{...stats(media),restricted:media.filter(r=>r.restricted && !r.stale).length},fitment:stats(cars),relations:stats(links),
  };
  const disputed=review.fitment.conflicts+review.relations.conflicts+review.specifications.conflicts;
  const {uk,translations}=await localize(c,id,card,related.map(r=>r.uk));
  return {part_revision:key.part_revision,brand_revision:key.brand_revision,card,review,translations,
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
  route('get',path,'catalog.read',async(c,req)=>{
    const id=uuid.parse(req.params.id);
    return preview(c,id,await lockEvidence(fail,c,id));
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
    return preview(c,id,key);
  });
  route('put',path+'/seo/:language','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id),language=z.enum(['ru','uk']).parse(req.params.language),d=edit.parse(req.body);
    const key=await lockEvidence(fail,c,id,d);
    const version=(await editions(c,id,key)).find(l=>l.language===language)!;
    if(!version.copy || version.text_revision!==d.text_revision || version.seo.revision!==d.revision)
      fail(409,'Текст, источник или SEO изменились. Откройте предпросмотр заново и сверьте данные.');
    const saved=(await c.query(`INSERT INTO content.part_seo AS s(part_id,language,title,description,text_revision,updated_by)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(part_id,language) DO UPDATE SET title=excluded.title,
      description=excluded.description,text_revision=excluded.text_revision,updated_by=excluded.updated_by,
      updated_at=clock_timestamp(),revision=s.revision+1 RETURNING revision`,[id,language,d.title,d.description,d.text_revision,actor.id])).rows[0];
    await audit(c,actor,'content.seo.saved','content.part_seo',id,'success',{language,revision:saved.revision,text_revision:d.text_revision});
    return preview(c,id,key);
  });
}
