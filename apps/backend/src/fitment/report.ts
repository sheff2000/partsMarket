import type pg from 'pg';
import { assessFitment, classifyNote, fitmentRule, noteKey, spellingCheck, type Evidence, type Spelling } from './assessment.js';

// Include pending spellings from other parts, even across page boundaries.
// They can warn of a collision but cannot become aliases or prove a fit.
const names=`SELECT '' AS scope,key FROM vehicles.make_names
  UNION SELECT 'id:'||make_id::text,key FROM vehicles.model_names
  UNION SELECT '',f.raw_make_key FROM fitment.claims f WHERE f.decision='pending' AND f.model_year IS NOT NULL
    AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=f.part_id AND d.deferred_at IS NOT NULL)
  UNION SELECT coalesce('id:'||n.make_id::text,'name:'||f.raw_make_key),f.raw_model_key
    FROM fitment.claims f LEFT JOIN vehicles.make_names n ON n.key=f.raw_make_key
    WHERE f.decision='pending' AND f.model_year IS NOT NULL
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=f.part_id AND d.deferred_at IS NOT NULL)`;

// A URL may be shared with an older block. Use the page observation from
// this fitment run, never the description or article of a different run.
const evidence=`WITH pages AS MATERIALIZED (
  SELECT r.id,r.part_id,r.brand_id,r.brand,r.number,r.dismissed_at,r.origin AS run_origin,src->>'url' AS url,
    (r.result->>'fitment_incomplete'='true' OR r.result->>'uncertainty' LIKE '%Часть строк исключена из-за формата%') AS incomplete,
    src->>'brand' AS page_brand,src->>'number' AS page_number,src->>'origin' AS origin,src->>'findings' AS findings,
    src->>'accessed_on' AS accessed_on
  FROM enrichment.runs r CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(r.result->'sources')='array' THEN r.result->'sources' ELSE '[]' END) src
  WHERE r.part_id=ANY($1::uuid[]) AND r.block='fitment' AND r.status='completed'
)
SELECT f.id,f.part_id,f.source_id,f.make_key,f.model_key,f.model_year,f.display_make,f.display_model,
  ARRAY(SELECT x.number FROM catalog.part_numbers x WHERE x.part_id=f.part_id ORDER BY x.number) AS article_numbers,
  coalesce(to_jsonb(original)->'guidance','{}'::jsonb) AS guidance,
  f.source_year_from,f.source_year_to,link.vehicle_id IS NOT NULL AS linked,
  f.run_id,f.revision,f.source_revision,f.current_revision,f.url,s.page_brand,s.page_number,s.origin,s.findings,
  s.run_origin,s.accessed_on,
  f.make,f.model,coalesce(s.incomplete,false) AS incomplete,
  coalesce('id:'||old_make.make_id,'name:'||(f.proposal_key::jsonb->>0)) AS original_make,
  coalesce('id:'||old_model.model_id,'name:'||(f.proposal_key::jsonb->>1)) AS original_model,
  (f.proposal_key::jsonb->>2)::integer AS original_year,
  f.matched_vehicle,f.verdict,f.decision,f.details,f.note,f.reference_reason,f.conflict,
  (f.revision<>1 OR f.proposal_key IS NULL OR f.run_id IS NULL OR f.whole_year OR f.diagram_id IS NOT NULL
    OR s.dismissed_at IS NOT NULL) AS protected,
  (f.stale OR (s.id IS NOT NULL AND
    (s.brand_id IS DISTINCT FROM p.brand_id OR catalog.strict_key(s.brand) IS DISTINCT FROM catalog.strict_key(b.name)
      OR catalog.strict_key(s.number) IS DISTINCT FROM n.strict_key))) AS stale,
  CASE WHEN s.id IS NULL OR coalesce(trim(s.page_brand),'')='' OR coalesce(trim(s.page_number),'')='' THEN 'missing'
    WHEN catalog.strict_key(s.page_brand)<>catalog.strict_key(b.name) OR NOT EXISTS(
      SELECT FROM catalog.part_numbers x WHERE x.part_id=f.part_id AND x.strict_key=catalog.strict_key(s.page_number))
      THEN 'mismatch'
    WHEN s.origin IN ('manufacturer','catalog','dealer') AND length(trim(s.findings))>0 THEN 'exact'
    ELSE 'weak' END AS page
FROM fitment.review_claims f JOIN fitment.claims original ON original.id=f.id
JOIN catalog.parts p ON p.id=f.part_id JOIN catalog.brands b ON b.id=p.brand_id
JOIN catalog.part_numbers n ON n.id=p.primary_number_id
LEFT JOIN fitment.part_links link ON link.part_id=f.part_id AND link.vehicle_id=f.matched_vehicle
LEFT JOIN pages s ON s.part_id=f.part_id AND s.id=f.run_id AND s.url=f.url
LEFT JOIN vehicles.make_names old_make ON f.revision>1 AND old_make.key=f.proposal_key::jsonb->>0
LEFT JOIN vehicles.model_names old_model ON old_model.make_id=old_make.make_id AND old_model.key=f.proposal_key::jsonb->>1
WHERE f.part_id=ANY($1::uuid[]) ORDER BY f.part_id,f.id`;

type Observation=Evidence & {run_id:string|null;url:string;page_brand:string|null;page_number:string|null;
  origin:string|null;findings:string|null};

export async function fitmentPage(c:pg.PoolClient,ids:string[],suspect?:(row:Evidence)=>boolean) {
  if(ids.length>100) throw new RangeError('Too many parts');
  suspect??=spellingCheck((await c.query<Spelling>(names)).rows);
  const rows=(await c.query<Observation>(evidence,[ids])).rows;
  return {rows,groups:assessFitment(rows,suspect),suspect};
}

export async function fitmentReport(pool:pg.Pool) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await c.query("SET LOCAL statement_timeout='30s'; SET LOCAL jit=off");
    const suspect=spellingCheck((await c.query<Spelling>(names)).rows);
    const count={pending_fits:0,reference_fits:0,annual_pairs:0,no_positive:0,ready:0,check_notes:0,review:0};
    const reasons:Record<string,number>={},namesToReview=new Set<string>();
    const makes=new Set<string>(),models=new Set<string>(),cars=new Set<string>(),parts=new Set<string>(),notes=new Set<string>();
    const recognized=new Set<string>(),unresolved=new Set<string>(),readyParts=new Set<string>(),readyCars=new Set<string>();
    const annual={from_range:0,single_year:0,other:0,existing_car_pairs:0,already_linked:0};
    let existing=0,conditions=0,multiSource=0,readyExisting=0,copyReview=0,after:string|null=null;
    for(;;) {
      const page:pg.QueryResult<{part_id:string}>=await c.query(`SELECT DISTINCT part_id FROM fitment.claims
        WHERE decision='pending' AND ($1::uuid IS NULL OR part_id>$1) ORDER BY part_id LIMIT 100`,[after]);
      if(!page.rows.length) break;
      const {rows,groups}=await fitmentPage(c,page.rows.map(r=>r.part_id),suspect);
      for(const r of rows) if(r.decision==='pending' && r.verdict==='fits') {
        count.pending_fits++;
        if(r.model_year!==null) {
          if(r.source_year_from && r.source_year_to && r.source_year_from<r.source_year_to) annual.from_range++;
          else if(r.source_year_from===r.model_year && r.source_year_to===r.model_year) annual.single_year++;
          else annual.other++;
        }
        if(r.reference_reason) count.reference_fits++;
        else if(!r.protected && r.note.trim()) {
          (classifyNote(r)==='unresolved'?unresolved:recognized).add(noteKey(r));
        }
      }
      const linked=new Set(rows.filter(r=>r.linked).map(r=>r.id));
      for(const g of groups) {
        if(!g.conditions.length) {count.no_positive++;continue;}
        count.annual_pairs++;
        if(g.existing) annual.existing_car_pairs++;
        if(linked.has(g.first)) annual.already_linked++;
        if(g.outcome==='ready') {
          count.ready++;
          if(g.conditions.some(b=>!b.wording)) copyReview++;
          readyParts.add(g.part);
          if(g.existing) readyExisting++;
          else readyCars.add(JSON.stringify([g.make,g.model,g.year]));
        }
        else if(g.outcome==='check_notes') count.check_notes++;
        else count.review++;
        for(const reason of g.reasons) reasons[reason]=(reasons[reason]??0)+1;
        if(g.reasons.includes('name')) namesToReview.add(JSON.stringify([g.make,g.model]));
        if(g.outcome==='review') continue;
        for(const key of g.notes) notes.add(key);
        parts.add(g.part);
        if(g.existing) existing++;
        else cars.add(JSON.stringify([g.make,g.model,g.year]));
        if(g.make.startsWith('name:')) makes.add(g.make);
        if(g.model.startsWith('name:')) models.add(JSON.stringify([g.make,g.model]));
        conditions+=g.conditions.length;
        multiSource+=g.conditions.filter(bundle=>bundle.sources.length>1).length;
      }
      after=page.rows.at(-1)!.part_id;
      if(page.rows.length<100) break;
    }
    return {rule:fitmentRule,...count,annual,reasons,names_to_review:namesToReview.size,
      candidate_scope:{parts:readyParts.size,existing_car_pairs:readyExisting,new_cars:readyCars.size,copy_review:copyReview},
      positive_note_groups:{recognized:[...recognized].filter(k=>!unresolved.has(k)).length,unresolved:unresolved.size},
      if_notes_clear:{pairs:count.ready+count.check_notes,parts:parts.size,
      source_notes:notes.size,existing_car_pairs:existing,new_cars:cars.size,new_models:models.size,new_makes:makes.size,
      conditions,multiple_sources:multiSource}};
  } finally {
    try {await c.query('ROLLBACK');} finally {c.release();}
  }
}
