import { createHash } from 'node:crypto';
import type { Copy } from './search.js';
import { canonicalAttributes,deletedParameterNamesForPart,matchParameter,withoutDeletedAttributes,type Parameter } from '../specifications/vocabulary.js';
import { proposalRulesForPart, applyProposalRules } from '../specifications/proposal-rules.js';
import { pathResolver } from '../taxonomy/review.js';
import type pg from 'pg';

type Node = { id:string; revision:string; names:string[] };
type Type = { id:string; name:string; revision:string; paths:string[][]; aliases?:string[]; joint?:boolean };
export type Dictionary = { nodes:Node[]; types:Type[] };
const norm=(s:string)=>s.trim().replace(/\s+/g,' ').toLowerCase();
// Use the same outer whitespace rule as catalog.strict_key. In particular,
// different internal spaces can belong to different directory entries.
const strictName=(s:string)=>s.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g,'').toLowerCase();
const pathKey=(path:string[])=>JSON.stringify(path.map(strictName));

// Resolve matches against the complete catalog locally. Only send names, never IDs or private notes.
export async function dictionary(db:pg.Pool|pg.PoolClient):Promise<Dictionary> {
  const result=await db.query(`WITH RECURSIVE tree AS (
    SELECT id,classification_revision AS revision,ARRAY[name] AS names FROM taxonomy.categories WHERE parent_id IS NULL
    UNION ALL SELECT c.id,c.classification_revision,t.names||c.name FROM tree t JOIN taxonomy.categories c ON c.parent_id=t.id
  ) SELECT coalesce((SELECT json_agg(json_build_object('id',id,'revision',revision::text,'names',names)
      ORDER BY cardinality(names),names) FROM tree),'[]') AS nodes,
    coalesce((SELECT json_agg(json_build_object('id',t.id,'name',t.name,'revision',t.revision::text,
      'aliases',coalesce((SELECT json_agg(name ORDER BY name) FROM taxonomy.type_aliases WHERE type_id=t.id),'[]'),
      'joint',EXISTS(SELECT FROM taxonomy.type_category_rules WHERE type_id=t.id),
      'paths',coalesce((SELECT json_agg(c.names ORDER BY c.names,c.id) FROM taxonomy.type_categories l JOIN tree c ON c.id=l.category_id
        WHERE l.type_id=t.id),'[]')) ORDER BY t.name) FROM taxonomy.part_types t),'[]') AS types`);
  return result.rows[0];
}

type RecentVocabulary={types:string[];paths:string[][]};
const safeLabel=(s:unknown):s is string=>typeof s==='string' && s.trim().length>0 && s.length<=200 && !/[\u0000-\u001f<>]|https?:\/\//i.test(s);

// Prioritize the latest pending members of this batch, then other pending
// proposals. Only the terminology can reach the next research request.
export async function recentVocabulary(db:pg.Pool|pg.PoolClient,partId:string,dict:Dictionary,batchId:string|null=null):Promise<RecentVocabulary> {
  const result=await db.query(`SELECT r.result->>'part_type' AS part_type,
      r.result->'category_paths' AS category_paths,r.result->'anchors' AS anchors
    FROM taxonomy.pending p JOIN enrichment.runs r ON r.id=p.run_id
    WHERE p.part_id<>$1
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY (r.batch_id=$2::uuid) DESC NULLS LAST,r.started_at DESC,r.id DESC LIMIT 60`,[partId,batchId]);
  if(!result.rowCount) return {types:[],paths:[]};
  const resolve = await pathResolver(db,dict.nodes);
  const types=result.rows.map(r=>r.part_type).filter(safeLabel);
  const paths=result.rows.flatMap(row=>{
    if(!Array.isArray(row.category_paths) || row.category_paths.length>8 ||
      row.category_paths.some((path:unknown)=>!Array.isArray(path)||!path.length||path.length>12||!path.every(safeLabel))) return [];
    const anchors=Array.isArray(row.anchors)?row.anchors.map((anchor:Record<string,unknown>|null)=>
      anchor && typeof anchor.id==='string' && Array.isArray(anchor.names) && anchor.names.length>0 &&
      anchor.names.every(safeLabel)?anchor:null):undefined;
    return resolve({...row,anchors})
      .map(path=>path.names).filter(names=>names.every(safeLabel));
  });
  return {types,paths};
}

export async function recentPaths(db:pg.Pool,partId:string,dict:Dictionary) {
  return (await recentVocabulary(db,partId,dict)).paths;
}

export function contextFor(dict:Dictionary,hint:string,recent:RecentVocabulary|string[][]=[]) {
  const vocabulary=Array.isArray(recent)?{types:[],paths:recent}:recent;
  const words=norm(hint).split(/[^\p{L}\p{N}]+/u).filter(w=>w.length>=3);
  const score=(s:string)=>words.filter(w=>norm(s).includes(w)).length;
  let budget=7000;
  function take<T>(rows:T[]) {
    const selected:T[]=[];
    const ranked=rows.map(row=>({row,text:JSON.stringify(row)})).map(r=>({...r,score:score(r.text)}));
    for (const r of ranked.sort((a,b)=>b.score-a.score)) {
      if (r.text.length+1>budget) continue;
      selected.push(r.row);budget-=r.text.length+1;
    }
    return selected;
  }
  const types=take(dict.types.map(t=>({name:t.name,paths:t.paths,...(t.aliases?.length&&{aliases:t.aliases}),
    ...(t.joint&&{joint:true})})));
  budget+=11000;
  const category_paths=take(dict.nodes.map(n=>n.names));
  const seen = new Set(dict.nodes.map(n=>pathKey(n.names)));
  budget = 1800;
  const draft_paths = take(vocabulary.paths.filter(path=>{
    const key=pathKey(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
  const seenTypes=new Set(dict.types.flatMap(t=>[t.name,...(t.aliases??[])].map(strictName)));
  budget=800;
  const draft_types=take(vocabulary.types.filter(name=>{
    const key=strictName(name);
    if(seenTypes.has(key)) return false;
    seenTypes.add(key);
    return true;
  }));
  return {types,category_paths,draft_paths,draft_types,partial:types.length<dict.types.length || category_paths.length<dict.nodes.length};
}

// An existing path is sufficient for the rubric step, even when the type
// still needs manager approval. A matching parent alone is not a full path.
// A single or explicitly joint type recommendation is also sufficient.
export function hasCurrentClassificationPath(dict:Dictionary,proposal:{part_type:string;category_paths:string[][]}) {
  const name=strictName(proposal.part_type);
  const types=dict.types.filter(type=>[type.name,...(type.aliases??[])].some(value=>strictName(value)===name));
  const type=types.length===1?types[0]:undefined;
  if(type&&(type.paths.length===1||type.joint&&type.paths.length)) return true;
  const paths=new Set(dict.nodes.map(node=>pathKey(node.names)));
  return proposal.category_paths.some(path=>paths.has(pathKey(path)));
}

export function matchDraft<T extends {part_type:string;category_paths:string[][];
    changes?:{path:string[];name:string;parent:string[];reason:string}[]}>(dict:Dictionary,result:T) {
  const nodes=new Map(dict.nodes.map(n=>[pathKey(n.names),n]));
  const type=dict.types.find(t=>strictName(t.name)===strictName(result.part_type));
  if (type) result.part_type=type.name;
  const matchedAnchors=result.category_paths.map(path=>{
    for(let i=path.length;i>0;i--){
      const node=nodes.get(pathKey(path.slice(0,i)));
      if (node) {path.splice(0,i,...node.names);return node;}
    }
    return null;
  });
  const seenPaths=new Set<string>();
  const anchors:(Node|null)[]=[];
  result.category_paths=result.category_paths.filter((path,i)=>{
    const key=pathKey(path);
    if(seenPaths.has(key)) return false;
    seenPaths.add(key);
    anchors.push(matchedAnchors[i]??null);
    return true;
  });
  const changes=(result.changes??[]).flatMap(change=>{
    const node=nodes.get(pathKey(change.path)), parent=nodes.get(pathKey(change.parent));
    const name=change.name.trim(),reason=change.reason.trim();
    if(!node || (change.parent.length && !parent) || !name || name.length>200 || !reason || reason.length>500 ||
      pathKey(change.parent.slice(0,node.names.length))===pathKey(node.names)) return [];
    const next=[...(parent?.names??[]),name];
    const duplicate=nodes.get(pathKey(next));
    if((duplicate && duplicate.id!==node.id) || JSON.stringify(next)===JSON.stringify(node.names)) return [];
    return [{node,parent:parent??null,name,reason}];
  }).slice(0,3);
  return {...result,changes,anchors,type_anchor:type ? {id:type.id,name:type.name,revision:type.revision} : null};
}

// Only complete, still-current paths may guide a search before classification is saved.
// A match to a parent (e.g. "Кузов") is insufficient for a new suggested subcategory.
export async function classificationHints(db:pg.Pool|pg.PoolClient,partId:string) {
  const draft=(await db.query(`SELECT r.result FROM taxonomy.pending p
    JOIN enrichment.runs r ON r.id=p.run_id WHERE p.part_id=$1`,[partId])).rows[0]?.result;
  if(!draft?.anchors || draft.certainty==='uncertain') return;
  const dict=await dictionary(db);
  const type=dict.types.find(t=>t.id===draft.type_anchor?.id && t.name===draft.part_type &&
    (draft.type_anchor.revision===undefined || draft.type_anchor.revision===t.revision));
  const categories=dict.nodes.filter(n=>draft.anchors.some((a:Node|null,i:number)=>
    a?.id===n.id && a.revision===n.revision && pathKey(n.names)===pathKey(draft.category_paths[i]))).map(n=>n.id);
  return {type:type?.id,categories};
}

type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
type Attribute={parameter:string;value:string;unit:string;source_urls:string[]};
export async function draftValues(db:pg.PoolClient,run:Run,attributes:Attribute[]) {
  const deleted=await deletedParameterNamesForPart(db,run.part_id);
  const select=`SELECT id,name,unit,kind,options,global_aliases,common,identification,
    false AS recommended,false AS related,ARRAY[]::text[] AS examples FROM specs.active_parameters`;
  const initial=(await db.query<Parameter>(select)).rows;
  const visible=applyProposalRules(withoutDeletedAttributes(attributes,deleted),await proposalRulesForPart(db,run.part_id),initial);
  const candidates=[...new Set(visible.flatMap(a=>{
    const match=matchParameter(initial,a.parameter);
    return match?[match.id]:[];
  }))];
  // Refresh definitions after locks: a cached AI result may outlive a rename,
  // format change or merge. A retired parameter must never receive a new draft.
  const locked=(await db.query<{id:string}>(`SELECT id FROM specs.parameters
    WHERE id=ANY($1::uuid[]) AND merged_into IS NULL AND deleted_at IS NULL ORDER BY id FOR SHARE`,[candidates])).rows.map(row=>row.id);
  const defs=(await db.query<Parameter>(select+' WHERE id=ANY($1::uuid[])',[locked])).rows;
  const fresh=canonicalAttributes(defs,visible,deleted);
  const saved:string[]=[];
  for(const p of defs) {
    const rows=fresh.filter(a=>matchParameter(defs,a.parameter)?.id===p.id);
    if (!rows.length || rows.some(a=>a.unit!==p.unit) || new Set(rows.map(a=>a.value)).size!==1) continue;
    let value=rows[0]!.value;
    if(p.kind==='number') {
      value=value.replace(',','.');
      if(!/^-?[0-9]{1,15}([.][0-9]{1,8})?$/.test(value)) continue;
    }
    if(p.kind==='boolean' && !['Да','Нет'].includes(value)) continue;
    if(p.kind==='choice' && !p.options.includes(value)) continue;
    const sources=(await db.query(`SELECT id,revision FROM evidence.part_sources WHERE part_id=$1 AND url=ANY($2::text[])
      AND decision<>'rejected' AND brand_id=$3 AND catalog.strict_key(number)=catalog.strict_key($4)
      AND catalog.strict_key(brand_name)=catalog.strict_key($5)`,[run.part_id,rows.flatMap(a=>a.source_urls),run.brand_id,run.number,run.brand])).rows;
    if(!sources.length) continue;
    const inserted=await db.query(`INSERT INTO specs.part_values(part_id,parameter_id,kind,state,value,brand_id,brand_name,number,updated_by,run_id)
      VALUES($1,$2,$3,'known',$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [run.part_id,p.id,p.kind,value,run.brand_id,run.brand,run.number,run.started_by,run.id]);
    if (!inserted.rowCount) continue;
    await db.query(`INSERT INTO specs.value_sources SELECT $1,$2,* FROM unnest($3::uuid[],$4::bigint[])`,
      [run.part_id,p.id,sources.map(s=>s.id),sources.map(s=>s.revision)]);
    saved.push(p.name);
  }
  return saved;
}

type Observation = {url:string; source_name:string; original_name:string; findings:string};
export async function recordSources(db:pg.PoolClient, run:Run, sources:Observation[]) {
  for (const source of sources) {
    await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,original_name,findings,recorded_by,run_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(part_id,url) DO NOTHING`,
      [run.part_id,run.brand_id,run.brand,run.number,source.url,source.source_name,source.original_name,source.findings,run.started_by,run.id]);
  }
  return sources.map(s=>s.url);
}

// Pin the source revisions in this classification result. Later source edits or
// rejection must trigger a new assessment, even when the URL stays the same.
export async function classificationSourceRevisions(db:pg.PoolClient,partId:string,urls:string[]) {
  return (await db.query<{id:string;revision:string;url:string}>(`SELECT id,revision::text,url FROM evidence.part_sources
    WHERE part_id=$1 AND url=ANY($2::text[]) ORDER BY url FOR SHARE`,[partId,urls])).rows;
}

type Material = {kind:string; source_url:string; caption:string; view:string; group_name:string;
  title:string; code:string; configuration:string; callout:string; note:string};
export async function draftMedia(db:pg.PoolClient,run:Run,items:Material[]) {
  let count=0;
  for (const item of items) {
    // A second search must not reset decisions, including a rejection. Retain competing callouts.
    const key=createHash('sha256').update(JSON.stringify([item.kind,item.view,item.title,item.code,item.configuration,item.callout])).digest('hex');
    const inserted=await db.query(`INSERT INTO media.items(part_id,source_id,source_revision,run_id,proposal_key,kind,caption,
      view,group_name,title,code,configuration,callout,note,updated_by)
      SELECT part_id,id,revision,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 FROM evidence.part_sources
      WHERE part_id=$1 AND url=$2 AND decision<>'rejected' AND brand_id=$15
        AND NOT EXISTS(SELECT FROM media.source_visibility v WHERE v.source_id=part_sources.id AND v.part_id=$1 AND v.hidden)
        AND catalog.strict_key(number)=catalog.strict_key($16) AND catalog.strict_key(brand_name)=catalog.strict_key($17)
      ON CONFLICT DO NOTHING`,[run.part_id,item.source_url,run.id,key,item.kind,item.caption,item.view,item.group_name,
      item.title,item.code,item.configuration,item.callout,item.note,run.started_by,run.brand_id,run.number,run.brand]);
    count+=inserted.rowCount??0;
  }
  return count;
}

// Only the API translation job may replace a target, after validating both revisions.
export async function draftText(db:pg.PoolClient,run:Run,result:Copy,urls:string[],language:'ru'|'uk',
    translatedFrom:string|null,translating=false) {
  const saved = await db.query(`INSERT INTO content.part_texts AS t(part_id,language,name,aliases,short_description,description,updated_by,translated_from)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (part_id,language) ${translating
    ? 'DO UPDATE SET name=$3,aliases=$4,short_description=$5,description=$6,updated_by=$7,translated_from=$8,updated_at=clock_timestamp(),revision=t.revision+1,reviewed_by=NULL,reviewed_at=NULL'
    : 'DO NOTHING'}`, [run.part_id,language,result.name,result.aliases,result.short_description,result.description,run.started_by,translatedFrom]);
  if (saved.rowCount && translating) {
    await db.query("DELETE FROM content.text_sources WHERE part_id=$1 AND language='uk'",[run.part_id]);
    await db.query(`INSERT INTO content.text_sources SELECT part_id,'uk',source_id,source_revision FROM content.text_sources
      WHERE part_id=$1 AND language='ru'`,[run.part_id]);
  } else if (saved.rowCount) {
    await db.query(`INSERT INTO content.text_sources SELECT part_id,$6,id,revision FROM evidence.part_sources
      WHERE part_id=$1 AND url=ANY($2::text[]) AND decision<>'rejected' AND brand_id=$3
      AND catalog.strict_key(number)=catalog.strict_key($4) AND catalog.strict_key(brand_name)=catalog.strict_key($5)`,
      [run.part_id,urls,run.brand_id,run.number,run.brand,language]);
  }
  return saved.rowCount??0;
}
