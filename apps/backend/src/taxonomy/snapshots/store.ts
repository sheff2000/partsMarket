import type pg from 'pg';
import type { Fail } from '../../catalog/routes.js';
import { sameSite, type Section, type SnapshotNode } from './contract.js';

export async function sources(c:pg.PoolClient) {
  return (await c.query(`SELECT s.*,coalesce((SELECT json_agg(v ORDER BY v.created_at DESC,v.id) FROM (
    SELECT t.id,t.revision,t.created_at,t.activated_at,t.active,t.continued_from,stats.*,
      (SELECT count(*)::int FROM taxonomy.snapshot_observations x WHERE x.version_id=t.id AND state='completed') AS completed,
      (SELECT count(*)::int FROM taxonomy.snapshot_inherited_sections i WHERE i.snapshot_id=t.id) AS inherited_count,
      (SELECT count(*)::int FROM taxonomy.snapshot_sections x WHERE x.snapshot_id=t.id AND state='running' AND started_at>=now()-interval '5 minutes') AS running
    FROM taxonomy.snapshots t CROSS JOIN LATERAL (
      WITH effective AS (
        SELECT scope,complete,finished_at,nodes,inherited,started_at,id FROM taxonomy.snapshot_effective_sections WHERE version_id=t.id
      ), latest AS (
        SELECT DISTINCT ON (scope) scope,complete,finished_at
        FROM effective ORDER BY scope,inherited ASC,started_at DESC,id DESC
      ), paths AS (
        SELECT DISTINCT n->'path' AS path FROM effective CROSS JOIN LATERAL jsonb_array_elements(nodes) n
      )
      SELECT (SELECT count(*)::int FROM paths) AS node_count,
        (SELECT coalesce(max(jsonb_array_length(path)),0) FROM paths) AS max_depth,
        (SELECT max(finished_at) FROM effective) AS captured_at,
        (SELECT coalesce(bool_and(complete) AND bool_or(cardinality(scope)=0),false) FROM latest) AS coverage_complete
    ) stats WHERE t.source_id=s.id) v),'[]') AS snapshots
    FROM taxonomy.snapshot_sources s ORDER BY lower(s.name),s.id`)).rows;
}

export async function snapshot(c:pg.PoolClient,id:string,fail:Fail,lock=false) {
  const row=(await c.query(`SELECT t.*,s.name AS source_name,s.url AS source_url FROM taxonomy.snapshots t
    JOIN taxonomy.snapshot_sources s ON s.id=t.source_id WHERE t.id=$1${lock?' FOR UPDATE OF t':''}`,[id])).rows[0];
  if(!row) fail(404,'Снимок не найден.');
  return row;
}

export async function sections(c:pg.PoolClient,id:string) {
  return (await c.query(`SELECT o.id,o.snapshot_id AS origin_snapshot_id,o.scope,o.method,o.model,o.inherited,
    CASE WHEN o.state='running' AND o.started_at<now()-interval '5 minutes' THEN 'failed' ELSE o.state END AS state,
    o.started_at,o.finished_at,o.complete,o.coverage,
    CASE WHEN o.state='running' AND o.started_at<now()-interval '5 minutes' THEN 'Запуск прерван. Повторите ветвь.' ELSE o.error END AS error,
    o.nodes,e.id IS NOT NULL AS effective
    FROM taxonomy.snapshot_observations o LEFT JOIN taxonomy.snapshot_effective_sections e ON e.version_id=o.version_id AND e.id=o.id
    WHERE o.version_id=$1 ORDER BY o.inherited DESC,o.started_at,o.id`,[id])).rows;
}

export function mergedNodes(rows:{state:string;effective:boolean;nodes:SnapshotNode[]}[]) {
  const nodes=new Map<string,SnapshotNode>();
  for(const row of rows) if(row.state==='completed'&&row.effective) {
    for(const node of row.nodes) nodes.set(JSON.stringify(node.path),node);
  }
  return [...nodes.values()].sort((a,b)=>JSON.stringify(a.path).localeCompare(JSON.stringify(b.path)));
}

export async function continueSnapshot(c:pg.PoolClient,id:string,actor:string,fail:Fail) {
  const hint=await snapshot(c,id,fail);
  await c.query('SELECT FROM taxonomy.snapshot_sources WHERE id=$1 FOR UPDATE',[hint.source_id]);
  const base=await snapshot(c,id,fail,true);
  if(!base.activated_at) return {id:base.id,reused:true};
  const existing=(await c.query('SELECT id FROM taxonomy.snapshots WHERE continued_from=$1 AND activated_at IS NULL',[id])).rows[0];
  if(existing) return {id:existing.id,reused:true};
  const {rows:[draft]}=await c.query(`INSERT INTO taxonomy.snapshots(source_id,created_by,continued_from)
    VALUES($1,$2,$3) RETURNING id`,[base.source_id,actor,id]);
  await c.query(`INSERT INTO taxonomy.snapshot_inherited_sections(snapshot_id,section_id)
    SELECT $1,id FROM taxonomy.snapshot_effective_sections WHERE version_id=$2`,[draft.id,id]);
  return {id:draft.id,reused:false};
}

export async function editable(c:pg.PoolClient,id:string,revision:string,fail:Fail) {
  const row=await snapshot(c,id,fail,true);
  if(row.activated_at || row.revision!==revision) fail(409,'Снимок уже активирован или изменён. Обновите данные.');
  return row;
}
export function validateSection(data:Section,url:string,fail:Fail) {
  if(data.nodes.some(node=>!sameSite(node.source_url,url))) fail(400,'Ссылка на рубрику должна относиться к выбранному сайту.');
}

export async function closeInterrupted(c:pg.PoolClient,id:string) {
  await c.query(`UPDATE taxonomy.snapshot_sections SET state='failed',finished_at=clock_timestamp(),error='Запуск прерван. Повторите ветвь.'
    WHERE snapshot_id=$1 AND state='running' AND started_at<now()-interval '5 minutes'`,[id]);
}

export async function saveMcpSection(c:pg.PoolClient,id:string,revision:string,data:Section,actor:string,fail:Fail) {
  const row=await editable(c,id,revision,fail);
  validateSection(data,row.source_url,fail);
  await closeInterrupted(c,id);
  if((await c.query("SELECT FROM taxonomy.snapshot_sections WHERE snapshot_id=$1 AND state='running' AND scope=$2",[id,data.scope])).rowCount)
    fail(409,'Эту ветвь уже исследует API.');
  const {rows:[saved]}=await c.query(`INSERT INTO taxonomy.snapshot_sections(snapshot_id,scope,method,state,actor_id,finished_at,nodes,complete,coverage)
    VALUES($1,$2,'mcp','completed',$3,clock_timestamp(),$4,$5,$6) RETURNING id`,
    [id,data.scope,actor,JSON.stringify(data.nodes),data.complete,data.coverage]);
  await c.query('UPDATE taxonomy.snapshots SET revision=revision+1 WHERE id=$1',[id]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'taxonomy.snapshot.section.saved','success','taxonomy.snapshots',$2,$3)`,
    [actor,id,{section_id:saved.id,scope:data.scope,nodes:data.nodes.length}]);
  return {id:saved.id,revision:String(BigInt(revision)+1n)};
}

export async function activate(c:pg.PoolClient,id:string,revision:string,actor:string,fail:Fail) {
  const hint=await snapshot(c,id,fail);
  await c.query('SELECT FROM taxonomy.snapshot_sources WHERE id=$1 FOR UPDATE',[hint.source_id]);
  const row=await snapshot(c,id,fail,true);
  if(row.revision!==revision) fail(409,'Снимок изменился. Обновите данные.');
  await closeInterrupted(c,id);
  const items=await sections(c,id);
  if(items.some(x=>x.state==='running')) fail(409,'Дождитесь завершения исследования.');
  if(!mergedNodes(items).length) fail(400,'В снимке нет рубрик.');
  await c.query('UPDATE taxonomy.snapshots SET active=false,revision=revision+1 WHERE source_id=$1 AND active AND id<>$2',[row.source_id,id]);
  await c.query(`UPDATE taxonomy.snapshots SET active=true,activated_at=coalesce(activated_at,clock_timestamp()),
    activated_by=coalesce(activated_by,$2),revision=revision+1 WHERE id=$1`,[id,actor]);
}
