import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {z} from 'zod';
import type {Audit,Fail,Route} from '../catalog/routes.js';
import {lockEvidence} from '../content/routes.js';
import {mediaKind} from './routes.js';
import {picture,type Picture} from './images.js';
import {discover,loadPublic,type Load} from './remote.js';

const uuid=z.uuid().transform(s=>s.toLowerCase());
const revision=z.string().regex(/^[1-9]\d{0,18}$/);
const basis={part_revision:revision,brand_revision:revision};
const target={item:uuid,revision};
const upload=z.strictObject({...basis,caption:z.string().trim().min(1).max(400).refine(v=>!v.includes('\0')),
  kind:mediaKind,item:uuid.optional(),revision:revision.optional()});
const search=z.strictObject({...basis,...target});
const attach=search.extend({choices:z.array(z.strictObject({token:uuid,kind:mediaKind})).min(1).max(8)});
const point=z.int().min(0).max(4096);
const crop=search.extend({recognition_run:uuid.optional(),region:z.strictObject({left:point,top:point,width:point.min(8),height:point.min(8)})});
type Cached=Picture & {url:string;session:string;part:string;item:string;revision:string;expires:number};
type Key=Awaited<ReturnType<typeof lockEvidence>>;
type Row=pg.QueryResultRow;

async function store(c:pg.PoolClient,id:string,key:Key,actor:string,p:Picture,kind:string,caption:string,
  source?:Row,url='',region?:z.infer<typeof crop>['region']) {
  const diagram=['diagram','crop'].includes(kind);
  const callout=diagram?source?.callout||'':'';
  const exists=(await c.query(`SELECT id,revision FROM media.items WHERE part_id=$1 AND file_digest=$2 AND kind=$3
    AND callout=$4 AND decision<>'rejected' AND source_id IS NOT DISTINCT FROM $5::uuid LIMIT 1`,
    [id,p.digest,kind,callout,source?.source_id])).rows[0];
  if(exists) return {...exists,duplicate:true};
  await c.query(`INSERT INTO media.files(digest,image,thumbnail,width,height) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT DO NOTHING`,[p.digest,p.image,p.thumbnail,p.width,p.height]);
  // A file can complete an undecided suggestion. Never replace an editor's decision or rights.
  if(source && !region && !source.file_digest && source.kind===kind && source.decision==='pending' &&
     source.rights==='unknown' && !source.rights_note && (!source.image_url || source.image_url===url)) {
    const linked=await c.query(`UPDATE media.items SET file_digest=$2,image_url=$3,updated_by=$4,
      updated_at=clock_timestamp(),revision=revision+1 WHERE id=$1 AND file_digest IS NULL RETURNING id,revision`,
      [source.id,p.digest,url,actor]);
    if(linked.rowCount) return {...linked.rows[0],duplicate:false};
  }
  const local=!source?.source_id;
  const row=(await c.query(`INSERT INTO media.items(part_id,source_id,source_revision,kind,caption,image_url,updated_by,
    file_digest,local_brand,local_number,derived_from,region,group_name,title,code,configuration,callout)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id,revision`,
    [id,source?.source_id,source?.source_revision,kind,caption,url,actor,p.digest,local?key.brand_name:null,
      local?key.number:null,region?source?.id:null,region,diagram?source?.group_name||'':'',diagram?source?.title||'':'',
      diagram?source?.code||'':'',source?.configuration||'',callout])).rows[0];
  return {...row,duplicate:false};
}

export function registerFiles(route:Route,fail:Fail,audit:Audit,load:Load=loadPublic) {
  const path='/api/media/parts/:id',cache=new Map<string,Cached>();
  let active=0;
  let expiry:NodeJS.Timeout|undefined;
  function trim() {
    clearTimeout(expiry);
    let size=0;
    for(const [token,value] of [...cache].reverse()) {
      if(value.expires<Date.now() || (size+=value.image.length+value.thumbnail.length)>96*1024*1024) cache.delete(token);
    }
    if(cache.size) expiry=setTimeout(trim,60_000).unref();
  }
  async function source(c:pg.PoolClient,id:string,item:string,version?:string) {
    const r=(await c.query('SELECT * FROM media.checked_items WHERE part_id=$1 AND id=$2',[id,item])).rows[0];
    if(!r) fail(404,'Материал не найден.');
    if(r.revision!==version || r.stale || r.decision==='rejected')
      fail(409,'Сначала сверьте материал и его источник. Затем повторите загрузку.');
    return r;
  }
  function write(suffix:string,fn:Parameters<Route>[3]) {
    route('post',path+suffix,'catalog.manage',async(c,req,res,a)=>{
      if(!a.permissions.includes('catalog.read')) fail(403);
      return fn(c,req,res,a);
    });
  }
  route('get',path+'/files/:item','catalog.read',async(c,req,res)=>{
    const {size}=z.strictObject({size:z.enum(['thumb','full']).default('full')}).parse(req.query);
    const row=(await c.query(`SELECT ${size==='thumb'?'f.thumbnail':'f.image'} AS bytes FROM media.items i
      JOIN media.files f ON f.digest=i.file_digest WHERE i.part_id=$1 AND i.id=$2`,
      [uuid.parse(req.params.id),uuid.parse(req.params.item)])).rows[0];
    if(!row) fail(404);
    res.type('image/webp');
    return {download:row.bytes};
  });
  write('/upload',async(c,req,_res,a)=>{
    const id=uuid.parse(req.params.id),d=upload.parse(req.query);
    if(!Buffer.isBuffer(req.body)) fail(400,'Нужен файл изображения.');
    const p=await picture(req.body).catch(()=>fail(400,'Нужен читаемый JPEG, PNG, WebP, GIF или AVIF без анимации, до 40 Мп.'));
    const key=await lockEvidence(fail,c,id,d);
    const row=d.item?await source(c,id,d.item,d.revision):undefined;
    const saved=await store(c,id,key,a.id,p,d.kind,d.caption,row);
    if(!saved.duplicate) await audit(c,a,'media.file.uploaded','media.items',saved.id,'success',{part_id:id,digest:p.digest});
    return saved;
  });
  route('post',path+'/discover','catalog.read',async(c,req,_res,a)=>{
    const id=uuid.parse(req.params.id),d=search.parse(req.body);
    const key=await lockEvidence(fail,c,id);
    if(key.brand_revision!==d.brand_revision || key.part_revision!==d.part_revision) fail(409,'Карточка изменилась.');
    const row=await source(c,id,d.item,d.revision);
    if(!row.url) fail(400,'Нет страницы источника.');
    return async()=>{
      if(active>=4) fail(429,'Уже загружаются другие страницы. Повторите чуть позже.');
      active++;
      try {
        const images=await discover(load,row.url,row.image_url,key.number);
        const candidates=images.map(p=>{
          const token=randomUUID();
          cache.set(token,{...p,session:a.sessionId,part:id,item:row.id,revision:row.revision,expires:Date.now()+10*60_000});
          const kind=/\/diagram[s]?\//i.test(p.url)?'diagram':/\/part-picture\//i.test(p.url)?'outline':
            /\/actual-picture\//i.test(p.url)?'photo':row.kind;
          return {token,width:p.width,height:p.height,kind,url:p.url};
        });
        trim();
        return {candidates:candidates.filter(v=>cache.has(v.token))};
      } finally {active--;}
    };
  });
  route('get',path+'/candidates/:token','catalog.read',async(_c,req,res,a)=>{
    trim();
    const v=cache.get(uuid.parse(req.params.token));
    const {size}=z.strictObject({size:z.enum(['thumb','full']).default('full')}).parse(req.query);
    if(!v || v.session!==a.sessionId || v.part!==uuid.parse(req.params.id)) fail(404);
    res.type('image/webp');
    return {download:size==='thumb'?v.thumbnail:v.image};
  });
  write('/attach',async(c,req,_res,a)=>{
    const id=uuid.parse(req.params.id),d=attach.parse(req.body),key=await lockEvidence(fail,c,id,d);
    const row=await source(c,id,d.item,d.revision);
    trim();
    const items=[];
    for(const choice of d.choices){
      const p=cache.get(choice.token);
      if(!p || p.part!==id || p.item!==row.id || p.session!==a.sessionId || p.revision!==row.revision)
        fail(409,'Подборка устарела. Загрузите изображения со страницы заново.');
      const caption=choice.kind===row.kind?row.caption:[key.brand_name,key.number].join(' ').slice(0,400);
      const saved=await store(c,id,key,a.id,p,choice.kind,caption,row,p.url);
      if(!saved.duplicate) await audit(c,a,'media.file.imported','media.items',saved.id,'success',
        {part_id:id,source_id:row.source_id,digest:p.digest,url:p.url});
      items.push(saved);
    }
    return {items};
  });
  write('/crop',async(c,req,_res,a)=>{
    const id=uuid.parse(req.params.id),d=crop.parse(req.body),key=await lockEvidence(fail,c,id,d);
    const row=await source(c,id,d.item,d.revision);
    if(!row.file_digest || !['diagram','crop','outline'].includes(row.kind)) fail(400,'Выберите сохранённую схему.');
    const {image,width,height}=(await c.query('SELECT image,width,height FROM media.files WHERE digest=$1',[row.file_digest])).rows[0];
    if(d.region.left+d.region.width>width || d.region.top+d.region.height>height) fail(400,'Выделение выходит за границы схемы.');
    const p=await picture(image,d.region);
    const caption=('Контур · '+key.brand_name+' '+key.number+(row.callout?' · поз. '+row.callout:'')).slice(0,400);
    const saved=await store(c,id,key,a.id,p,'outline',caption,row,row.image_url,d.region);
    if(d.recognition_run && !(await c.query(`SELECT FROM enrichment.runs WHERE id=$1 AND diagram_id=$2 AND part_id=$3
      AND input_revision=$4 AND status='completed' AND dismissed_at IS NULL AND result->>'region' IS NOT NULL`,
      [d.recognition_run,row.id,id,row.revision])).rowCount) fail(409,'Предложение больше недоступно.');
    if(!saved.duplicate) await c.query('UPDATE media.items SET parent_callout=$2,recognition_run=$3 WHERE id=$1',
      [saved.id,row.callout,d.recognition_run]);
    if(!saved.duplicate) await audit(c,a,'media.file.cropped','media.items',saved.id,'success',{part_id:id,original:row.id});
    return saved;
  });
}
