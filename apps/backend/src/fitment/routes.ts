import { baseVehicle } from './model.js';
import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { lockEvidence, webUrl } from '../content/routes.js';
import { createHash } from 'node:crypto';
import { directoryRoutes } from './directory.js';
import { claim, conditions } from './claims.js';
import { fitmentActions, link } from './actions.js';

const revision=z.string().regex(/^[1-9][0-9]{0,18}$/);
const change=z.strictObject({
  part_revision:revision,brand_revision:revision,revision:z.union([revision,z.literal('0')]),id:z.uuid().optional(),
  url:webUrl,source_revision:revision.optional(),decision:z.enum(['pending','confirmed','rejected']),claim,
  whole_year:z.boolean().default(false),diagram_id:z.uuid().nullable().default(null),
});

const selection=z.strictObject({
  part_revision:revision,brand_revision:revision,
  tokens:z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(100).refine(a=>new Set(a).size===a.length),
});

function annualGroups(claims:pg.QueryResultRow[]) {
  const makes=new Map<string,string>(),models=new Map<string,string>();
  const byYear=new Map<string,pg.QueryResultRow[]>();
  for(const row of claims) {
    if(row.decision==='rejected' || row.reference_reason) continue;
    const modelKey=JSON.stringify([row.make_key,row.model_key]);
    if(!makes.has(row.make_key)) makes.set(row.make_key,row.display_make);
    if(!models.has(modelKey)) models.set(modelKey,row.display_model);
    row.display_make=makes.get(row.make_key);
    row.display_model=models.get(modelKey);
    const key=JSON.stringify([row.make_key,row.model_key,row.model_year]);
    if(!byYear.has(key)) byYear.set(key,[]);
    byYear.get(key)!.push(row);
  }
  return Array.from(byYear.values(),rows=>{
    const first=rows[0]!;
    const pending=rows.filter(r=>r.decision==='pending');
    const conflict=rows.some(r=>r.conflict),stale=rows.some(r=>r.stale);
    // Include exclusions, source revisions and dictionary changes in the selection snapshot.
    const token=createHash('sha256').update(JSON.stringify(rows.map(r=>[
      r.id,r.revision,r.current_revision,r.matched_make,r.matched_model,r.matched_vehicle,r.stale,r.conflict,r.display_make,r.display_model,
    ]))).digest('hex');
    return {make:first.display_make,model:first.display_model,model_year:first.model_year,vehicle_id:first.matched_vehicle,
      known_model:!!first.matched_model,ids:rows.map(r=>r.id),pending:pending.length,token,conflict,stale,
      certainty:rows.find(r=>r.certainty)?.certainty??null,
      selectable:!!first.model_year && !stale && !conflict && pending.length>0 && rows.every(r=>r.verdict==='fits')};
  });
}

async function read(c:pg.PoolClient,id:string) {
  const automatic=(await c.query("SELECT to_regclass('fitment.changes') IS NOT NULL AS ready")).rows[0].ready;
  const claims=(await c.query(`SELECT f.*,to_jsonb(original)->'guidance' AS guidance,a.certainty${automatic?',x.action_id,x.public_text':''}
    FROM fitment.review_claims f JOIN fitment.claims original ON original.id=f.id LEFT JOIN fitment.active_links a ON a.part_id=f.part_id AND a.vehicle_id=f.vehicle_id
    ${automatic?'LEFT JOIN fitment.changes x ON x.claim_id=f.id AND x.revision_after=f.revision':''}
    WHERE f.part_id=$1 ORDER BY vehicles.name_key(f.display_make),vehicles.name_key(f.display_model),f.model_year,f.updated_at,f.id`,[id])).rows;
  const latest=(await c.query(`SELECT r.result->>'uncertainty' AS uncertainty,jsonb_array_length(r.result->'vehicles') AS total
    FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE r.part_id=$1 AND r.block='fitment' AND r.status='completed'
    AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
    ORDER BY r.started_at DESC,r.id DESC LIMIT 1`,[id])).rows[0];
  const diagrams=(await c.query(`SELECT id,title,code,configuration,callout FROM media.checked_items
    WHERE part_id=$1 AND position_id IS NOT NULL AND NOT stale ORDER BY title,callout`,[id])).rows;
  return {claims,groups:annualGroups(claims),latest,diagrams};
}

export function registerFitment(route:Route,fail:Fail,audit:Audit) {
  directoryRoutes(route,fail,audit);
  fitmentActions(route,fail);
  const path='/api/fitment/parts/:id';
  route('get',path,'catalog.read',async(c,req)=>{
    const id=z.uuid().parse(req.params.id);
    await lockEvidence(fail,c,id);
    return read(c,id);
  });
  route('post',path+'/confirm','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=selection.parse(req.body);
    await lockEvidence(fail,c,id,d);
    await c.query('SELECT pg_advisory_xact_lock(742001,34)');
    const {groups}=await read(c,id);
    const selected=groups.filter(g=>g.selectable && d.tokens.includes(g.token));
    if(selected.length!==d.tokens.length) fail(409,'Автомобили или источники изменились. Обновите список и сверьте выбор.');
    for(const group of selected) {
      const vid=await link(c,id,group.make,group.model,group.model_year,actor.id);
      await c.query(`UPDATE fitment.claims SET decision='confirmed',vehicle_id=$1,updated_by=$2,
        updated_at=clock_timestamp(),revision=revision+1 WHERE part_id=$3 AND id=ANY($4::uuid[]) AND decision='pending'`,
        [vid,actor.id,id,group.ids]);
      await audit(c,actor,'fitment.link.saved','vehicles.cars',vid,'success',{part_id:id,claims:group.ids.join(',')});
    }
    return {...await read(c,id),processed:selected.length};
  });
  route('put',path,'catalog.manage',async(c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=change.parse(req.body);
    const normalized=baseVehicle(d.claim,conditions(d.claim));
    if(!normalized) return fail(400,'Сверьте индекс модели, поколение и исполнение.');
    const v={...d.claim,model:normalized.model};
    const key=await lockEvidence(fail,c,id,d);
    const old=d.id ? (await c.query('SELECT * FROM fitment.review_claims WHERE part_id=$1 AND id=$2',[id,d.id])).rows[0] : null;
    if (d.id && !old) fail(404,'Запись не найдена.');
    if ((old?.revision??'0')!==d.revision) fail(409,'Запись изменилась. Сверьте данные заново.');
    if(old?.reference_reason && d.decision==='confirmed' && v.verdict==='uncertain')
      fail(400,'Сверьте модель и применяемость по источнику или оставьте запись справочной.');
    const {details}=normalized;
    if(d.whole_year && (v.verdict!=='fits' || Object.keys(details).length || v.note || d.decision!=='confirmed'))
      fail(400,'Для точной связи подтвердите все исполнения без ограничений.');
    if(d.decision==='confirmed' && (!v.year_from || v.year_from!==v.year_to))
      fail(400,'Укажите один модельный год. Диапазон можно сохранить черновиком.');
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
    const range=v.year_from!==v.year_to;
    if(range && old) fail(400,'Для изменения одной строки укажите один год.');
    await c.query('SELECT pg_advisory_xact_lock(742001,34)');
    const vehicleId=d.decision==='confirmed' && v.verdict!=='excluded'
      ? await link(c,id,v.make,v.model,Number(v.year_from),actor.id) : null;
    const values=[id,source.id,source.revision,v.make,v.model,v.year_from||null,v.verdict,v.note,details,
      d.decision,actor.id,d.diagram_id,vehicleId,d.whole_year];
    const items=(await c.query(old
      ? `UPDATE fitment.claims SET source_revision=$3,make=$4,model=$5,model_year=$6,verdict=$7,note=$8,
        details=$9,decision=$10,updated_by=$11,diagram_id=$12,vehicle_id=$13,whole_year=$14,
        diagram_revision=(SELECT revision FROM media.items WHERE id=$12),updated_at=clock_timestamp(),revision=revision+1
        WHERE part_id=$1 AND source_id=$2 AND id=$15 RETURNING *`
      : `INSERT INTO fitment.claims(part_id,source_id,source_revision,make,model,model_year,verdict,note,details,
        decision,updated_by,diagram_id,vehicle_id,whole_year,diagram_revision,source_year_from,source_year_to)
        SELECT $1,$2,$3,$4,$5,yr,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT revision FROM media.items WHERE id=$12),$6,$15
        FROM (SELECT 1) seed LEFT JOIN LATERAL generate_series($6::int,$15::int) yr ON true RETURNING *`,
      [...values,old?old.id:v.year_to||null])).rows;
    if(old?.vehicle_id && old.vehicle_id!==vehicleId)
      await c.query(`DELETE FROM fitment.part_links WHERE part_id=$1 AND vehicle_id=$2 AND NOT EXISTS
        (SELECT FROM fitment.claims WHERE part_id=$1 AND vehicle_id=$2)`,[id,old.vehicle_id]);
    for(const item of items) await audit(c,actor,'fitment.claim.saved','fitment.claims',item.id,'success',
      {part_id:id,before:JSON.stringify(old),after:JSON.stringify(item)});
    const result=await read(c,id);
    if(d.decision==='confirmed' && result.claims.some(row=>row.id===items[0].id && row.conflict))
      fail(409,'Есть противоположные сведения за этот год. Сохраните черновик и сравните условия источников.');
    return result;
  });
}
