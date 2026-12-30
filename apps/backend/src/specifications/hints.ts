import type pg from 'pg';
import { deletedParameterNamesForPart, matchParameter, termKey, type Parameter } from './vocabulary.js';
import { proposalRulesForPart, ignoredClaim } from './proposal-rules.js';

type Field={name:string;unit:string};
type Context={id:string;part_id:string;batch_id:string|null};

// Send only short labels and unit spellings, never the other part's facts,
// occurrences, URLs, scope IDs or notes. Unknown labels are untrusted data.
const label=/^[\p{L}][\p{L}\p{M} ()\-/,]{1,79}$/u;
const unit=/^[\p{L}²³°%/·-]{0,12}$/u;

export async function batchHints(db:pg.Pool|pg.PoolClient,run:Context,parameters:Parameter[]) {
  if(!run.batch_id || !(await db.query("SELECT to_regclass('specs.current_terms') IS NOT NULL AS ready")).rows[0].ready) return [];
  const {rows}=await db.query(`WITH members AS (
    SELECT p.id,a.type_id,
      CASE WHEN a.type_id IS NULL THEN catalog.strict_key(t.result->>'part_type') END AS suggested,
      cat.category_id
    FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_categories cat ON cat.part_id=p.id AND cat.is_primary
    LEFT JOIN taxonomy.pending pending ON pending.part_id=p.id
    LEFT JOIN enrichment.runs t ON t.id=pending.run_id
    WHERE p.id IN (SELECT part_id FROM enrichment.runs WHERE batch_id=$1 AND block='specifications')
  )
  SELECT r.result->'attributes' attrs FROM enrichment.runs r
    JOIN members m ON m.id=r.part_id JOIN members me ON me.id=$2
    JOIN catalog.parts p ON p.id=m.id JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    WHERE r.batch_id=$1 AND r.block='specifications' AND r.status='completed'
      AND r.id=(SELECT id FROM enrichment.runs WHERE part_id=m.id AND block='specifications'
        ORDER BY started_at DESC,id DESC LIMIT 1)
      AND r.part_id<>$2 AND r.dismissed_at IS NULL AND r.seen_at IS NULL
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
      AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name)
      AND catalog.strict_key(r.number)=n.strict_key
      AND (m.type_id=me.type_id OR (m.type_id IS NULL AND me.type_id IS NULL
        AND (m.suggested=me.suggested AND me.suggested<>'' OR
          m.suggested IS NULL AND me.suggested IS NULL AND m.category_id=me.category_id)))
    ORDER BY r.finished_at DESC,r.id LIMIT 100`,[run.batch_id,run.part_id]);
  const fields=new Map<string,Field>();
  const deleted=await deletedParameterNamesForPart(db,run.part_id);
  const {ignored}=await proposalRulesForPart(db,run.part_id);
  for(const {attrs} of rows) if(Array.isArray(attrs)) for(const a of attrs) {
    if(typeof a?.parameter!=='string'||typeof a.unit!=='string') continue;
    const name=a.parameter.trim().replace(/\s+/g,' ');
    if(!label.test(name)||!unit.test(a.unit)||matchParameter(parameters,name)) continue;
    const key=termKey(name);
    if(deleted.has(key) || ignoredClaim(ignored,{parameter:name,unit:a.unit,value:a.value??''},
      {parameter:name,unit:a.unit,value:a.value??''})) continue;
    if(parameters.some(p=>p.aliases?.some(s=>termKey(s)===key))) continue;
    const k=JSON.stringify([key,a.unit]);
    if(!fields.has(k)) fields.set(k,{name,unit:a.unit});
    if(fields.size>=20) return [...fields.values()];
  }
  return [...fields.values()];
}
