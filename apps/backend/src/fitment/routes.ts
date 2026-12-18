import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { lockEvidence, webUrl } from '../content/routes.js';
import { claim, claimValues, type Claim } from './claims.js';

const revision=z.string().regex(/^[1-9][0-9]{0,18}$/);
const change=z.strictObject({
  part_revision:revision,brand_revision:revision,revision:z.union([revision,z.literal('0')]),id:z.uuid().optional(),
  url:webUrl,source_revision:revision.optional(),decision:z.enum(['pending','confirmed','rejected']),claim,
  diagram_id:z.uuid().nullable().default(null),
});

async function vehicle(c:pg.PoolClient,d:Claim,user:string) {
  const names=[d.make,d.model,d.generation,d.modification];
  await c.query(`INSERT INTO fitment.vehicles(make,model,generation,modification,created_by)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[...names,user]);
  return (await c.query(`SELECT id FROM fitment.vehicles WHERE catalog.strict_key(make)=catalog.strict_key($1)
    AND catalog.strict_key(model)=catalog.strict_key($2) AND catalog.strict_key(generation)=catalog.strict_key($3)
    AND catalog.strict_key(modification)=catalog.strict_key($4)`,names)).rows[0].id;
}
async function read(c:pg.PoolClient,id:string) {
  const claims=(await c.query(`SELECT f.*,u.display_name AS author,page.item->>'findings' AS findings,
    page.item->>'source_name' AS search_name FROM fitment.checked_claims f JOIN staff.users u ON u.id=f.updated_by
    LEFT JOIN enrichment.runs r ON r.id=f.run_id
    LEFT JOIN LATERAL (SELECT item FROM jsonb_array_elements(r.result->'sources') item WHERE item->>'url'=f.url LIMIT 1) page ON true
    WHERE f.part_id=$1 ORDER BY f.conflict DESC,(f.decision='pending') DESC,f.make,f.model,f.year_from,f.updated_at DESC`,[id])).rows;
  const latest=(await c.query(`SELECT r.result->>'uncertainty' AS uncertainty,jsonb_array_length(r.result->'vehicles') AS total
    FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE r.part_id=$1 AND r.block='fitment' AND r.status='completed'
    AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
    ORDER BY r.started_at DESC,r.id DESC LIMIT 1`,[id])).rows[0];
  const diagrams=(await c.query(`SELECT id,title,code,configuration,callout FROM media.checked_items
    WHERE part_id=$1 AND position_id IS NOT NULL AND NOT stale ORDER BY title,callout`,[id])).rows;
  return {claims,latest,diagrams};
}

export function registerFitment(route:Route,fail:Fail,audit:Audit) {
  const path='/api/fitment/parts/:id';
  route('get','/api/fitment/vehicles','catalog.read',async c=>({
    vehicles:(await c.query('SELECT id,make,model,generation,modification FROM fitment.vehicles ORDER BY make,model,generation,modification')).rows,
  }));
  route('get',path,'catalog.read',async(c,req)=>{
    const id=z.uuid().parse(req.params.id);
    await lockEvidence(fail,c,id);
    return read(c,id);
  });
  route('put',path,'catalog.manage',async(c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=change.parse(req.body),v=d.claim;
    const key=await lockEvidence(fail,c,id,d);
    const old=d.id ? (await c.query('SELECT * FROM fitment.claims WHERE part_id=$1 AND id=$2',[id,d.id])).rows[0] : null;
    if (d.id && !old) fail(404,'Запись не найдена.');
    if ((old?.revision??'0')!==d.revision) fail(409,'Запись изменилась. Сверьте данные заново.');
    if (d.decision==='confirmed' && v.verdict==='uncertain') fail(400,'Недостаточно данных для подтверждения.');
    if (d.decision==='rejected' && !v.note) fail(400,'Укажите причину отклонения.');
    if (d.diagram_id && d.decision!=='rejected' && !(await c.query(`SELECT FROM media.checked_items
      WHERE part_id=$1 AND id=$2 AND position_id IS NOT NULL AND NOT stale`,[id,d.diagram_id])).rowCount)
      fail(409,'Сверьте позицию на схеме или снимите связь.');
    if (!old) await c.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,[id,key.brand_id,key.brand_name,key.number,d.url,
      new URL(d.url).hostname.slice(0,200),[v.make,v.model,v.generation,v.modification,v.note].filter(Boolean).join(' · '),actor.id]);
    const source=(await c.query(`SELECT *,brand_id=$3 AND catalog.strict_key(brand_name)=catalog.strict_key($4)
      AND catalog.strict_key(number)=catalog.strict_key($5) AS current_part FROM evidence.part_sources WHERE part_id=$1 AND url=$2`,
      [id,d.url,key.brand_id,key.brand_name,key.number])).rows[0];
    if (!source || (old && (source.id!==old.source_id || source.revision!==d.source_revision)))
      fail(409,'Страница изменилась. Сверьте источник заново.');
    if (d.decision!=='rejected' && (!source.current_part || source.decision==='rejected'))
      fail(409,'Сначала сверьте источник в разделе описания.');
    const vehicleId=d.decision==='confirmed' ? await vehicle(c,v,actor.id) : null;
    const values=[id,source.id,source.revision,...claimValues(v),d.decision,vehicleId,actor.id,d.diagram_id];
    const item=(await c.query(old
      ? `UPDATE fitment.claims SET source_revision=$3,make=$4,model=$5,generation=$6,modification=$7,year_from=$8,
        year_to=$9,market=$10,verdict=$11,note=$12,details=$13,decision=$14,vehicle_id=$15,updated_by=$16,diagram_id=$17,
        diagram_revision=(SELECT revision FROM media.items WHERE id=$17),updated_at=clock_timestamp(),revision=revision+1
        WHERE part_id=$1 AND source_id=$2 AND id=$18 RETURNING *`
      : `INSERT INTO fitment.claims(part_id,source_id,source_revision,make,model,generation,modification,year_from,
        year_to,market,verdict,note,details,decision,vehicle_id,updated_by,diagram_id,diagram_revision)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,(SELECT revision FROM media.items WHERE id=$17)) RETURNING *`,
      old?[...values,old.id]:values)).rows[0];
    await audit(c,actor,'fitment.claim.saved','fitment.claims',item.id,'success',
      {part_id:id,before:JSON.stringify(old),after:JSON.stringify(item)});
    return read(c,id);
  });
}
