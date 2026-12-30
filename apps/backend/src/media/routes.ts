import { assessSchemeParts } from './scheme-review.js';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { lockEvidence, webUrl } from '../content/routes.js';
import { parkedResearch, resumableResearch } from '../enrichment/status.js';

const revision=z.string().regex(/^[1-9][0-9]{0,18}$/);
const text=(max:number)=>z.string().trim().max(max).refine(s=>!s.includes('\0'));
export const mediaKind=z.enum(['photo','marking','installed','packaging','diagram','crop','outline','location']);
const change=z.strictObject({
  part_revision:revision,brand_revision:revision,id:z.uuid().optional(),revision:z.union([revision,z.literal('0')]),
  url:webUrl.nullish(),source_revision:revision.nullish(),kind:mediaKind,caption:text(400).refine(Boolean),
  view:text(100).default(''),image_url:z.union([z.literal(''),webUrl]).default(''),
  group_name:text(160).default(''),title:text(240).default(''),code:text(100).default(''),
  configuration:text(300).default(''),callout:text(60).default(''),
  decision:z.enum(['pending','reference','exact','rejected']),note:text(1000).default(''),
  rights:z.enum(['unknown','allowed','denied']),rights_note:text(1000).default(''),
});
type Change=z.infer<typeof change>;

// Reuse confirmed nodes without granting the runtime permission to rename other editors' nodes.
async function position(c:pg.PoolClient,d:Change,user:string) {
  await c.query('INSERT INTO media.assembly_groups(name,created_by) VALUES($1,$2) ON CONFLICT DO NOTHING',[d.group_name,user]);
  const group=(await c.query('SELECT id FROM media.assembly_groups WHERE catalog.strict_key(name)=catalog.strict_key($1)',[d.group_name])).rows[0];
  // Without a code or configuration, do not merge similar diagrams on different pages.
  const origin=d.url ? (d.code && d.configuration ? new URL(d.url).origin : d.url) : 'upload:'+d.id;
  const key=[group.id,origin,d.title,d.code,d.configuration];
  await c.query(`INSERT INTO media.diagrams(group_id,origin,title,code,configuration,created_by)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[...key,user]);
  const diagram=(await c.query(`SELECT id FROM media.diagrams WHERE group_id=$1 AND origin=$2 AND title=$3
    AND code=$4 AND configuration=$5`,key)).rows[0];
  await c.query('INSERT INTO media.positions(diagram_id,callout,created_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[diagram.id,d.callout,user]);
  return (await c.query('SELECT id FROM media.positions WHERE diagram_id=$1 AND callout=$2',[diagram.id,d.callout])).rows[0].id;
}

async function read(c:pg.PoolClient,id:string,actor:string) {
  const items=(await c.query(`SELECT i.*,u.display_name AS author,
    loc.id AS location_id,loc.result AS location,loc.status AS location_status,loc.error AS location_error,
    loc.model AS location_model,coalesce(loc.parked,false) AS location_parked,
    coalesce(loc.resume_allowed,false) AS location_resume_allowed,
    EXISTS(SELECT FROM media.items child WHERE child.recognition_run=loc.id) AS location_saved,
    page.item->>'findings' AS search_findings,page.item->>'source_name' AS search_name,
    coalesce(v.hidden,false) AS source_hidden,coalesce(v.revision,0) AS visibility_revision,
    (i.decision IN ('exact','reference') AND NOT i.stale AND i.rights='allowed') AS eligible,
    coalesce((SELECT json_agg(DISTINCT jsonb_build_object('id',other.part_id,'callout',p.callout,
      'brand',b.name,'number',n.number,'name',part.name))
      FROM media.positions p JOIN media.checked_items other ON other.position_id=p.id
      JOIN catalog.parts part ON part.id=other.part_id JOIN catalog.brands b ON b.id=part.brand_id
      JOIN catalog.part_numbers n ON n.id=part.primary_number_id
      WHERE p.diagram_id=pos.diagram_id AND NOT i.stale AND NOT other.stale AND other.part_id<>i.part_id),'[]') AS neighbors
    FROM media.gallery_items i JOIN staff.users u ON u.id=i.updated_by
    LEFT JOIN media.source_visibility v ON v.part_id=i.part_id AND v.source_id=i.source_id
    LEFT JOIN LATERAL (SELECT lr.id,lr.result,lr.status,lr.error,lr.dismissed_at,lr.model,
      ${parkedResearch('lr')} AS parked,${resumableResearch('lr','$2')} AS resume_allowed FROM enrichment.runs lr
      WHERE lr.block='locate' AND lr.diagram_id=i.id AND lr.input_revision=i.revision
        AND NOT i.stale AND i.decision<>'rejected' ORDER BY lr.started_at DESC,lr.id DESC LIMIT 1) loc ON loc.dismissed_at IS NULL
    LEFT JOIN enrichment.runs r ON r.id=i.run_id
    LEFT JOIN LATERAL (SELECT item FROM jsonb_array_elements(r.result->'sources') item
      WHERE item->>'url'=i.url LIMIT 1) page ON true
    LEFT JOIN media.positions pos ON pos.id=i.position_id WHERE i.part_id=$1
    ORDER BY i.display_index`,[id,actor])).rows;
  const groups=(await c.query('SELECT name FROM media.assembly_groups ORDER BY name')).rows.map(r=>r.name);
  const latest=(await c.query(`SELECT r.result->>'uncertainty' AS uncertainty,jsonb_array_length(r.result->'materials') AS count
    FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE r.part_id=$1 AND r.block='media' AND r.status='completed' AND r.dismissed_at IS NULL
      AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
    ORDER BY r.started_at DESC,r.id DESC LIMIT 1`,[id])).rows[0];
  const gallery=(await c.query('SELECT revision FROM media.galleries WHERE part_id=$1',[id])).rows[0];
  return {items,groups,latest,gallery_revision:gallery?.revision??'0'};
}

export function registerMedia(route:Route,fail:Fail,audit:Audit) {
  route('post','/api/media/schemes/preview','catalog.read',async(c,req)=>{
    const {parts}=z.strictObject({parts:z.array(z.uuid()).min(1).max(100)
      .refine(ids=>new Set(ids.map(id=>id.toLowerCase())).size===ids.length)}).parse(req.body);
    await c.query('SET LOCAL jit=off');
    return assessSchemeParts(c,parts.map(id=>id.toLowerCase()));
  });

  const path='/api/media/parts/:id';
  route('get',path,'catalog.read',async(c,req,_res,actor)=>{
    const id=z.uuid().parse(req.params.id);
    await lockEvidence(fail,c,id);
    return read(c,id,actor.id);
  });
  route('put',path+'/source-visibility','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id);
    const d=z.strictObject({part_revision:revision,brand_revision:revision,source_id:z.uuid(),source_revision:revision,
      revision:z.union([revision,z.literal('0')]),hidden:z.boolean()}).parse(req.body);
    await lockEvidence(fail,c,id,d);
    const source=(await c.query(`SELECT s.revision AS current,v.* FROM evidence.part_sources s
      LEFT JOIN media.source_visibility v ON v.part_id=s.part_id AND v.source_id=s.id
      WHERE s.part_id=$1 AND s.id=$2 AND EXISTS(SELECT FROM media.items WHERE source_id=s.id)`,[id,d.source_id])).rows[0];
    if(!source) fail(404,'Источник не найден.');
    if(source.current!==d.source_revision || (source.revision??'0')!==d.revision || (source.hidden??false)===d.hidden)
      fail(409,'Источник уже изменён. Обновите карточку.');
    // Restore only undecided leads dismissed together, never independently removed images.
    const changed=await c.query(`UPDATE media.items SET decision=CASE WHEN $3 THEN 'rejected' ELSE 'pending' END,
      updated_by=$4,updated_at=clock_timestamp(),revision=revision+1
      WHERE part_id=$1 AND source_id=$2 AND file_digest IS NULL AND
      (($3 AND decision='pending') OR (NOT $3 AND decision='rejected' AND id=ANY($5::uuid[]))) RETURNING id`,
      [id,d.source_id,d.hidden,actor.id,source.dismissed_ids??[]]);
    const ids=changed.rows.map(r=>r.id);
    await c.query(`INSERT INTO media.source_visibility AS v(part_id,source_id,hidden,dismissed_ids) VALUES($1,$2,$3,$4)
      ON CONFLICT(part_id,source_id) DO UPDATE SET hidden=excluded.hidden,dismissed_ids=excluded.dismissed_ids,
        revision=v.revision+1`,[id,d.source_id,d.hidden,d.hidden?ids:[]]);
    await audit(c,actor,'media.source.visibility','media.source_visibility',d.source_id,'success',
      {part_id:id,hidden:String(d.hidden),items:JSON.stringify(ids)});
    return read(c,id,actor.id);
  });
  route('put',path+'/gallery','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id);
    const d=z.strictObject({part_revision:revision,brand_revision:revision,revision:z.union([revision,z.literal('0')]),
      order:z.array(z.uuid()).min(1),main_id:z.uuid().nullable()}).parse(req.body);
    await lockEvidence(fail,c,id,d);
    const before=(await c.query('SELECT * FROM media.galleries WHERE part_id=$1',[id])).rows[0];
    const visible=new Set((await c.query(`SELECT id FROM media.items WHERE part_id=$1 AND file_digest IS NOT NULL
      AND decision<>'rejected'`,[id])).rows.map(r=>r.id));
    if((before?.revision??'0')!==d.revision || d.order.length!==visible.size || new Set(d.order).size!==visible.size ||
       d.order.some(item=>!visible.has(item)) || (d.main_id && !visible.has(d.main_id)))
      fail(409,'Состав или порядок галереи изменился. Обновите изображения и повторите.');
    const saved=(await c.query(`INSERT INTO media.galleries AS g(part_id,main_id,display_order) VALUES($1,$2,$3)
      ON CONFLICT(part_id) DO UPDATE SET main_id=excluded.main_id,display_order=excluded.display_order,
      revision=g.revision+1 RETURNING *`,[id,d.main_id,d.order])).rows[0];
    await audit(c,actor,'media.gallery.saved','media.galleries',id,'success',
      {before:JSON.stringify(before??null),after:JSON.stringify(saved)});
    return {revision:saved.revision};
  });
  route('put',path,'catalog.manage',async(c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=change.parse(req.body);
    const key=await lockEvidence(fail,c,id,d);
    const old=d.id ? (await c.query('SELECT * FROM media.items WHERE part_id=$1 AND id=$2',[id,d.id])).rows[0] : null;
    if (d.id && !old) fail(404,'Материал не найден.');
    if ((old?.revision ?? '0')!==d.revision) fail(409,'Материал уже изменён. Обновите карточку.');
    const diagram=['diagram','crop'].includes(d.kind);
    if (diagram && d.decision==='exact' && !(d.group_name && d.title && d.callout))
      fail(400,'Для точной позиции нужны группа, название схемы и обозначение на ней.');
    if (!diagram && (d.group_name || d.title || d.code || d.callout)) fail(400,'Позиция относится только к схеме.');
    if(old?.file_digest && d.image_url!==old.image_url) fail(409,'Адрес сохранённого изображения нельзя заменить. Добавьте другое изображение.');
    if (d.rights==='allowed' && !(d.rights_note && (d.image_url || old?.file_digest))) fail(400,'Укажите ссылку на изображение и основание для публикации.');
    if (d.decision==='rejected' && !d.note) fail(400,'Укажите причину отклонения.');
    if(old && !old.source_id) {
      if(d.url || d.source_revision) fail(400,'У этого файла нет внешнего источника.');
      const pos=diagram && d.decision==='exact' ? await position(c,d,actor.id) : null;
      const item=(await c.query(`UPDATE media.items SET kind=$2,caption=$3,view=$4,group_name=$5,title=$6,code=$7,
        configuration=$8,callout=$9,position_id=$10,decision=$11,rights=$12,rights_note=$13,note=$14,updated_by=$15,
        local_brand=$16,local_number=$17,updated_at=clock_timestamp(),revision=revision+1 WHERE id=$1 RETURNING *`,
        [old.id,d.kind,d.caption,d.view,d.group_name,d.title,d.code,d.configuration,d.callout,pos,d.decision,
          d.rights,d.rights_note,d.note,actor.id,key.brand_name,key.number])).rows[0];
      await audit(c,actor,'media.item.saved','media.items',item.id,'success',
        {part_id:id,before:JSON.stringify(old),after:JSON.stringify(item)});
      return read(c,id,actor.id);
    }
    if(!d.url) fail(400,'Укажите страницу источника.');
    const site=new URL(d.url);
    if (!old) await c.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,[id,key.brand_id,key.brand_name,key.number,d.url,site.hostname.slice(0,200),d.caption,actor.id]);
    const source=(await c.query(`SELECT *,brand_id=$3 AND catalog.strict_key(brand_name)=catalog.strict_key($4)
      AND catalog.strict_key(number)=catalog.strict_key($5) AS current_part FROM evidence.part_sources WHERE part_id=$1 AND url=$2`,
      [id,d.url,key.brand_id,key.brand_name,key.number])).rows[0];
    if (!source || (old && (source.id!==old.source_id || source.revision!==d.source_revision)))
      fail(409,'Источник изменился. Сверьте страницу заново.');
    if (d.decision!=='rejected' && (!source.current_part || source.decision==='rejected'))
      fail(409,'Сначала сверьте источник с артикулом в разделе описания.');
    if(!old && (await c.query('SELECT FROM media.source_visibility WHERE source_id=$1 AND hidden',[source.id])).rowCount)
      fail(409,'Эта страница отклонена. Верните её из списка отклонённых источников.');
    const pos=diagram && d.decision==='exact' ? await position(c,d,actor.id) : null;
    const values=[id,source.id,source.revision,d.kind,d.caption,d.view,d.image_url,d.group_name,d.title,d.code,
      d.configuration,d.callout,pos,d.decision,d.rights,d.rights_note,d.note,actor.id];
    const item=(await c.query(old
      ? `UPDATE media.items SET source_revision=$3,kind=$4,caption=$5,view=$6,image_url=$7,group_name=$8,title=$9,
         code=$10,configuration=$11,callout=$12,position_id=$13,decision=$14,rights=$15,rights_note=$16,note=$17,
         updated_by=$18,updated_at=clock_timestamp(),revision=revision+1 WHERE part_id=$1 AND source_id=$2 AND id=$19 RETURNING *`
      : `INSERT INTO media.items(part_id,source_id,source_revision,kind,caption,view,image_url,group_name,title,code,
         configuration,callout,position_id,decision,rights,rights_note,note,updated_by)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      old ? [...values,old.id] : values)).rows[0];
    await audit(c,actor,'media.item.saved','media.items',item.id,'success',
      {part_id:id,before:JSON.stringify(old),after:JSON.stringify(item)});
    return read(c,id,actor.id);
  });
}
