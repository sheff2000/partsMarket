import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { lockEvidence, webUrl } from '../content/routes.js';
import { claim, claimValues, type Claim } from './claims.js';

const revision=z.string().regex(/^[1-9][0-9]{0,18}$/);
const change=z.strictObject({
  part_revision:revision,brand_revision:revision,revision:z.union([revision,z.literal('0')]),id:z.uuid().optional(),
  url:webUrl,source_revision:revision.optional(),decision:z.enum(['pending','confirmed','rejected']),claim,
  certainty:z.enum(['exact','check']).default('exact'),diagram_id:z.uuid().nullable().default(null),
});

const selection=z.strictObject({
  mode:z.enum(['exact','check','directory']).default('exact'),
  part_revision:revision,brand_revision:revision,
  rows:z.array(z.strictObject({id:z.uuid(),revision,source_revision:revision})).min(1).max(100),
});
async function vehicle(c:pg.PoolClient,d:Claim,user:string) {
  const result=await c.query('SELECT vehicles.register_version($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id',
    [d.make,d.model,d.generation,d.market,d.body,d.trim,d.year_from,user,d.engine]);
  return result.rows[0].id;
}

async function link(c:pg.PoolClient,row:pg.QueryResultRow,vehicleId:string,certainty:string) {
  await c.query(`INSERT INTO fitment.part_links(claim_id,part_id,vehicle_id,model_year,certainty,model_id)
    SELECT $1,$2,s.id,$4,$5,coalesce(s.model_id,$3::uuid)
    FROM (SELECT $3::uuid AS id) k LEFT JOIN vehicles.scopes s USING(id)`,[row.id,row.part_id,vehicleId,row.year_from,certainty]);
}

async function read(c:pg.PoolClient,id:string) {
  const claims=(await c.query(`SELECT f.*,
    m.id AS matched_model,my.model_year IS NOT NULL AS known_year,
    CASE WHEN bare THEN m.id ELSE v.id END AS matched_vehicle,
    CASE WHEN bare THEN my.model_year IS NOT NULL ELSE y.model_year IS NOT NULL END AS matched_year,
    t.trim_key IS NOT NULL AS known_trim,
    f.details->>'engine'<>'' AND NOT EXISTS (
      SELECT FROM vehicles.year_engines e WHERE e.model_id=my.model_id AND e.model_year=my.model_year
        AND e.vehicle_id IS NOT DISTINCT FROM v.id AND catalog.strict_key(e.engine)=catalog.strict_key(f.details->>'engine')
    ) AS new_engine,
    u.display_name AS author,page.item->>'findings' AS findings,
    page.item->>'source_name' AS search_name FROM fitment.checked_claims f JOIN staff.users u ON u.id=f.updated_by
    LEFT JOIN vehicles.models m ON catalog.strict_key(m.make)=catalog.strict_key(f.make)
      AND catalog.strict_key(m.model)=catalog.strict_key(f.model)
    CROSS JOIN LATERAL (SELECT (f.generation,f.market,f.details->>'body',f.details->>'trim')=('','','','') AS bare) b
    LEFT JOIN vehicles.model_years my ON my.model_id=m.id AND my.model_year=f.year_from AND f.year_from=f.year_to
    LEFT JOIN vehicles.year_trims t ON t.model_id=m.id AND t.model_year=my.model_year
      AND t.trim_key=vehicles.trim_key(f.details->>'trim')
    LEFT JOIN vehicles.scopes v ON v.model_id=m.id AND catalog.strict_key(v.generation)=catalog.strict_key(f.generation)
      AND vehicles.market_key(v.market)=vehicles.market_key(f.market) AND catalog.strict_key(v.body)=catalog.strict_key(f.details->>'body')
      AND vehicles.trim_key(v.trim_name)=vehicles.trim_key(f.details->>'trim')
    LEFT JOIN vehicles.scope_years y ON y.vehicle_id=v.id AND y.model_year=f.year_from AND f.year_from=f.year_to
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
  const rechecks=(await c.query(`SELECT DISTINCT ON (vehicle_id,model_year,engine) *
    FROM fitment.lookup($1) WHERE derived ORDER BY vehicle_id,model_year,engine,claim_id`,[id])).rows;
  return {claims,latest,diagrams,rechecks};
}

export function registerFitment(route:Route,fail:Fail,audit:Audit) {
  const path='/api/fitment/parts/:id';
  route('get','/api/fitment/vehicles','catalog.read',async c=>({
    vehicles:(await c.query(`WITH directory AS (
      SELECT y.model_id,y.model_year,s.id AS scope_id,s.generation,s.market,s.body,s.trim_name
      FROM vehicles.scope_years y JOIN vehicles.scopes s ON s.id=y.vehicle_id
      UNION ALL
      SELECT a.model_id,a.model_year,NULL,'','','','' FROM vehicles.model_years a
      WHERE NOT EXISTS (SELECT FROM vehicles.scope_years y WHERE (y.model_id,y.model_year)=(a.model_id,a.model_year))
        OR EXISTS (SELECT FROM vehicles.year_engines e WHERE (e.model_id,e.model_year)=(a.model_id,a.model_year) AND e.vehicle_id IS NULL)
        OR EXISTS (SELECT FROM fitment.part_links l WHERE (l.model_id,l.model_year)=(a.model_id,a.model_year) AND l.vehicle_id IS NULL)
    )
    SELECT coalesce(d.scope_id,m.id) AS id,d.model_id,m.make,m.model,d.generation,d.market,d.body,d.trim_name AS trim,
      array_agg(d.model_year ORDER BY d.model_year) AS years,jsonb_object_agg(d.model_year,e.names) AS engines
    FROM directory d JOIN vehicles.models m ON m.id=d.model_id
    LEFT JOIN LATERAL (SELECT array_agg(engine ORDER BY engine) AS names FROM vehicles.year_engines e
      WHERE (e.model_id,e.model_year)=(d.model_id,d.model_year) AND e.vehicle_id IS NOT DISTINCT FROM d.scope_id) e ON true
    GROUP BY d.scope_id,d.model_id,m.id,d.generation,d.market,d.body,d.trim_name
    ORDER BY m.make,m.model,d.market,d.generation,d.body,d.trim_name`)).rows,
  }));
  route('get',path,'catalog.read',async(c,req)=>{
    const id=z.uuid().parse(req.params.id);
    await lockEvidence(fail,c,id);
    return read(c,id);
  });
  route('post',path+'/split','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=selection.parse(req.body);
    await lockEvidence(fail,c,id,d);
    if(d.rows.length!==1) fail(400,'Выберите одну строку с перечнем комплектаций.');
    const ref=d.rows[0]!;
    const row=(await c.query('SELECT * FROM fitment.checked_claims WHERE part_id=$1 AND id=$2',[id,ref.id])).rows[0];
    if(!row || row.decision!=='pending' || row.stale || row.revision!==ref.revision || row.current_revision!==ref.source_revision)
      fail(409,'Обновите карточку и сверьте строку.');
    const names:string[]=row.details.trim.split(/[,;/]/).map((s:string)=>s.trim());
    if(names.length<2 || names.some(n=>!n) || new Set(names.map(n=>n.toLowerCase())).size!==names.length)
      fail(400,'Проверьте перечень комплектаций.');
    // The original keeps its proposal key, so the same search cannot undo the split.
    for(const [index,name] of names.entries()) {
      const modification=row.modification.replace(row.details.trim,name);
      const params=[row.id,JSON.stringify({...row.details,trim:name}),modification,actor.id];
      const saved=(await c.query(index===0
        ? `UPDATE fitment.claims SET details=$2,modification=$3,updated_by=$4,updated_at=clock_timestamp(),
             revision=revision+1 WHERE id=$1 RETURNING *`
        : `INSERT INTO fitment.claims(part_id,source_id,source_revision,run_id,make,model,generation,modification,year_from,year_to,
             market,details,verdict,note,updated_by,diagram_id,diagram_revision,source_year_from,source_year_to)
           SELECT part_id,source_id,source_revision,run_id,make,model,generation,$3,year_from,year_to,
             market,$2,verdict,note,$4,diagram_id,diagram_revision,source_year_from,source_year_to FROM fitment.claims WHERE id=$1
           RETURNING *`,params)).rows[0];
      await audit(c,actor,'fitment.claim.saved','fitment.claims',saved.id,'success',
        {part_id:id,before:JSON.stringify(index===0?row:null),after:JSON.stringify(saved),split_from:ref.id});
    }
    return read(c,id);
  });
  route('post',path+'/confirm','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=selection.parse(req.body);
    await lockEvidence(fail,c,id,d);
    const ids=d.rows.map(row=>row.id);
    const rows=(await c.query(`SELECT * FROM fitment.checked_claims WHERE part_id=$1 AND id=ANY($2::uuid[])
      ORDER BY make,model,market,generation,year_from,id`,[id,ids])).rows;
    if(rows.length!==ids.length) fail(409,'Проверьте выбранные строки. Обновите карточку.');
    let added=0;
    for(const row of rows) {
      const ref=d.rows.find(r=>r.id===row.id);
      if(!ref || ref.revision!==row.revision || ref.source_revision!==row.current_revision ||
        row.stale || row.decision!=='pending' || (d.mode!=='directory' &&
          (row.conflict || row.verdict==='excluded' || (d.mode==='exact' && row.verdict!=='fits'))) ||
        !row.year_from || row.year_from!==row.year_to || /[,;/]/.test(row.details.trim))
        fail(409,'Условия изменились или требуют уточнения. Обновите карточку и сверьте строки.');
      const vid=await vehicle(c,{...row,...row.details},actor.id);
      if(d.mode==='directory') {
        await audit(c,actor,'fitment.vehicle.saved',row.market || row.generation || row.details.body || row.details.trim?'vehicles.scopes':'vehicles.models',vid,'success',
          {part_id:id,claim_id:row.id,model_year:String(row.year_from)});
        added++;
        continue;
      }
      const after=(await c.query(`UPDATE fitment.claims SET decision='confirmed',
        updated_at=clock_timestamp(),updated_by=$1,revision=revision+1 WHERE id=$2 RETURNING *`,[actor.id,row.id])).rows[0];
      await link(c,after,vid,d.mode);
      await audit(c,actor,'fitment.claim.saved','fitment.claims',row.id,'success',
        {part_id:id,before:JSON.stringify(row),after:JSON.stringify({...after,vehicle_id:vid,certainty:d.mode})});
      added++;
    }
    const result=await read(c,id);
    if(d.mode!=='directory' && result.claims.some(r=>ids.includes(r.id) && r.conflict))
      fail(409,'Проверьте пересечение с исключениями.');
    return {...result,confirmed:d.mode==='directory'?0:added,processed:added};
  });
  route('put',path,'catalog.manage',async(c,req,_res,actor)=>{
    if (!actor.permissions.includes('catalog.read')) fail(403);
    const id=z.uuid().parse(req.params.id),d=change.parse(req.body),v=d.claim;
    const key=await lockEvidence(fail,c,id,d);
    const old=d.id ? (await c.query('SELECT * FROM fitment.current_claims WHERE part_id=$1 AND id=$2',[id,d.id])).rows[0] : null;
    if (d.id && !old) fail(404,'Запись не найдена.');
    if ((old?.revision??'0')!==d.revision) fail(409,'Запись изменилась. Сверьте данные заново.');
    if (d.decision==='confirmed' && v.verdict==='uncertain' && d.certainty!=='check') fail(400,'Недостаточно данных для подтверждения.');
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
    const range=!!v.year_from && !!v.year_to && v.year_from!==v.year_to;
    if(range && (old || d.decision!=='pending')) fail(400,'Добавьте диапазон новым черновиком и проверьте годы по отдельности.');
    if(d.decision==='confirmed' && v.verdict!=='excluded' && (!v.year_from || !v.year_to || /[,;/]/.test(v.trim)))
      fail(400,'Укажите один модельный год и разделите список комплектаций.');
    const vehicleId=d.decision==='confirmed' && v.verdict!=='excluded' ? await vehicle(c,v,actor.id) : null;
    if(old?.vehicle_id) await c.query('DELETE FROM fitment.part_links WHERE claim_id=$1',[old.id]);
    const values=[id,source.id,source.revision,...claimValues(v),d.decision,actor.id,d.diagram_id];
    const items=(await c.query(old
      ? `UPDATE fitment.claims SET source_revision=$3,make=$4,model=$5,generation=$6,modification=$7,year_from=$8,
        year_to=$9,market=$10,verdict=$11,note=$12,details=$13,decision=$14,updated_by=$15,diagram_id=$16,
        diagram_revision=(SELECT revision FROM media.items WHERE id=$16),updated_at=clock_timestamp(),revision=revision+1
        WHERE part_id=$1 AND source_id=$2 AND id=$17 RETURNING *`
      : `INSERT INTO fitment.claims(part_id,source_id,source_revision,make,model,generation,modification,year_from,
        year_to,market,verdict,note,details,decision,updated_by,diagram_id,diagram_revision,source_year_from,source_year_to)
        SELECT $1,$2,$3,$4,$5,$6,$7,coalesce(yr,$8::int),coalesce(yr,$9::int),$10,$11,$12,$13,$14,$15,$16,
          (SELECT revision FROM media.items WHERE id=$16),CASE WHEN $17 THEN $8::int END,CASE WHEN $17 THEN $9::int END
        FROM (SELECT 1) seed LEFT JOIN LATERAL generate_series($8::int,$9::int) yr ON true RETURNING *`,
      old?[...values,old.id]:[...values,range])).rows;
    if(vehicleId) await link(c,items[0],vehicleId,d.certainty);
    for(const item of items) await audit(c,actor,'fitment.claim.saved','fitment.claims',item.id,'success',
      {part_id:id,before:JSON.stringify(old),after:JSON.stringify({...item,vehicle_id:vehicleId,certainty:vehicleId?d.certainty:null})});
    const result=await read(c,id);
    const conflict=vehicleId && result.claims.find(row=>row.id===items[0].id && row.conflict);
    if(conflict) {
      const opposite=result.claims.find(row=>conflict.conflict_ids.includes(row.id));
      const scope=opposite && [opposite.make,opposite.model,opposite.year_from,opposite.market,opposite.generation,
        opposite.details.trim,opposite.details.body,opposite.details.engine,opposite.details.equipment].filter(Boolean).join(' · ');
      fail(409,'Связь не создана. Есть пересечение с исключением'+(scope?' «'+scope+'»':'')+
        '. Сохраните черновик и сравните условия в «Подробнее».');
    }
    return result;
  });
}
