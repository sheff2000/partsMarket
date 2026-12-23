import type pg from 'pg';
import { proposalHash } from './claims.js';
import { baseVehicle, separateVersions } from './model.js';

// One-time local maintenance. Caller owns the transaction. This is never
// available to the web server or MCP. Do not migrate a page, a historical
// batch or an independent link by guessing how to merge it.
export async function consolidateModels(c:pg.Client) {
  const rules=JSON.stringify(separateVersions);
  const scope=`FROM fitment.claims f JOIN jsonb_to_recordset($1) r(make text,name text)
    ON f.raw_make_key=vehicles.name_key(r.make) AND f.raw_model_key=vehicles.name_key(r.name)`;
  await c.query(`SELECT id FROM catalog.parts WHERE id IN (SELECT f.part_id ${scope}) ORDER BY id FOR UPDATE`,[rules]);
  await c.query('SELECT pg_advisory_xact_lock(742001,34)');
  const claims=(await c.query(`SELECT f.* ${scope} ORDER BY f.id FOR UPDATE OF f`,[rules])).rows;
  const cars=(await c.query(`SELECT d.*,base.id AS target FROM vehicles.directory d
    JOIN jsonb_to_recordset($1) r(make text,name text,model text)
      ON vehicles.name_key(d.make)=vehicles.name_key(r.make) AND vehicles.name_key(d.model)=vehicles.name_key(r.name)
    LEFT JOIN vehicles.directory base ON base.make_id=d.make_id AND base.model_year=d.model_year
      AND vehicles.name_key(base.model)=vehicles.name_key(r.model) ORDER BY d.id`,[rules])).rows;
  const target=new Map(cars.map(d=>[d.id,d.target]));
  if(!claims.length && !cars.length) return {claims:0,cars:0,links:0};
  const ids=[...target.keys()];
  const links=(await c.query('SELECT * FROM fitment.part_links WHERE vehicle_id=ANY($1::uuid[])',[ids])).rows;
  if(cars.some(d=>!d.target) || links.some(l=>!claims.some(f=>f.vehicle_id===l.vehicle_id && f.part_id===l.part_id)))
    throw new Error('Missing base car or unrelated link');
  for(const f of claims) {
    const next=baseVehicle(f,f.details);
    if(!next || f.whole_year || f.diagram_id || !f.proposal_key || f.verdict!=='fits' ||
      !(f.decision==='pending' && f.revision==='1' || f.decision==='confirmed' && target.has(f.vehicle_id)))
      throw new Error('Unresolved model or decision');
    const car=target.get(f.vehicle_id)??null;
    if(car && !(await c.query('SELECT FROM fitment.part_links WHERE vehicle_id=$1 AND part_id=$2',[car,f.part_id])).rowCount)
      throw new Error('This is not a duplicate annual link');
    const hash=proposalHash(f.verdict,next.details,f.note);
    await c.query(`UPDATE fitment.claims SET model=$2,details=$3,vehicle_id=$4,
      proposal_key=jsonb_build_array(raw_make_key,vehicles.name_key($2),model_year,$5::text)::text,
      revision=revision+CASE WHEN decision='confirmed' THEN 1 ELSE 0 END,updated_at=clock_timestamp()
      WHERE id=$1`,[f.id,next.model,next.details,car,hash]);
  }
  if((await c.query(`SELECT FROM fitment.review_claims WHERE id=ANY($1::uuid[]) AND (stale OR conflict)`,
    [claims.map(f=>f.id)])).rowCount) throw new Error('Stale source or conflicting evidence');
  // FKs also block deletion if an old year has a page, a research run,
  // rollback history or an alias that would otherwise be lost.
  await c.query('DELETE FROM fitment.part_links WHERE vehicle_id=ANY($1::uuid[])',[ids]);
  await c.query('DELETE FROM vehicles.cars WHERE id=ANY($1::uuid[])',[ids]);
  const models=[...new Set(cars.map(d=>d.model_id))];
  await c.query(`DELETE FROM vehicles.model_names n USING vehicles.models m
    WHERE n.model_id=m.id AND n.name=m.name AND m.id=ANY($1::uuid[])`,[models]);
  await c.query('DELETE FROM vehicles.models WHERE id=ANY($1::uuid[])',[models]);
  await c.query(`INSERT INTO staff.audit_events(event_code,outcome,resource_type,details)
    VALUES ('fitment.models.consolidated','success','fitment.claims',$1)`,[{claims,cars,links,rules:separateVersions}]);
  return {claims:claims.length,cars:cars.length,links:links.length};
}
