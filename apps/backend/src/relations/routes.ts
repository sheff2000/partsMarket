import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import { insertPart } from '../catalog/store.js';
import { lockEvidence, webUrl } from '../content/routes.js';
import { checkDirection } from './graph.js';
import { relation } from './claims.js';
import { applyRelations, planRelations, relationHistory, undoRelations } from './automation.js';
import { registerRelationWorkbench } from './workbench.js';

const revision=z.string().regex(/^[1-9][0-9]{0,18}$/);
const uuid=z.uuid().transform(id=>id.toLowerCase());
const change=z.strictObject({
  part_revision:revision,brand_revision:revision,revision:z.union([revision,z.literal('0')]),id:uuid.optional(),
  url:webUrl,source_revision:revision.optional(),decision:z.enum(['pending','confirmed','rejected']),relation,
  target_id:uuid.optional(),create_target:z.boolean().default(false),reference_only:z.boolean().default(false),
});
const lookup=z.strictObject({brand:relation.shape.brand,number:relation.shape.number});
const matchSql=`SELECT p.id,p.name,p.brand_id,b.name AS brand,n.number,a.number AS matched_number
  FROM catalog.brands b JOIN catalog.part_numbers a ON a.brand_id=b.id
  JOIN catalog.parts p ON p.id=a.part_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
  WHERE catalog.strict_key(b.name)=catalog.strict_key($1) AND a.strict_key=catalog.strict_key($2)`;


async function read(c:pg.PoolClient,id:string) {
  const claims=(await c.query(`SELECT r.*,u.display_name AS author,change.action_id,change.public_text,
    a.part_id AS match_id,t.name AS match_name,n.number AS match_number,
    page.item->>'findings' AS findings,page.item->>'source_name' AS search_name
    FROM relations.checked_claims r JOIN staff.users u ON u.id=r.updated_by
    LEFT JOIN relations.changes change ON change.claim_id=r.id AND change.revision_after=r.revision
    LEFT JOIN catalog.brands b ON catalog.strict_key(b.name)=catalog.strict_key(r.brand)
    LEFT JOIN catalog.part_numbers a ON a.brand_id=b.id AND a.strict_key=catalog.strict_key(r.number)
    LEFT JOIN catalog.parts t ON t.id=a.part_id LEFT JOIN catalog.part_numbers n ON n.id=t.primary_number_id
    LEFT JOIN enrichment.runs run ON run.id=r.run_id
    LEFT JOIN LATERAL (SELECT item FROM jsonb_array_elements(run.result->'sources') item
      WHERE item->>'url'=r.url LIMIT 1) page ON true
    WHERE r.part_id=$1 OR r.target_id=$1
    ORDER BY r.stale DESC,(r.decision='pending') DESC,r.kind,r.brand,r.number,r.updated_at DESC`,[id])).rows;
  const latest=(await c.query(`SELECT r.result->>'uncertainty' AS uncertainty,(r.result->>'drafted')::int AS drafted
    FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE r.part_id=$1 AND r.block='relations' AND r.status='completed'
    AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name) AND catalog.strict_key(r.number)=n.strict_key
    ORDER BY r.started_at DESC,r.id DESC LIMIT 1`,[id])).rows[0];
  const hasChain=claims.some(r=>!r.stale && r.decision==='confirmed' && ['replaced_by','replaces'].includes(r.kind));
  const chain=hasChain ? (await c.query(`WITH RECURSIVE walk(node,step) AS (
    VALUES ($1::uuid,0)
    UNION SELECT CASE WHEN e.older=w.node THEN e.newer ELSE e.older END,
      w.step+CASE WHEN e.older=w.node THEN 1 ELSE -1 END
    FROM walk w JOIN relations.replacements e ON
      ((w.step>=0 AND e.older=w.node) OR (w.step<=0 AND e.newer=w.node))
    WHERE abs(w.step)<10
  ), links AS (
    SELECT DISTINCT ON (e.id) e.*,CASE WHEN w.node=e.older THEN w.step ELSE w.step-1 END AS level
    FROM walk w JOIN relations.replacements e ON
      ((w.step>=0 AND e.older=w.node) OR (w.step<=0 AND e.newer=w.node))
    WHERE abs(w.step)<10 ORDER BY e.id,abs(w.step)
  ) SELECT l.*,ob.name AS old_brand,onum.number AS old_number,nb.name AS new_brand,nnum.number AS new_number
    FROM links l JOIN catalog.parts o ON o.id=l.older JOIN catalog.brands ob ON ob.id=o.brand_id
    JOIN catalog.part_numbers onum ON onum.id=o.primary_number_id
    JOIN catalog.parts n ON n.id=l.newer JOIN catalog.brands nb ON nb.id=n.brand_id
    JOIN catalog.part_numbers nnum ON nnum.id=n.primary_number_id
    ORDER BY level,old_number,new_number,l.id LIMIT 101`,[id])).rows : [];
  const owners=[...new Set(claims.map(row=>row.part_id as string))];
  if(owners.length) {
    const assessment=new Map((await planRelations(c,owners)).items.map(item=>[item.id,item]));
    for(const claim of claims) {
      const item=assessment.get(claim.id);
      if(item) Object.assign(claim,{scope:item.scope,scope_origin:item.scope_origin,actual_conditions:item.conditions,
        raw_conditions:item.raw_conditions,source_origin:item.source_origin,page_exact:item.page_exact,
        assessment_reasons:item.reasons,assessment_outcome:item.outcome});
    }
  }
  return {claims,latest,chain:chain.slice(0,100),limited:chain.length>100 || chain.some(r=>r.level===9 || r.level===-10)};
}

export function registerRelations(route:Route,fail:Fail,audit:Audit) {
  registerRelationWorkbench(route,fail,audit);
  const actions='/api/relations/actions';
  const selection=z.array(uuid).min(1).max(100).refine(ids=>new Set(ids).size===ids.length);
  const command=z.strictObject({command_id:uuid,reason:z.string().trim().min(1).max(500)});
  route('post',actions+'/preview','catalog.read',async(c,req)=>{
    const {parts}=z.strictObject({parts:selection}).parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,19)');
    return planRelations(c,parts);
  });
  route('get',actions,'catalog.read',async(c,req)=>
    relationHistory(c,z.strictObject({part_id:uuid}).parse(req.query).part_id));
  route('post',actions+'/apply','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const input=command.extend({parts:selection,token:z.string().regex(/^[0-9a-f]{64}$/)}).parse(req.body);
    return applyRelations(c,input,actor.id,fail);
  });
  route('post',actions+'/rollback','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return undoRelations(c,command.extend({action_id:uuid}).parse(req.body),actor.id,fail);
  });
  const path='/api/relations/parts/:id';
  route('get','/api/relations/match','catalog.read',async(c,req)=>{
    const d=lookup.parse(req.query);
    const match=(await c.query(matchSql,[d.brand,d.number])).rows[0];
    const candidates=match?[]:(await c.query(`SELECT p.id,p.name,b.name AS brand,n.number
      FROM catalog.brands b JOIN catalog.parts p ON p.brand_id=b.id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE catalog.strict_key(b.name)=catalog.strict_key($1) AND EXISTS (SELECT FROM catalog.part_numbers a
        WHERE a.part_id=p.id AND a.search_key=translate(catalog.strict_key($2),E'- \\t\\n\\r\\f\\013','') AND a.search_key<>'')
      ORDER BY n.number LIMIT 5`,[d.brand,d.number])).rows;
    return {match:match??null,candidates};
  });
  route('get',path,'catalog.read',async(c,req)=>{
    const id=uuid.parse(req.params.id);
    await lockEvidence(fail,c,id);
    await c.query('SET LOCAL jit=off');
    return read(c,id);
  });
  route('put',path,'catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const id=uuid.parse(req.params.id),d=change.parse(req.body),v=d.relation;
    const confirmed=d.decision==='confirmed';
    const modes=[!!d.target_id,d.create_target,d.reference_only].filter(Boolean).length;
    if(modes!==(confirmed?1:0))
      fail(400,'Выберите карточку, создание новой или подтверждение справочного номера.');
    if(d.decision!=='pending' && !v.reason) fail(400,'Укажите основание для решения.');
    if(d.create_target && !v.name) fail(400,'Для новой карточки нужно название.');
    // Serialize graph edits before taking either endpoint lock, including opposite submissions.
    await c.query('SELECT pg_advisory_xact_lock(742001,19)');
    await c.query('SET LOCAL jit=off');
    const key=await lockEvidence(fail,c,id,d);
    const old=d.id?(await c.query('SELECT * FROM relations.claims WHERE part_id=$1 AND id=$2',[id,d.id])).rows[0]:null;
    if(d.id && !old) fail(404,'Связь не найдена у этой детали.');
    if((old?.revision??'0')!==d.revision) fail(409,'Связь уже изменена. Сверьте запись заново.');
    if(!old) await c.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,findings,recorded_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,[id,key.brand_id,key.brand_name,key.number,d.url,
      new URL(d.url).hostname.slice(0,200),[v.brand,v.number,v.name,v.reason].filter(Boolean).join(' · '),actor.id]);
    const source=(await c.query(`SELECT *,brand_id=$3 AND catalog.strict_key(brand_name)=catalog.strict_key($4)
      AND catalog.strict_key(number)=catalog.strict_key($5) AS current_part FROM evidence.part_sources WHERE part_id=$1 AND url=$2`,
      [id,d.url,key.brand_id,key.brand_name,key.number])).rows[0];
    if(!source || (old && (source.id!==old.source_id || source.revision!==d.source_revision)))
      fail(409,'Источник изменился. Проверьте страницу заново.');
    if(d.decision!=='rejected' && (!source.current_part || source.decision==='rejected'))
      fail(409,'Источник отклонён или относится к другому артикулу.');
    let target;
    if(d.decision!=='rejected') {
      const brand=(await c.query('SELECT id FROM catalog.brands WHERE catalog.strict_key(name)=catalog.strict_key($1) FOR SHARE',[v.brand])).rows[0];
      const match=(await c.query(matchSql+' FOR SHARE OF p',[v.brand,v.number])).rows[0];
      if(match?.id===id) fail(400,'Указан номер этой же детали или её вариант написания.');
      if(d.target_id && match?.id!==d.target_id) fail(409,'Номер и выбранная карточка не совпадают. Повторите поиск.');
      if(d.create_target) {
        if(match) fail(409,'Карточка уже существует. Сверьте найденную деталь.');
        let brandId=brand?.id;
        if(!brandId) {
          brandId=(await c.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING id',[v.brand])).rows[0].id;
          await audit(c,actor,'catalog.brand.created','catalog.brands',brandId,'success',{name:v.brand});
        }
        const input={brand_id:brandId,number:v.number,name:v.name};
        const targetId=await insertPart(c,input,actor.id);
        await audit(c,actor,'catalog.part.created','catalog.parts',targetId,'success',{...input,variants:'[]',related_to:id});
        target={...input,id:targetId};
      } else if(confirmed && !d.reference_only) target=match;
      if(d.reference_only && match) fail(409,'Карточка уже существует. Подтвердите точную связь.');
      if(d.reference_only && ['replaced_by','replaces'].includes(v.kind)) {
        const opposite=(await c.query(`SELECT FROM relations.claims WHERE part_id=$1 AND decision='confirmed'
          AND kind=$2 AND catalog.strict_key(brand)=catalog.strict_key($3) AND catalog.strict_key(number)=catalog.strict_key($4)
          AND id IS DISTINCT FROM $5::uuid`,[id,v.kind==='replaces'?'replaced_by':'replaces',v.brand,v.number,d.id??null])).rowCount;
        if(opposite) fail(409,'У номера уже есть противоположное направление замены.');
      }
    }
    if(target && ['original','replaces','replaced_by'].includes(v.kind)) {
      const [from,to]=v.kind==='replaces'?[target.id,id]:[id,target.id];
      await checkDirection(c,fail,from,to,v.kind==='original',d.id);
    }
    const values=[id,source.id,source.revision,v.kind,v.brand,v.number,v.name,v.conditions,v.reason,v.quantity||null,
      d.decision,target?.id,target?.brand_id,target?.number,actor.id];
    const item=(await c.query(old
      ? `UPDATE relations.claims SET source_revision=$3,kind=$4,brand=$5,number=$6,name=$7,conditions=$8,reason=$9,
        quantity=$10,decision=$11,target_id=$12,target_brand_id=$13,target_primary=$14,updated_by=$15,
        updated_at=clock_timestamp(),revision=revision+1 WHERE part_id=$1 AND source_id=$2 AND id=$16 RETURNING *`
      : `INSERT INTO relations.claims(part_id,source_id,source_revision,kind,brand,number,name,conditions,reason,quantity,
        decision,target_id,target_brand_id,target_primary,updated_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,old?[...values,old.id]:values)).rows[0];
    await audit(c,actor,'relations.claim.saved','relations.claims',item.id,'success',
      {part_id:id,before:JSON.stringify(old),after:JSON.stringify(item)});
    return read(c,id);
  });
}
