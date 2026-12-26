import type pg from 'pg';
import { z } from 'zod';
import { classificationNotes, legacyTitleSupports, requiresEngineEvidence } from './evidence.js';
import { categoryTree, fingerprint } from './tree.js';

export const classificationRule = 'classification-v2';
const name = z.string().trim().min(1).max(200).refine(value => !value.includes('\0'));
const path = z.array(name).min(1).max(12);
const draftSchema = z.object({
  part_type: name,
  category_paths: z.array(path).min(1).max(8),
  basis: z.string().trim().max(600).optional(),
  source_url: z.string().max(2048).optional(),
  certainty: z.enum(['confirmed', 'uncertain']).optional(),
  uncertainty: z.string().optional(),
  unknown: z.array(z.string()).optional(),
  type_anchor: z.object({id:z.uuid(),name:z.string(),revision:z.string().optional()}).nullable().optional(),
  anchors: z.array(z.object({id:z.uuid(),names:path,revision:z.string()}).nullable()).optional(),
  changes: z.array(z.unknown()).optional(),
  sources: z.array(z.object({
    url:z.string(),brand:z.string().optional(),number:z.string().optional(),
    origin:z.string().optional(),findings:z.string().optional(),original_name:z.string().optional(),source_name:z.string().optional(),
  })).optional(),
  source_revisions:z.array(z.object({id:z.uuid(),revision:z.string(),url:z.string()})).optional(),
});

export type Assessment = {
  part_id:string;
  brand:string;number:string;
  run_id:string|null;
  actor_id:string|null;
  token:string;
  outcome:'ready'|'review'|'none';
  reasons:string[];
  proposed_type:string;
  proposed_paths:string[][];
  type_id:string|null;
  type_name:string|null;
  category_ids:string[];
  category_paths:string[][];
  primary_id:string|null;
  evidence?:{id:string;revision:string;url:string};
  type_revision?:string;
  resolution?:'exact'|'type_rule';
  review_context?:{certainty?:'confirmed'|'uncertain';basis?:string;notes?:string;source_url?:string;
    sources:{url:string;name:string;original_name:string;findings:string}[]};
};

const suspicious = /(?:не (?:подтверж|установ|ясно|совпада)|нет подтверж|неизвест|предполож|возможн[оа]|противореч|расхожд|неоднознач|приблизительн|uncertain|unconfirmed|possibly|not confirmed|conflict)/iu;
const conflictingPurpose=/(?:два|две|разные|различные|несколько)\s+(?:назначени\p{L}*|вариант\p{L}*\s+назначени\p{L}*)/iu;

export async function assessClassification(c:pg.PoolClient, partId:string):Promise<Assessment> {
  const part=(await c.query(`SELECT p.id,p.revision,b.id AS brand_id,b.name AS brand,b.revision AS brand_revision,
      n.number,a.revision AS assignment_revision,a.type_id,
      ARRAY(SELECT category_id FROM taxonomy.part_categories WHERE part_id=p.id ORDER BY category_id) AS assigned_categories
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id
    LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id WHERE p.id=$1`,[partId])).rows[0];
  const run=part && (await c.query(`SELECT id,started_by,origin,prompt_version,status,brand_id,brand,number,
      started_at,finished_at,seen_at,dismissed_at,result,
      EXISTS (SELECT FROM taxonomy.pending WHERE part_id=$1 AND run_id=r.id) AS pending,
      (brand_id=$2 AND catalog.strict_key(brand)=catalog.strict_key($3)
       AND catalog.strict_key(number)=catalog.strict_key($4)) AS identity
    FROM enrichment.runs r WHERE part_id=$1 AND block='classification'
    ORDER BY started_at DESC,id DESC LIMIT 1`,[partId,part.brand_id,part.brand,part.number])).rows[0];
  const parsed=draftSchema.safeParse(run?.result);
  const draft=parsed.success?parsed.data:null;
  const result:Assessment={
    part_id:partId,brand:part?.brand??'',number:part?.number??'',run_id:run?.id??null,actor_id:run?.started_by??null,token:'',
    outcome:'none',reasons:[],proposed_type:draft?.part_type??'',proposed_paths:draft?.category_paths??[],
    type_id:null,type_name:null,category_ids:[],category_paths:[],primary_id:null,
  };
  const finish=(...snapshot:unknown[])=>{
    if(draft&&result.outcome==='review') result.review_context={
      certainty:draft.certainty,basis:draft.basis,notes:draft.uncertainty?.slice(0,2000),source_url:draft.source_url,
      sources:(draft.sources??[]).slice(0,8).map(source=>({url:source.url,name:source.source_name??'',
        original_name:source.original_name?.slice(0,250)??'',findings:source.findings?.slice(0,350)??''})),
    };
    result.token=fingerprint([classificationRule,part,run,result,...snapshot]);
    return result;
  };
  if(!part || !run) {result.reasons.push('no_research');return finish();}
  result.outcome='review';
  const reasons=result.reasons;
  if(part.assignment_revision!==null || part.assigned_categories.length) reasons.push('protected');
  if(run.status==='running') reasons.push('pending_research');
  else if(run.status!=='completed') reasons.push('no_research');
  if(!run.identity) reasons.push('stale');
  if(run.dismissed_at) reasons.push('dismissed');
  if(run.seen_at) reasons.push('seen');
  if(!run.pending && !reasons.length) reasons.push('protected');
  if(run.dismissed_at || run.seen_at || (run.status==='completed' && run.identity && !run.pending)) {
    result.outcome='none';
    return finish();
  }
  if(!draft) {reasons.push('invalid');return finish();}
  if(draft.changes?.length) reasons.push('tree_change');
  const notes=classificationNotes(draft.uncertainty??'',draft.unknown??[]);
  if(draft.certainty==='uncertain' || suspicious.test(draft.basis??'') ||
    conflictingPurpose.test(notes) || (draft.certainty && suspicious.test(notes)))
    reasons.push('conflicting');
  const matching=(await c.query(`SELECT t.id,t.name,t.revision,
      ARRAY(SELECT category_id FROM taxonomy.type_categories WHERE type_id=t.id ORDER BY category_id) AS categories,
      EXISTS(SELECT FROM taxonomy.type_category_rules WHERE type_id=t.id) AS joint,
      EXISTS(SELECT FROM taxonomy.type_aliases WHERE type_id=t.id AND alias_key=catalog.strict_key($1)) AS via_alias
    FROM taxonomy.part_types t WHERE catalog.strict_key(name)=catalog.strict_key($1)
      OR EXISTS(SELECT FROM taxonomy.type_aliases WHERE type_id=t.id AND alias_key=catalog.strict_key($1))
    ORDER BY t.id`,[draft.part_type])).rows;
  const current=matching.length===1?matching[0]:null;
  if(!current) reasons.push(matching.length?'conflicting':'missing_type');
  else {
    result.type_id=current.id;
    result.type_name=current.name;
    result.type_revision=current.revision;
    const anchor=draft.type_anchor;
    if(anchor && (anchor.id!==current.id || anchor.name!==current.name ||
      (!current.categories.length && anchor.revision && anchor.revision!==current.revision))) reasons.push('changed_type');
  }
  const tree=await categoryTree(c);
  const keys=(await c.query<{keys:string[][]}>(`SELECT coalesce(jsonb_agg(keys ORDER BY n),'[]') AS keys
    FROM (SELECT p.n, ARRAY(SELECT catalog.strict_key(value) FROM jsonb_array_elements_text(p.path)) AS keys
      FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY p(path,n)) q`,[JSON.stringify(draft.category_paths)])).rows[0]!.keys;
  const snapshots=[];
  if(current && (current.categories.length===1 || current.joint && current.categories.length>0)) {
    // A manager has chosen one category or a joint set for this type. The
    // source must still confirm the type of this particular article.
    for(const id of current.categories) {
      const category=tree.find(node=>node.id===id);
      if(!category) reasons.push('missing_path');
      else {
        result.resolution='type_rule';
        result.category_ids.push(category.id);
        result.category_paths.push(category.names);
        snapshots.push(category);
      }
    }
  } else for(let index=0;index<keys.length;index++){
    let parent:string|null=null;
    let found;
    const lineage=[];
    for(const key of keys[index]!) {
      found=tree.find(node=>node.parent_id===parent && node.name_key===key);
      if(!found) break;
      lineage.push(found);
      parent=found.id;
    }
    if(!found) {reasons.push('missing_path');continue;}
    const anchor=draft.anchors?.[index];
    if(anchor) {
      const ancestor=lineage.find(node=>node.id===anchor.id);
      if(!ancestor || ancestor.classification_revision!==anchor.revision || fingerprint(ancestor.names)!==fingerprint(anchor.names))
        reasons.push('changed_path');
    }
    snapshots.push(lineage);
    if(!result.category_ids.includes(found.id)){
      result.category_ids.push(found.id);
      result.category_paths.push(found.names);
    }
  }
  result.resolution??='exact';
  if(result.category_ids.length===1) result.primary_id=result.category_ids[0]!;
  const sources=draft.sources??[];
  const observations=(await c.query<{
    id:string;revision:string;url:string;decision:string;current:boolean;exact:boolean;
  }>(`SELECT s.id,s.revision,s.url,s.decision,
      (s.brand_id=$2 AND catalog.strict_key(s.brand_name)=catalog.strict_key($3) AND catalog.strict_key(s.number)=catalog.strict_key($4)) AS current,
      (catalog.strict_key(obs.brand)=catalog.strict_key($3) AND EXISTS(
        SELECT FROM catalog.part_numbers WHERE part_id=$1 AND strict_key=catalog.strict_key(obs.number))) AS exact
    FROM evidence.part_sources s JOIN jsonb_to_recordset($5::jsonb) obs(url text,brand text,number text)
      ON obs.url=s.url WHERE s.part_id=$1 ORDER BY s.id`,[partId,part.brand_id,part.brand,part.number,JSON.stringify(sources)])).rows;
  const quality=(source:typeof sources[number]) =>
    ['manufacturer','catalog','dealer'].includes(source.origin??'') && !!source.findings?.trim();
  const matches=(url:string)=>observations.find(item=>item.url===url && item.current && item.exact && item.decision!=='rejected');
  let evidence;
  if(draft.certainty==='confirmed' && draft.source_url && draft.basis) {
    const source=sources.find(item=>item.url===draft.source_url);
    const pins=draft.source_revisions?.filter(item=>item.url===source?.url)??[];
    evidence=source && matches(source.url);
    if(!source || !quality(source) || !evidence || pins.length!==1 ||
      pins[0]!.id!==evidence.id || pins[0]!.revision!==evidence.revision) reasons.push('evidence');
    else if(current && requiresEngineEvidence(draft.part_type,current.name) &&
      !legacyTitleSupports(current.name,source.original_name??'')) reasons.push('evidence');
  } else if(!draft.certainty && run.origin==='codex_mcp' && current) {
    // Old runs lack a pinned basis, so use only an unchanged exact page
    // with an explicit title of the part and its canonical function.
    evidence=sources.map(source=>({source,row:matches(source.url)})).find(({source,row})=>
      row?.revision==='1' && quality(source) && legacyTitleSupports(current.name,source.original_name??''))?.row;
    if(!evidence) reasons.push('legacy_evidence');
  } else if(draft.certainty!=='uncertain') reasons.push(draft.certainty?'evidence':'legacy_evidence');
  if(evidence) result.evidence={id:evidence.id,revision:evidence.revision,url:evidence.url};
  // An old note about VIN or dimensions does not decide classification.
  // A note explicitly disputing the kind of part still does.
  if(!draft.certainty && /(?:тип(?: детали)?|назначение)\s+(?:не подтверж|не установ|неясн|под вопросом)|(?:не подтверждено|не установлено)\s+(?:назначение|тип детали)/iu.test(draft.uncertainty??''))
    reasons.push('conflicting');
  result.reasons=[...new Set(reasons)];
  if(!result.reasons.length && result.type_id && result.category_ids.length) result.outcome='ready';
  return finish(current,snapshots,evidence,observations);
}
