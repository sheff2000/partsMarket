import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Fail } from '../../catalog/routes.js';

type Target='source'|'snapshot';
type Source={id:string;name:string;url:string;revision:string;enabled:boolean};
type Version={id:string;revision:string;active:boolean;created_at:Date;activated_at:Date|null};
type SectionCounts={section_ids:string[];sections:number;api_requests:number;running:number};
type HistoryCounts={classifications:number;rubric_updates:number;group_rules:number};

export async function deletionPlan(c:pg.PoolClient,target:Target,id:string,fail:Fail) {
  // Serialize against MCP classification saves and the dispatch of new API jobs.
  await c.query('SELECT pg_advisory_xact_lock(742001,12)');
  await c.query('SELECT pg_advisory_xact_lock(742001,11)');
  const sourceId=target==='source'?id:
    (await c.query<{source_id:string}>('SELECT source_id FROM taxonomy.snapshots WHERE id=$1',[id])).rows[0]?.source_id;
  if(!sourceId) fail(404,'Снимок не найден.');
  const source=(await c.query<Source>('SELECT id,name,url,revision,enabled FROM taxonomy.snapshot_sources WHERE id=$1 FOR UPDATE',[sourceId])).rows[0];
  if(!source) fail(404,'Источник не найден.');
  const versions=(await c.query<Version>(`SELECT id,revision,active,created_at,activated_at FROM taxonomy.snapshots
    WHERE source_id=$1 AND ($2::uuid IS NULL OR id=$2) ORDER BY id FOR UPDATE`,
  [sourceId,target==='snapshot'?id:null])).rows;
  if(target==='snapshot'&&!versions.length) fail(404,'Снимок не найден.');
  const ids=versions.map(version=>version.id);
  const counts=(await c.query<SectionCounts>(`SELECT coalesce(array_agg(id ORDER BY id),'{}') AS section_ids,
    count(*)::int AS sections,count(*) FILTER(WHERE method='api')::int AS api_requests,
    count(*) FILTER(WHERE state='running' AND started_at>=now()-interval '5 minutes')::int AS running
    FROM taxonomy.snapshot_sections WHERE snapshot_id=ANY($1::uuid[])`,[ids])).rows[0]!;
  const {section_ids, ...observations}=counts;
  const {paths}= (await c.query<{paths:number}>(`SELECT count(*)::int AS paths FROM (
    SELECT DISTINCT version_id,node->'path' AS path FROM taxonomy.snapshot_effective_sections
    CROSS JOIN LATERAL jsonb_array_elements(nodes) node WHERE version_id=ANY($1::uuid[])
    ) p`,[ids])).rows[0]!;
  const {dependencies}=(await c.query<{dependencies:number}>(`SELECT count(*)::int AS dependencies FROM (
    SELECT id FROM taxonomy.snapshots WHERE continued_from=ANY($1::uuid[]) AND NOT id=ANY($1::uuid[])
    UNION
    SELECT snapshot_id FROM taxonomy.snapshot_inherited_sections WHERE section_id=ANY($2::uuid[])
      AND NOT snapshot_id=ANY($1::uuid[])
    ) d`,[ids,section_ids])).rows[0]!;
  // Reference evidence is copied into the history. Also match original sections
  // because an inherited observation may have been used from another version.
  const {classification_running,...history}=(await c.query<HistoryCounts&{classification_running:number}>(`SELECT
    (SELECT count(*)::int FROM enrichment.runs WHERE block='classification' AND
      (jsonb_path_query_array(result,'$.**.snapshot_id') ?| $1::text[] OR
       jsonb_path_query_array(result,'$.**.section_id') ?| $2::text[])) AS classifications,
    (SELECT count(*)::int FROM taxonomy.rubric_updates WHERE
      (jsonb_path_query_array(context->'references','$.**.snapshot_id') ?| $1::text[] OR
       jsonb_path_query_array(context->'references','$.**.section_id') ?| $2::text[])) AS rubric_updates,
    (SELECT count(*)::int FROM staff.audit_events WHERE event_code='taxonomy.group_rule.accepted' AND
      (jsonb_path_query_array(details,'$.**.snapshot_id') ?| $1::text[] OR
       jsonb_path_query_array(details,'$.**.section_id') ?| $2::text[])) AS group_rules,
    (SELECT count(*)::int FROM enrichment.runs WHERE $3 AND block='classification' AND status='running'
      AND prompt_version>=4 AND dispatched_at IS NOT NULL) AS classification_running`,
    [ids,section_ids,versions.some(version=>version.activated_at!==null)])).rows[0]!;
  const blockers:string[]=[];
  if(observations.running) blockers.push('Дождитесь завершения исследований этого снимка.');
  if(classification_running) blockers.push('Дождитесь завершения уже запущенной классификации ИИ.');
  if(dependencies) blockers.push('Другие версии используют эти результаты. Сначала удалите зависимые версии или проверьте удаление источника целиком.');
  if(history.classifications||history.rubric_updates||history.group_rules)
    blockers.push('Снимок уже используется в истории классификации или обновлениях рекомендуемого рубрикатора. Для исключения из новых исследований выключите источник.');
  const plan={target,source,versions,observations,paths,dependencies,history,classification_running,blockers,allowed:!blockers.length};
  const token=createHash('sha256').update(JSON.stringify({...plan,section_ids})).digest('hex');
  return {...plan,token};
}

export async function deleteSnapshot(c:pg.PoolClient,plan:Awaited<ReturnType<typeof deletionPlan>>) {
  const ids=plan.versions.map(version=>version.id);
  await c.query(`INSERT INTO taxonomy.deleted_snapshot_api_usage(usage_day,requests)
    SELECT (started_at AT TIME ZONE 'Europe/Kyiv')::date,count(*)
    FROM taxonomy.snapshot_sections WHERE snapshot_id=ANY($1::uuid[]) AND method='api' GROUP BY 1
    ON CONFLICT(usage_day) DO UPDATE SET requests=taxonomy.deleted_snapshot_api_usage.requests+excluded.requests`,[ids]);
  await c.query('DELETE FROM taxonomy.snapshot_inherited_sections WHERE snapshot_id=ANY($1::uuid[])',[ids]);
  await c.query('DELETE FROM taxonomy.snapshot_sections WHERE snapshot_id=ANY($1::uuid[])',[ids]);
  await c.query('DELETE FROM taxonomy.snapshots WHERE id=ANY($1::uuid[])',[ids]);
  if(plan.target==='source') await c.query('DELETE FROM taxonomy.snapshot_sources WHERE id=$1',[plan.source.id]);
}
