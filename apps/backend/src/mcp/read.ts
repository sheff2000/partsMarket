import { termsForParts } from '../specifications/terms.js';
import { fitmentPage } from '../fitment/report.js';
import { classifyNote, fitmentRule, noteKey } from '../fitment/assessment.js';
import { assessPart } from '../specifications/report.js';
import { inspectRework } from '../specifications/rework.js';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { lockEvidence, readGeneratedCopy, readSources } from '../content/routes.js';
import { deletedParameterNamesForPart, vocabulary, withoutDeletedAttributes } from '../specifications/vocabulary.js';
import { proposalRulesForPart, applyProposalRules } from '../specifications/proposal-rules.js';
import { dictionary,contextFor,recentVocabulary } from '../enrichment/drafts.js';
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
  const [empty,review,stale]={
    specifications:['g.spec_count=0 AND NOT g.spec_review','g.spec_review OR g.spec_draft','g.spec_stale'],
    text:["NOT (g.text_states ? 'ru' AND g.text_states ? 'uk')",
      "g.text_states->>'ru'='draft' OR g.text_states->>'uk'='draft'",
      "g.text_states->>'ru'='stale' OR g.text_states->>'uk'='stale'"],
    classification:['(t.id IS NULL OR NOT EXISTS(SELECT FROM taxonomy.part_categories WHERE part_id=p.id)) AND NOT g.tax_review',
      'g.tax_review','false'],
    media:['g.media_count=0','g.media_review','g.media_stale'],
    fitment:['g.fitment_count=0','g.fitment_review','g.fitment_stale'],
    relations:['g.relation_count=0','g.relation_review','g.relation_stale'],
  }[query.block??'specifications'];
  const rows=await db.query(`SELECT p.id,b.name AS brand,n.number,p.name,t.name AS part_type,
    d.deferred_at IS NOT NULL AS deferred,
    g.spec_count,g.spec_review,g.spec_draft,g.spec_stale,
    (${empty}) AS empty,coalesce((${review}),false) AS review,coalesce((${stale}),false) AS stale
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
    JOIN enrichment.progress g ON g.part_id=p.id
    LEFT JOIN catalog.part_deferrals d ON d.part_id=p.id
    WHERE ($1::uuid IS NULL OR p.id>$1) AND ($2::text IS NULL OR catalog.strict_key(b.name)=catalog.strict_key($2))
      AND ($3::text IS NULL OR EXISTS(SELECT FROM catalog.part_numbers x WHERE x.part_id=p.id AND x.strict_key=catalog.strict_key($3)))
      AND ($4::text IS NULL OR strpos(lower(p.name),lower($4))>0)
      AND ($5::uuid IS NULL OR t.id=$5)
      AND (NOT $6 OR d.deferred_at IS NULL)
      AND (NOT $6 OR CASE $7::text WHEN 'empty' THEN (${empty})
        WHEN 'review' THEN (${review}) WHEN 'stale' THEN (${stale})
        ELSE (${empty}) OR (${review}) OR (${stale}) END)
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
    vehicles:'id,make,model,model_year FROM vehicles.directory',
    types:'id,name FROM taxonomy.part_types',
    categories:'id,name,parent_id FROM taxonomy.categories',
    parameters:'id,name,kind,unit,options,common,identification,global_aliases FROM specs.active_parameters',
  }[kind];
  const result=page((await db.query(`SELECT ${selection} WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2`,
    [after,limit+1])).rows,limit);
  if(kind!=='types' && kind!=='categories') return result;
  const dict=await dictionary(db);
  let budget=11000;
  const items=result.items.map(row=>{
    if(kind==='categories') {
      const names=dict.nodes.find(n=>n.id===row.id)?.names;
      const size=names?JSON.stringify(names).length:0;
      if(!names || size>budget) return {...row,names_partial:true};
      budget-=size;
      return {...row,names};
    }
    const type=dict.types.find(t=>t.id===row.id);
    const paths=type?.paths??[];
    const selected=paths.slice(0,12).filter(path=>{
      const size=JSON.stringify(path).length;
      if(size>budget) return false;
      budget-=size;
      return true;
    });
    const aliases=type?.aliases??[];
    const chosenAliases=aliases.slice(0,12).filter(alias=>{
      if(alias.length>budget) return false;
      budget-=alias.length;
      return true;
    });
    return {...row,paths:selected,paths_partial:selected.length<paths.length,aliases:chosenAliases,
      ...(type?.joint&&{joint:true})};
  });
  let draft_vocabulary;
  if(part_id && !after) {
    await lockEvidence(fail,db,part_id);
    const hint=(await db.query('SELECT name FROM catalog.parts WHERE id=$1',[part_id])).rows[0].name;
    const context=contextFor(dict,hint,await recentVocabulary(db,part_id,dict));
    draft_vocabulary=kind==='types'?{types:context.draft_types}:{paths:context.draft_paths};
  }
  return {...result,items,...(draft_vocabulary&&{draft_vocabulary})};
}

export async function context(db:pg.PoolClient, part_id:string, identity:Awaited<ReturnType<typeof lockEvidence>>) {
  const sources=await readSources(db,part_id,identity);
  const values=(await db.query(`SELECT v.parameter_id,p.name,p.unit,v.state,v.value,v.revision,
    v.stale,v.reviewed_at IS NOT NULL AS reviewed,
    ARRAY(SELECT source_id FROM specs.value_sources WHERE part_id=$1 AND parameter_id=v.parameter_id ORDER BY source_id) AS source_ids
    FROM specs.checked_values v JOIN specs.active_parameters p ON p.id=v.parameter_id
    WHERE v.part_id=$1 ORDER BY v.parameter_id`,[part_id])).rows;
  const runs=(await db.query(`SELECT DISTINCT ON (block,language) block,language,id,origin,model,status,seen_at,
    dismissed_at,started_at,result->'attributes' AS attributes,result->'part_type' AS part_type,
    result->'category_paths' AS category_paths,
    CASE WHEN block='classification' THEN result->>'basis' END AS basis,
    CASE WHEN block='classification' THEN result->>'certainty' END AS certainty,
    CASE WHEN block='classification' THEN result->>'source_url' END AS source_url
    FROM enrichment.runs WHERE block IN ('text','classification','media','fitment','relations','specifications','translation')
      AND part_id=$1 AND brand_id=$2 AND catalog.strict_key(brand)=catalog.strict_key($3)
      AND catalog.strict_key(number)=catalog.strict_key($4)
    ORDER BY block,language,started_at DESC,id DESC`,[part_id,identity.brand_id,identity.brand_name,identity.number])).rows;
  const deleted=await deletedParameterNamesForPart(db,part_id);
  const rules=await proposalRulesForPart(db,part_id);
  const fields=rules.ignored.length || rules.mappings.length?await vocabulary(db,part_id):[];
  for(const run of runs) if(run.block==='specifications' && Array.isArray(run.attributes))
    run.attributes=applyProposalRules(withoutDeletedAttributes(run.attributes,deleted),rules,fields);
  const texts=(await db.query(`SELECT language,name,aliases,short_description,description,revision,translated_from,
    reviewed_at IS NOT NULL AS reviewed FROM content.part_texts WHERE part_id=$1 ORDER BY language`,[part_id])).rows;
  const generated=await readGeneratedCopy(db,part_id);
  const media=(await db.query(`SELECT id,source_id,revision,kind,caption,callout,decision,rights,stale
    FROM media.checked_items WHERE part_id=$1 ORDER BY id`,[part_id])).rows;
  const visibility=(await db.query('SELECT source_id,revision,hidden FROM media.source_visibility WHERE part_id=$1 ORDER BY source_id',[part_id])).rows;
  const fitment=(await db.query(`SELECT id,source_id,revision,make,model,model_year,details,verdict,note,decision,
    stale,conflict,reference_reason,
    (SELECT to_jsonb(original)->'guidance' FROM fitment.claims original WHERE original.id=f.id) AS guidance
    FROM fitment.review_claims f WHERE part_id=$1 ORDER BY id`,[part_id])).rows;
  const relations=(await db.query(`SELECT id,source_id,revision,kind,brand,number,name,conditions,quantity,
    decision,target_id,stale,
    (SELECT to_jsonb(original)->'guidance' FROM relations.claims original WHERE original.id=f.id) AS guidance
    FROM relations.checked_claims f WHERE part_id=$1 ORDER BY id`,[part_id])).rows;
  const taxonomy=(await db.query(`SELECT t.id AS type_id,t.name AS part_type,
    ARRAY(SELECT category_id FROM taxonomy.part_categories WHERE part_id=$1 ORDER BY is_primary DESC,category_id) AS categories
    FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id
    LEFT JOIN taxonomy.part_types t ON t.id=a.type_id WHERE p.id=$1`,[part_id])).rows[0];
  const snapshot=digest([part_id,identity,taxonomy,values,sources.map(s=>[s.id,s.revision]),
    runs,texts,media,visibility,fitment,relations,generated]);
  return {sources,values,runs,texts,media,visibility,fitment,relations,taxonomy,generated,snapshot};
}

export async function card(db:pg.PoolClient, part_id:string, writable:boolean) {
  const identity=await lockEvidence(fail,db,part_id);
  const {sources,values,runs,texts,media,visibility,fitment,relations,taxonomy,generated,snapshot}=await context(db,part_id,identity);
  const detail=(await db.query(`SELECT p.name,d.deferred_at,d.reason AS deferred_reason,
    ARRAY(SELECT number FROM catalog.part_numbers WHERE part_id=p.id AND id<>p.primary_number_id ORDER BY number) AS variants,
    g.state,g.text_states,g.tax_review,g.spec_count,g.spec_review,g.spec_draft,g.spec_stale,
    g.media_count,g.media_review,g.media_stale,g.fitment_count,g.fitment_review,g.fitment_stale,
    g.relation_count,g.relation_review,g.relation_stale
    FROM catalog.parts p JOIN enrichment.progress g ON g.part_id=p.id
    LEFT JOIN catalog.part_deferrals d ON d.part_id=p.id WHERE p.id=$1`,[part_id])).rows[0];
  const current=sources.filter(s=>!s.stale && s.decision!=='rejected')
    .sort((a,b)=>Number(b.decision==='accepted')-Number(a.decision==='accepted'));
  return {part_id,brand:identity.brand_name,number:identity.number,part_revision:identity.part_revision,
    brand_revision:identity.brand_revision,snapshot,writable,...detail,...taxonomy,
    values:values.slice(0,100), latest:runs.find(r=>r.block==='specifications') ?? null,
    runs,texts,generated,media:media.slice(0,50),fitment:fitment.slice(0,100),relations:relations.slice(0,50),
    hidden_media_sources:visibility.filter(v=>v.hidden).map(v=>v.source_id),
    sources:current.slice(0,30).map(({id,url,source_name,decision,revision,findings})=>
      ({id,url,source_name,decision,revision,findings:findings.slice(0,500)})),
    partial:current.length>30 || values.length>100 || media.length>50 || fitment.length>100 || relations.length>50};
}

// Do not send manager suggestions, source contents, values or decisions from
// the type to Codex. Each detail must still be verified separately via get_part.
export async function reworkList(db:pg.PoolClient,q:Input<'get_specification_rework'>) {
  const {type_id,parts,parameter_ids,after,limit=10}=q;
  const types=type_id?[type_id]:(await db.query(`SELECT DISTINCT type_id FROM taxonomy.part_type_assignments
    WHERE part_id=ANY($1) AND type_id IS NOT NULL ORDER BY type_id`,[parts])).rows.map(r=>r.type_id as string);
  const rows=[];
  for(const type of types) {
    const {result}=await inspectRework(db,{type_id:type,parts,parameter_ids,after,limit:20});
    const fields=new Map(result.fields.map(f=>[f.id,f]));
    for(const item of result.items) rows.push({...item,type_id:type,gaps:item.gaps.map(g=>{
      const {name,kind,unit}=fields.get(g.parameter_id)!;
      return {...g,name,kind,unit};
    })});
    if(type_id) return {items:rows.slice(0,limit),next:rows.length>limit?rows[limit-1]!.id:result.next};
  }
  return page(rows.sort((a,b)=>a.id<b.id?-1:1),limit);
}

// Groups and unmatched proposals have no stable ID. Bind the offset to
// the selected parts and the current report to avoid silently skipping rows.
function reportPage<T>(scope:unknown,items:T[],{limit=10,after}:{limit?:number;after?:string}) {
  const version=digest([scope,items]);
  const start=after?Number(after.split('.')[1]):0;
  if(after && (!after.startsWith(version+'.') || start>=items.length))
    throw new Refusal('Состав отчёта изменился. Начните с первой страницы.');
  return {items:items.slice(start,start+limit),next:start+limit<items.length?version+'.'+(start+limit):null};
}

export async function termGroups(db:pg.PoolClient,q:Input<'get_specification_terms'>) {
  const parts=q.parts.map(id=>id.toLowerCase()).sort();
  return reportPage(parts,await termsForParts(db,parts),q);
}

// Keep evidence scoped to its original observation. Never interpolate a year
// between two matching rows or fold a different engine into the same list.
export async function fitmentNotes(db:pg.PoolClient,q:Input<'get_fitment_notes'>) {
  const parts=q.parts.map(id=>id.toLowerCase()).sort();
  const {rows,groups}=await fitmentPage(db,parts);
  const annual=new Map(groups.map(g=>[JSON.stringify([g.part,g.make,g.model,g.year]),g]));
  type Row=typeof rows[number];
  type Case={make:string;model:string;details:Row['details'];verdict:Row['verdict'];
    outcome:string;reasons:string[];years:number[]};
  const notes=new Map<string,{first:Row;cases:Map<string,Case>}>();
  for(const row of rows) {
    if((!row.note.trim() && !Object.keys(row.guidance??{}).length) || row.decision!=='pending' || row.protected || !row.run_id ||
      row.reference_reason || row.model_year===null) continue;
    const g=annual.get(JSON.stringify([row.part_id,row.make_key,row.model_key,row.model_year]));
    if(!g) continue;
    const kind=classifyNote(row);
    if(q.unresolved_only && kind!=='unresolved' && !g.reasons.includes('findings')) continue;
    const key=noteKey(row);
    if(!notes.has(key)) notes.set(key,{first:row,cases:new Map()});
    const {cases}=notes.get(key)!;
    const item={make:row.display_make,model:row.display_model,details:row.details,verdict:row.verdict,
      guidance:row.guidance,note_kind:kind,outcome:g.outcome,reasons:g.reasons};
    const match=JSON.stringify(item);
    if(!cases.has(match)) cases.set(match,{...item,years:[]});
    cases.get(match)!.years.push(row.model_year);
  }
  const items=[];
  for(const {first:r,cases} of notes.values()) {
    const source={url:r.url,brand:r.page_brand,number:r.page_number,origin:r.origin,findings:r.findings,
      identity:r.page,stale:r.stale};
    const configurations=[...cases.values()];
    for(const item of configurations) item.years=[...new Set(item.years)].sort((a,b)=>a-b);
    for(let i=0;i<configurations.length;i+=8)
      items.push({part_id:r.part_id,note:r.note,source,configurations:configurations.slice(i,i+8)});
  }
  return {rule:fitmentRule,...reportPage(['fitment',fitmentRule,parts,!!q.unresolved_only],items,q)};
}

export async function assessment(db:pg.PoolClient,q:Input<'get_specification_assessment'>) {
  const data=await assessPart(db,q.part_id);
  if(!data) {
    if(q.after) throw new Refusal('Исследование недоступно. Начните с первой страницы.');
    return {part_id:q.part_id,status:'no_research',items:[],next:null};
  }
  const {part_id,type_id,status,rule,origin}=data;
  const rows=data.items.map(({parameter,parameter_id,outcome,reasons,claims,evidence,current})=>({
    parameter,parameter_id,outcome,reasons,claims,
    evidence:evidence.map(s=>s && ({url:s.url,identity:s.identity,decision:s.decision,
      stale:s.stale,revision:s.revision,original:s.original})),
    current:current && {state:current.state,reviewed:current.reviewed,revision:current.revision,stale:current.stale},
  }));
  return {part_id,type_id,status,rule,origin,...reportPage([part_id,type_id,rule,status,data.run_id],rows,q)};
}
