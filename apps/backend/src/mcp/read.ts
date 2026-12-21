import { createHash } from 'node:crypto';
import type pg from 'pg';
import { lockEvidence, readSources } from '../content/routes.js';
import { vocabulary } from '../specifications/vocabulary.js';
import { Refusal, type Input } from './contract.js';

export const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function fail():never { throw new Refusal('Карточка изменилась или недоступна. Повторите get_part.'); }

function page(rows:pg.QueryResultRow[], limit=10) {
  const items=rows.slice(0,limit);
  return {items, next:rows.length>limit ? items.at(-1)!.id : null};
}

export async function list(db:pg.PoolClient, query:Input<'search_parts'> & Input<'get_pending_parts'>, pending:boolean) {
  const {brand,number,name,type_id,after,limit=10,state}=query;
  if (!pending && !brand && !number && !name && !type_id) throw new Refusal('Укажите фильтр поиска.');
  const rows=await db.query(`SELECT p.id,b.name AS brand,n.number,p.name,t.name AS part_type,
    g.spec_count,g.spec_review,g.spec_draft,g.spec_stale
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
    JOIN enrichment.progress g ON g.part_id=p.id
    WHERE ($1::uuid IS NULL OR p.id>$1) AND ($2::text IS NULL OR catalog.strict_key(b.name)=catalog.strict_key($2))
      AND ($3::text IS NULL OR EXISTS(SELECT FROM catalog.part_numbers x WHERE x.part_id=p.id AND x.strict_key=catalog.strict_key($3)))
      AND ($4::text IS NULL OR strpos(lower(p.name),lower($4))>0)
      AND ($5::uuid IS NULL OR t.id=$5)
      AND (NOT $6 OR CASE $7::text WHEN 'empty' THEN g.spec_count=0 AND NOT g.spec_review
        WHEN 'review' THEN g.spec_review OR g.spec_draft WHEN 'stale' THEN g.spec_stale
        ELSE g.spec_count=0 OR g.spec_review OR g.spec_draft OR g.spec_stale END)
    ORDER BY p.id LIMIT $8`,[after,brand,number,name,type_id,pending,state,limit+1]);
  return page(rows.rows,limit);
}

export async function dictionaries(db:pg.PoolClient, q:Input<'get_catalog_dictionaries'>) {
  const {kind,part_id,after,limit=10}=q;
  if(kind==='parameters' && part_id) {
    await lockEvidence(fail,db,part_id);
    const rows=await vocabulary(db,part_id);
    const start=after ? rows.findIndex(p=>p.id===after)+1 : 0;
    if(after && !start) fail();
    return page(rows.slice(start),limit);
  }
  const selection={
    types:'id,name FROM taxonomy.part_types',
    categories:'id,name,parent_id FROM taxonomy.categories',
    parameters:'id,name,kind,unit,options,common,identification FROM specs.parameters',
  }[kind];
  return page((await db.query(`SELECT ${selection} WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2`,
    [after,limit+1])).rows,limit);
}

export async function context(db:pg.PoolClient, part_id:string, identity:Awaited<ReturnType<typeof lockEvidence>>) {
  const sources=await readSources(db,part_id,identity);
  const values=(await db.query(`SELECT v.parameter_id,p.name,p.unit,v.state,v.value,v.revision,
    v.stale,v.reviewed_at IS NOT NULL AS reviewed,
    ARRAY(SELECT source_id FROM specs.value_sources WHERE part_id=$1 AND parameter_id=v.parameter_id ORDER BY source_id) AS source_ids
    FROM specs.checked_values v JOIN specs.parameters p ON p.id=v.parameter_id
    WHERE v.part_id=$1 ORDER BY v.parameter_id`,[part_id])).rows;
  const run=(await db.query(`SELECT id,origin,model,status,seen_at,started_at,result->'attributes' AS attributes
    FROM enrichment.runs WHERE block='specifications' AND part_id=$1 AND brand_id=$2
      AND catalog.strict_key(brand)=catalog.strict_key($3) AND catalog.strict_key(number)=catalog.strict_key($4)
    ORDER BY started_at DESC,id DESC LIMIT 1`,[part_id,identity.brand_id,identity.brand_name,identity.number])).rows[0];
  const taxonomy=(await db.query(`SELECT t.id AS type_id,t.name AS part_type,
    ARRAY(SELECT category_id FROM taxonomy.part_categories WHERE part_id=$1 ORDER BY category_id) AS categories
    FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id WHERE p.id=$1`,[part_id])).rows[0];
  const snapshot=digest([part_id,identity,taxonomy,values,sources.map(s=>[s.id,s.revision]),run?.id,run?.status,run?.seen_at]);
  return {sources,values,run,taxonomy,snapshot};
}

export async function card(db:pg.PoolClient, part_id:string, writable:boolean) {
  const identity=await lockEvidence(fail,db,part_id);
  const {sources,values,run,taxonomy,snapshot}=await context(db,part_id,identity);
  const detail=(await db.query(`SELECT p.name,
    ARRAY(SELECT number FROM catalog.part_numbers WHERE part_id=p.id AND id<>p.primary_number_id ORDER BY number) AS variants,
    g.state,g.text_states,g.tax_review,g.spec_count,g.spec_review,g.spec_draft,g.spec_stale,
    g.media_count,g.media_review,g.media_stale,g.fitment_count,g.fitment_review,g.fitment_stale,
    g.relation_count,g.relation_review,g.relation_stale
    FROM catalog.parts p JOIN enrichment.progress g ON g.part_id=p.id WHERE p.id=$1`,[part_id])).rows[0];
  const current=sources.filter(s=>!s.stale && s.decision!=='rejected')
    .sort((a,b)=>Number(b.decision==='accepted')-Number(a.decision==='accepted'));
  return {part_id,brand:identity.brand_name,number:identity.number,part_revision:identity.part_revision,
    brand_revision:identity.brand_revision,snapshot,writable,...detail,...taxonomy,
    values:values.slice(0,100), latest:run ?? null,
    sources:current.slice(0,30).map(({id,url,source_name,decision,revision,findings})=>
      ({id,url,source_name,decision,revision,findings:findings.slice(0,500)})),
    partial:current.length>30 || values.length>100};
}
