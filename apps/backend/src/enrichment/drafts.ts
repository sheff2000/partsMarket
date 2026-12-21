import { createHash } from 'node:crypto';
import type { Copy } from './search.js';
import { pathResolver } from '../taxonomy/review.js';
import type pg from 'pg';

type Node = { id:string; revision:string; names:string[] };
type Type = { id:string; name:string; revision:string; paths:string[][] };
export type Dictionary = { nodes:Node[]; types:Type[] };
const norm=(s:string)=>s.trim().replace(/\s+/g,' ').toLowerCase();
const pathKey=(path:string[])=>JSON.stringify(path.map(norm));

// Resolve matches against the complete catalog locally. Only send names, never IDs or private notes.
export async function dictionary(db:pg.Pool|pg.PoolClient):Promise<Dictionary> {
  const result=await db.query(`WITH RECURSIVE tree AS (
    SELECT id,revision,ARRAY[name] AS names FROM taxonomy.categories WHERE parent_id IS NULL
    UNION ALL SELECT c.id,c.revision,t.names||c.name FROM tree t JOIN taxonomy.categories c ON c.parent_id=t.id
  ) SELECT coalesce((SELECT json_agg(json_build_object('id',id,'revision',revision::text,'names',names)
      ORDER BY cardinality(names),names) FROM tree),'[]') AS nodes,
    coalesce((SELECT json_agg(json_build_object('id',t.id,'name',t.name,'revision',t.revision::text,
      'paths',coalesce((SELECT json_agg(c.names) FROM taxonomy.type_categories l JOIN tree c ON c.id=l.category_id
        WHERE l.type_id=t.id),'[]')) ORDER BY t.name) FROM taxonomy.part_types t),'[]') AS types`);
  return result.rows[0];
}

// Unreviewed paths guide spelling during a batch, never act as catalog entries.
export async function recentPaths(db: pg.Pool, partId: string, dict: Dictionary) {
  const result = await db.query(`WITH recent AS (
    SELECT id,part_id,started_at,result->'category_paths' AS category_paths,result->'anchors' AS anchors
    FROM enrichment.runs WHERE block='classification' AND status='completed'
      AND dismissed_at IS NULL AND part_id<>$1
    ORDER BY started_at DESC,id DESC LIMIT 60
  ) SELECT r.category_paths,r.anchors FROM recent r JOIN taxonomy.pending p ON p.part_id=r.part_id AND p.run_id=r.id
    ORDER BY r.started_at DESC,r.id DESC`, [partId]);
  if (!result.rowCount) return [];
  const resolve = await pathResolver(db,dict.nodes);
  return result.rows.flatMap(row => resolve(row).map(path => path.names));
}

export function contextFor(dict:Dictionary,hint:string, recent:string[][]=[]) {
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
  const types=take(dict.types.map(t=>({name:t.name,paths:t.paths})));
  budget+=11000;
  const category_paths=take(dict.nodes.map(n=>n.names));
  const seen = new Set(dict.nodes.map(n=>pathKey(n.names)));
  budget = 1800;
  const draft_paths = take(recent.filter(path=>{
    const key=pathKey(path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
  return {types,category_paths,draft_paths,partial:types.length<dict.types.length || category_paths.length<dict.nodes.length};
}

export function matchDraft(dict:Dictionary,result:{part_type:string;category_paths:string[][];
    changes?:{path:string[];name:string;parent:string[];reason:string}[]}) {
  const nodes=new Map(dict.nodes.map(n=>[pathKey(n.names),n]));
  const type=dict.types.find(t=>norm(t.name)===norm(result.part_type));
  if (type) result.part_type=type.name;
  const anchors=result.category_paths.map(path=>{
    for(let i=path.length;i>0;i--){
      const node=nodes.get(pathKey(path.slice(0,i)));
      if (node) {path.splice(0,i,...node.names);return node;}
    }
    return null;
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
  return {...result,changes,anchors,type_anchor:type ? {id:type.id,name:type.name} : null};
}

// Only complete, still-current paths may guide a search before classification is saved.
// A match to a parent (e.g. "Кузов") is insufficient for a new suggested subcategory.
export async function classificationHints(db:pg.Pool,partId:string) {
  const draft=(await db.query(`SELECT r.result FROM taxonomy.pending p
    JOIN enrichment.runs r ON r.id=p.run_id WHERE p.part_id=$1`,[partId])).rows[0]?.result;
  if(!draft?.anchors) return;
  const dict=await dictionary(db);
  const type=dict.types.find(t=>t.id===draft.type_anchor?.id && t.name===draft.part_type);
  const categories=dict.nodes.filter(n=>draft.anchors.some((a:Node|null,i:number)=>
    a?.id===n.id && a.revision===n.revision && pathKey(n.names)===pathKey(draft.category_paths[i]))).map(n=>n.id);
  return {type:type?.id,categories};
}

type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
type Attribute={parameter:string;value:string;unit:string;source_urls:string[]};
export async function draftValues(db:pg.PoolClient,run:Run,attributes:Attribute[]) {
  const defs=(await db.query('SELECT id,name,unit,kind,options FROM specs.parameters')).rows;
  const saved:string[]=[];
  for(const p of defs) {
    const rows=attributes.filter(a=>norm(a.parameter)===norm(p.name));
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
