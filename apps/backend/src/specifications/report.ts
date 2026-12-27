import type pg from 'pg';
import { assessSpecifications, ruleVersion, type Snapshot } from './assessment.js';
import { deletedNamesForType, deletedParameterNames, deletedTypeTerms, type Parameter } from './vocabulary.js';
import { proposalRules } from './proposal-rules.js';

// One attempt per part. Do not fall back to an older answer after a failure,
// a dismissal or an identity change. Keep comparisons in catalog.strict_key.
const snapshots=`WITH latest AS MATERIALIZED (
  SELECT DISTINCT ON (part_id) part_id,id,batch_id,brand_id,brand,number,status,origin,
    seen_at,dismissed_at,finished_at,result
  FROM enrichment.runs
  WHERE block='specifications' AND ($1::uuid[] IS NULL OR part_id=ANY($1::uuid[]))
    AND ($2::uuid IS NULL OR part_id>$2)
  ORDER BY part_id,started_at DESC,id DESC LIMIT 100
)
SELECT r.part_id,t.type_id,p.revision AS part_revision,b.revision AS brand_revision,
  r.id AS run_id,r.batch_id,r.origin,r.status,r.result->'attributes' AS attributes,
  r.dismissed_at IS NOT NULL AS dismissed,r.seen_at IS NOT NULL AS seen,
  r.brand_id<>p.brand_id OR catalog.strict_key(r.brand)<>catalog.strict_key(b.name)
    OR catalog.strict_key(r.number)<>n.strict_key AS stale,
  ARRAY(SELECT DISTINCT a->>'parameter' FROM enrichment.runs d
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(d.result->'attributes')='array'
      THEN d.result->'attributes' ELSE '[]' END) a
    WHERE d.part_id=r.part_id AND d.block='specifications' AND d.dismissed_at IS NOT NULL AND d.id<>r.id
      AND d.brand_id=r.brand_id AND catalog.strict_key(d.brand)=catalog.strict_key(r.brand)
      AND catalog.strict_key(d.number)=catalog.strict_key(r.number) AND a->>'parameter' IS NOT NULL
  ) AS prior_rejections,
  ARRAY(SELECT DISTINCT jsonb_build_object('term_key',h.term_key,'parameter_id',coalesce(q.merged_into,q.id))
    FROM specs.type_terms h JOIN specs.parameters q ON q.id=h.parameter_id
    JOIN specs.part_values old ON old.parameter_id=coalesce(q.merged_into,q.id) AND old.part_id=r.part_id AND old.run_id=r.id
    WHERE h.type_id=t.type_id
  ) AS historical_terms,
  ARRAY(SELECT DISTINCT jsonb_build_object('type_id',h.type_id,'source_parameter_id',coalesce(source.merged_into,source.id),
      'source_unit',h.source_unit,'source_value',h.source_value,'target_parameter_id',coalesce(target.merged_into,target.id))
    FROM specs.proposal_value_mappings h JOIN specs.parameters source ON source.id=h.source_parameter_id
    JOIN specs.parameters target ON target.id=h.target_parameter_id
    WHERE h.type_id IS NOT DISTINCT FROM t.type_id AND EXISTS(SELECT FROM specs.part_values old
      WHERE old.part_id=r.part_id AND old.run_id=r.id AND old.parameter_id IN
        (coalesce(source.merged_into,source.id),coalesce(target.merged_into,target.id)))
  ) AS historical_mappings,
  ARRAY(SELECT jsonb_build_object('url',src->>'url','id',s.id,
    'original',s.revision=1 AND (s.run_id=r.id OR (s.recorded_at<=r.finished_at
      AND s.source_name=src->>'source_name' AND s.original_name=src->>'original_name' AND s.findings=src->>'findings')),
    'revision',s.revision::text,'decision',s.decision,
    'stale',s.brand_id<>p.brand_id OR catalog.strict_key(s.brand_name)<>catalog.strict_key(b.name)
      OR catalog.strict_key(s.number)<>n.strict_key,
    'identity',CASE WHEN NOT (src ? 'brand' OR src ? 'number') THEN 'missing'
      WHEN catalog.strict_key(src->>'brand')=catalog.strict_key(b.name)
        AND EXISTS(SELECT FROM catalog.part_numbers x WHERE x.part_id=r.part_id
          AND x.strict_key=catalog.strict_key(src->>'number')) THEN 'exact' ELSE 'mismatch' END)
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'sources')='array'
      THEN r.result->'sources' ELSE '[]' END) src
    LEFT JOIN evidence.part_sources s ON s.part_id=r.part_id AND s.url=src->>'url'
  ) AS sources,
  ARRAY(SELECT jsonb_build_object('parameter_id',v.parameter_id,'state',v.state,'value',v.value,
    'reviewed',v.reviewed_at IS NOT NULL,'revision',v.revision::text,'stale',v.stale,'run_id',base.run_id,
    'urls',ARRAY(SELECT s.url FROM specs.value_sources l JOIN evidence.part_sources s ON s.id=l.source_id
      WHERE l.part_id=v.part_id AND l.parameter_id=v.parameter_id ORDER BY s.url),
    'initial',(SELECT jsonb_build_object('run_id',h.run_id,'value',h.snapshot->>'value',
      'urls',ARRAY(SELECT s.snapshot->>'url' FROM specs.version_sources l
        JOIN evidence.source_versions s ON s.part_id=l.part_id AND s.source_id=l.source_id AND s.revision=l.source_revision
        WHERE l.part_id=h.part_id AND l.parameter_id=h.parameter_id AND l.value_revision=h.revision ORDER BY s.snapshot->>'url'))
      FROM specs.value_versions h WHERE h.part_id=v.part_id AND h.parameter_id=v.parameter_id AND h.revision=1))
    FROM specs.checked_values v JOIN specs.part_values base USING(part_id,parameter_id) WHERE v.part_id=r.part_id
  ) AS current
FROM latest r JOIN catalog.parts p ON p.id=r.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN taxonomy.part_type_assignments t ON t.part_id=p.id ORDER BY r.part_id`;

export async function definitions(c:pg.PoolClient) {
  return (await c.query<Parameter>(`SELECT id,name,kind,unit,options,identification,common,
    p.global_aliases,p.revision,false AS recommended,false AS related,ARRAY[]::text[] AS examples FROM specs.active_parameters p`)).rows;
}

export async function typeTerms(c:pg.PoolClient,types:string[],parameters:Parameter[]) {
  const terms=new Map<string,Map<string,Parameter>>();
  if(types.length && (await c.query("SELECT to_regclass('specs.current_terms') IS NOT NULL AS ready")).rows[0].ready) {
    const byId=new Map(parameters.map(p=>[p.id,p]));
    const assigned=await c.query(`SELECT type_id,term_key,parameter_id FROM specs.current_terms
      WHERE type_id=ANY($1) AND parameter_id IS NOT NULL`,[types]);
    for(const t of assigned.rows) {
      const target=byId.get(t.parameter_id);
      if(!target) continue;
      if(!terms.has(t.type_id)) terms.set(t.type_id,new Map());
      terms.get(t.type_id)!.set(t.term_key,target);
    }
  }
  return terms;
}

async function assessPage(c:pg.PoolClient,rows:Snapshot[],parameters:Parameter[],deleted:ReadonlySet<string>) {
  const ids=[...new Set(rows.flatMap(r=>r.type_id?[r.type_id]:[]))];
  const terms=await typeTerms(c,ids,parameters);
  const deletedTerms=await deletedTypeTerms(c,ids);
  const rules=await proposalRules(c,[...new Set(rows.map(row=>row.type_id??null))]);
  return rows.map(row=>assessSpecifications(row,parameters,row.type_id?terms.get(row.type_id):undefined,
    deletedNamesForType(deleted,deletedTerms,row.type_id),rules.get(row.type_id??null)));
}

export async function assessParts(c:pg.PoolClient,ids:string[]) {
  if(ids.length>100) throw new RangeError('Too many parts');
  const rows=(await c.query<Snapshot>(snapshots,[ids,null])).rows;
  const parameters=await definitions(c);
  return assessPage(c,rows,parameters,await deletedParameterNames(c));
}

export async function assessPart(c:pg.PoolClient,id:string) {
  return (await assessParts(c,[id]))[0]??null;
}

function counters() {
  return {parts:0,parameters:0,exact:0,legacy:0,review:0,protected:0,
    statuses:{} as Record<string,number>, reasons:{} as Record<string,number>};
}

export async function specificationReport(pool:pg.Pool) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await c.query("SET LOCAL statement_timeout='20s'; SET LOCAL jit=off");
    const parameters=await definitions(c);
    const deleted=await deletedParameterNames(c);
    const totals={api:counters(),codex_mcp:counters()};
    const strict={parts:0,parameters:0}, expanded={parts:0,parameters:0};
    let after:string|null=null;
    for(;;) {
      const page:pg.QueryResult<Snapshot>=await c.query(snapshots,[null,after]);
      for(const row of await assessPage(c,page.rows,parameters,deleted)) {
        const {status,items}=row;
        const count=totals[row.origin];
        count.parts++;
        const exact=items.filter(i=>i.outcome==='exact').length;
        const eligible=items.filter(i=>i.would_enter_storefront).length;
        if(exact) strict.parts++;
        if(eligible) expanded.parts++;
        strict.parameters+=exact;
        expanded.parameters+=eligible;
        count.statuses[status]=(count.statuses[status]??0)+1;
        for(const item of items) {
          count.parameters++;
          count[item.outcome]++;
          for(const reason of item.reasons) count.reasons[reason]=(count.reasons[reason]??0)+1;
        }
      }
      if(page.rows.length<100) break;
      after=page.rows.at(-1)!.part_id;
    }
    return {rule:ruleVersion,strict,expanded,...totals};
  } finally {
    try { await c.query('ROLLBACK'); } finally { c.release(); }
  }
}
