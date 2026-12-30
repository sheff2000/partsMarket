import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { isDeferred } from '../catalog/store.js';
import type { Fail } from '../catalog/routes.js';
import { fingerprint } from '../taxonomy/tree.js';
import { researchCopies, type SourceRef, type FitmentRef, type SpecificationRef, type ResearchPair } from './research-copy.js';
import { renderTypeTemplate, type GeneratedCopy, type TemplatePayload } from './template-copy.js';
export type { LocalizedCopy, GeneratedCopy } from './template-copy.js';

export const generatedCopyRule='generated-copy-v3';
type Client=pg.PoolClient;
type Outcome='ready'|'review'|'none';
type Row={
  part_id:string;part_revision:string;brand_id:string;brand:string;brand_revision:string;number:string;
  type_id:string|null;type_name:string|null;type_revision:string|null;assignment_revision:string|null;
  classification_run_id:string|null;classification_actor_id:string|null;source_id:string|null;source_revision:string|null;
  evidence_current:boolean;classification_conflict:boolean;running_text:boolean;dismissed_text:boolean;
  manual_ru_revision:string|null;manual_uk_revision:string|null;
  manual_ru_safe:boolean;manual_uk_safe:boolean;
  template_revision:string|null;template_actor_id:string|null;template_payload:TemplatePayload|null;
  generated_revision:string|null;generated_active:boolean|null;generated_visible:boolean;
  generated_template_revision:string|null;generated_pins_current:boolean;generated_base_current:boolean;
  generated_mode:'research'|'template'|null;generated_source_refs:SourceRef[]|null;generated_fitment_refs:FitmentRef[]|null;generated_specification_refs:SpecificationRef[]|null;
  generated_ru_run:string|null;generated_uk_run:string|null;generated_ru:GeneratedCopy['ru']|null;generated_uk:GeneratedCopy['uk']|null;
  generated_manual_ru_revision:string|null;generated_manual_uk_revision:string|null;

};
export type GeneratedAssessment=Omit<Row,'manual_ru_safe'|'manual_uk_safe'|'evidence_current'|'classification_conflict'|'running_text'|'dismissed_text'|'generated_pins_current'|'template_payload'> & {
  token:string;outcome:Outcome;reasons:string[];copy:GeneratedCopy|null;refresh:boolean;
  mode:'research'|'template';source_refs:SourceRef[];fitment_refs:FitmentRef[];specification_refs:SpecificationRef[];
  research_ru_run_id:string|null;research_uk_run_id:string|null;research_actor_id:string|null;
};

// An editorial row remains an automatic draft only when it can still be tied
// to precisely one run which wrote all four fields. Timing covers both API
// runs (finish follows draft insertion) and MCP imports (finish precedes it
// within the same transaction). The source links and original values are
// also checked. A human-authored or cleared row always blocks derived copy.
const observations=`WITH selected AS (
  SELECT p.id AS part_id,p.revision AS part_revision,b.id AS brand_id,b.name AS brand,b.revision AS brand_revision,n.number,n.strict_key
  FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
  JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE p.id=ANY($1::uuid[])
), drafts AS (
  SELECT t.part_id,t.language,t.revision,t.translated_from,
    (t.revision=1 AND t.reviewed_by IS NULL AND t.reviewed_at IS NULL
      AND length(btrim(t.name))>0 AND length(btrim(t.short_description))>0
      AND (t.language<>'uk' OR (SELECT revision FROM content.part_texts u
        WHERE u.part_id=t.part_id AND u.language='ru')=t.translated_from)
      AND EXISTS (SELECT FROM content.text_sources l WHERE l.part_id=t.part_id AND l.language=t.language)
      AND (SELECT count(*) FROM enrichment.runs r
        WHERE r.part_id=t.part_id AND r.language=t.language AND r.block IN ('text','translation')
          AND r.status='completed' AND r.dismissed_at IS NULL AND r.origin IN ('api','codex_mcp')
          AND r.started_by=t.updated_by AND r.brand_id=p.brand_id
          AND catalog.strict_key(r.brand)=catalog.strict_key(p.brand) AND catalog.strict_key(r.number)=p.strict_key
          AND t.updated_at>=r.started_at AND t.updated_at<=r.finished_at+
            CASE WHEN r.origin='codex_mcp' THEN interval '5 seconds' ELSE interval '0 seconds' END
          AND r.result->>'name'=t.name AND r.result->'aliases'=to_jsonb(t.aliases)
          AND r.result->>'short_description'=t.short_description AND r.result->>'description'=t.description
          AND ((r.block='translation' AND r.input_revision=t.translated_from AND r.target_revision=0
              AND NOT EXISTS (SELECT FROM content.text_sources l WHERE l.part_id=t.part_id AND l.language='uk'
                AND NOT EXISTS (SELECT FROM content.text_sources q WHERE q.part_id=t.part_id AND q.language='ru'
                  AND q.source_id=l.source_id AND q.source_revision=l.source_revision))
              AND NOT EXISTS (SELECT FROM content.text_sources l WHERE l.part_id=t.part_id AND l.language='ru'
                AND NOT EXISTS (SELECT FROM content.text_sources q WHERE q.part_id=t.part_id AND q.language='uk'
                  AND q.source_id=l.source_id AND q.source_revision=l.source_revision)))
            OR (r.block='text' AND jsonb_typeof(r.result->'sources')='array'
              AND NOT EXISTS (SELECT FROM content.text_sources l JOIN evidence.part_sources s ON s.id=l.source_id
                LEFT JOIN evidence.source_versions sv ON sv.part_id=l.part_id AND sv.source_id=l.source_id AND sv.revision=l.source_revision
                WHERE l.part_id=t.part_id AND l.language=t.language AND NOT EXISTS (
                  SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'sources')='array'
                    THEN r.result->'sources' ELSE '[]'::jsonb END) page
                  WHERE page->>'url'=coalesce(sv.snapshot->>'url',s.url)))))
        )=1) AS safe
  FROM content.part_texts t JOIN selected p ON p.part_id=t.part_id WHERE t.language IN ('ru','uk')
)
SELECT p.part_id,p.part_revision,p.brand_id,p.brand,p.brand_revision,p.number,
  a.type_id,t.name AS type_name,t.revision AS type_revision,a.revision AS assignment_revision,
  tc.run_id AS classification_run_id,ca.actor_id AS classification_actor_id,s.id AS source_id,s.revision AS source_revision,
  coalesce(tc.assessment->>'outcome'='ready' AND tc.assessment->>'type_id'=a.type_id::text
    AND tc.assessment->>'type_name'=t.name AND tc.after_state->'assignment'->>'type_id'=a.type_id::text
    AND ca.method<>'rollback' AND r.status='completed' AND r.block='classification' AND r.origin IN ('api','codex_mcp')
    AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(p.brand) AND catalog.strict_key(r.number)=p.strict_key
    AND r.dismissed_at IS NULL AND s.id IS NOT NULL AND s.revision::text=tc.assessment->'evidence'->>'revision'
    AND s.decision<>'rejected' AND s.brand_id=p.brand_id AND catalog.strict_key(s.brand_name)=catalog.strict_key(p.brand)
    AND catalog.strict_key(s.number)=p.strict_key,false) AS evidence_current,
  EXISTS(SELECT FROM taxonomy.pending pending JOIN enrichment.runs later ON later.id=pending.run_id
    WHERE pending.part_id=p.part_id AND t.id IS NOT NULL AND pending.run_id IS DISTINCT FROM r.id AND
      NOT (
        catalog.strict_key(coalesce(later.result->>'part_type',''))=catalog.strict_key(t.name)
        OR EXISTS(SELECT FROM taxonomy.type_aliases alias WHERE alias.type_id=t.id
          AND alias.alias_key=catalog.strict_key(coalesce(later.result->>'part_type',''))))) AS classification_conflict,
  EXISTS(SELECT FROM enrichment.runs live WHERE live.part_id=p.part_id AND live.block IN ('text','translation')
    AND live.status='running') AS running_text,
  EXISTS(SELECT FROM enrichment.runs past WHERE past.part_id=p.part_id AND past.block IN ('text','translation')
    AND past.status='completed' AND past.dismissed_at IS NOT NULL
    AND past.brand_id=p.brand_id AND catalog.strict_key(past.brand)=catalog.strict_key(p.brand) AND catalog.strict_key(past.number)=p.strict_key
    AND NOT EXISTS (SELECT FROM enrichment.runs newer WHERE newer.part_id=p.part_id AND newer.language=past.language
      AND newer.block IN ('text','translation') AND newer.status='completed' AND newer.dismissed_at IS NULL
      AND newer.brand_id=p.brand_id AND catalog.strict_key(newer.brand)=catalog.strict_key(p.brand)
      AND catalog.strict_key(newer.number)=p.strict_key AND newer.started_at>past.started_at)) AS dismissed_text,
  ru.revision AS manual_ru_revision,uk.revision AS manual_uk_revision,
  coalesce(ru.safe,ru.part_id IS NULL) AS manual_ru_safe,coalesce(uk.safe,uk.part_id IS NULL) AS manual_uk_safe,
  CASE WHEN tpl.approved_type_name=t.name THEN tpl.approved_revision END AS template_revision,
  CASE WHEN tpl.approved_type_name=t.name THEN tpl.approved_by END AS template_actor_id,
  CASE WHEN tpl.approved_type_name=t.name THEN tpl.approved END AS template_payload,
  gc.revision AS generated_revision,gc.active AS generated_active,gc.template_revision AS generated_template_revision,
  active.part_id IS NOT NULL AS generated_visible,gc.mode AS generated_mode,gc.source_refs AS generated_source_refs,
  gc.fitment_refs AS generated_fitment_refs,gc.specification_refs AS generated_specification_refs,gc.research_ru_run_id AS generated_ru_run,gc.research_uk_run_id AS generated_uk_run,
  gc.ru AS generated_ru,gc.uk AS generated_uk,gc.manual_ru_revision AS generated_manual_ru_revision,
  gc.manual_uk_revision AS generated_manual_uk_revision,
  coalesce(gc.type_id=a.type_id AND gc.type_name=t.name AND gc.type_revision=t.revision
    AND gc.assignment_revision=a.revision AND gc.classification_run_id=r.id
    AND gc.part_revision=p.part_revision AND gc.brand_id=p.brand_id AND gc.brand_revision=p.brand_revision
    AND gc.brand=p.brand AND gc.number=p.number AND gc.source_id=s.id AND gc.source_revision=s.revision,false) AS generated_base_current,
  coalesce(gc.type_id=a.type_id AND gc.type_name=t.name AND gc.type_revision=t.revision
    AND gc.assignment_revision=a.revision AND gc.classification_run_id=r.id
    AND gc.part_revision=p.part_revision AND gc.brand_id=p.brand_id AND gc.brand_revision=p.brand_revision
    AND gc.brand=p.brand AND gc.number=p.number AND gc.source_id=s.id AND gc.source_revision=s.revision
    AND gc.manual_ru_revision IS NOT DISTINCT FROM ru.revision
    AND gc.manual_uk_revision IS NOT DISTINCT FROM uk.revision,false) AS generated_pins_current
FROM selected p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.part_id
LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
LEFT JOIN content.type_templates tpl ON tpl.type_id=t.id
LEFT JOIN taxonomy.changes tc ON tc.part_id=p.part_id AND tc.revision_after=a.revision
LEFT JOIN taxonomy.actions ca ON ca.id=tc.action_id
LEFT JOIN enrichment.runs r ON r.id=tc.run_id AND r.part_id=p.part_id
LEFT JOIN evidence.part_sources s ON s.part_id=p.part_id AND s.id::text=tc.assessment->'evidence'->>'id'
LEFT JOIN drafts ru ON ru.part_id=p.part_id AND ru.language='ru'
LEFT JOIN drafts uk ON uk.part_id=p.part_id AND uk.language='uk'
LEFT JOIN content.generated_copies gc ON gc.part_id=p.part_id
LEFT JOIN content.active_generated_copies active ON active.part_id=p.part_id ORDER BY p.part_id`;

// A refresh is a new journalled generation using already checked identity,
// classification and source pins. A manual edit or explicit cancellation can
// never be reversed by approving new wording for a type.
function assess(row:Row,research?:{pair:ResearchPair|null;reasons:string[]}):GeneratedAssessment {
  const {manual_ru_safe,manual_uk_safe,evidence_current,classification_conflict,running_text,dismissed_text,
    generated_pins_current,template_payload,...facts}=row;
  const item:GeneratedAssessment={...facts,token:'',outcome:'review',reasons:[],copy:null,refresh:false,
    mode:'template',source_refs:[],fitment_refs:[],specification_refs:[],research_ru_run_id:null,research_uk_run_id:null,research_actor_id:null};
  const generated=row.generated_revision!==null;
  const hasNewTemplate=row.template_revision!==null &&
    (row.generated_template_revision===null || BigInt(row.template_revision)>BigInt(row.generated_template_revision));
  if(generated && !row.generated_active) {
    item.outcome='none';
    item.reasons.push('rolled_back');
  } else if(research?.pair) {
    const pair=research.pair;
    item.mode='research';
    item.copy=pair.copy;
    item.source_refs=pair.sourceRefs;
    item.fitment_refs=pair.fitmentRefs;
    item.specification_refs=pair.specificationRefs;
    item.source_id=pair.sourceRefs[0]!.id;
    item.source_revision=pair.sourceRefs[0]!.revision;
    item.research_ru_run_id=pair.ruRun;
    item.research_uk_run_id=pair.ukRun;
    item.research_actor_id=pair.actor;
    if(classification_conflict) item.reasons.push('classification_conflict');
    if(!manual_ru_safe||!manual_uk_safe||dismissed_text)item.reasons.push('protected');
    if(running_text)item.reasons.push('running');
    if(generated&&row.generated_mode==='research') {
      if(!row.generated_visible||pair.ruRun!==row.generated_ru_run||pair.ukRun!==row.generated_uk_run)
        item.reasons.push('generated_stale');
      else if(isDeepStrictEqual([row.generated_ru,row.generated_uk,row.generated_source_refs,row.generated_fitment_refs,row.generated_specification_refs],
        [pair.copy.ru,pair.copy.uk,pair.sourceRefs,pair.fitmentRefs,pair.specificationRefs])&&!item.reasons.length) {
        item.outcome='none';
        item.reasons.push('generated');
      }
    }
    if(generated&&row.generated_mode==='template'&&(!row.generated_base_current||!row.template_revision||!evidence_current||
      (row.generated_manual_ru_revision!==null&&row.generated_manual_ru_revision!==row.manual_ru_revision)||
      (row.generated_manual_uk_revision!==null&&row.generated_manual_uk_revision!==row.manual_uk_revision)))
      item.reasons.push('generated_stale');
    if(!item.reasons.length) {item.outcome='ready';item.refresh=generated;}
  } else if(generated && row.generated_mode==='research') {
    item.mode='research';
    item.outcome=row.generated_visible?'none':'review';
    item.reasons.push(row.generated_visible?'generated':'generated_stale');
  } else if(generated && !hasNewTemplate) {
    item.outcome=row.generated_visible?'none':'review';
    item.reasons.push(row.generated_visible?'generated':row.template_revision===null?'template':'generated_stale');
  } else {
    if(!row.type_id) item.reasons.push('type');
    if(!evidence_current) item.reasons.push('evidence');
    if(classification_conflict) item.reasons.push('classification_conflict');
    if(!manual_ru_safe || !manual_uk_safe || dismissed_text) item.reasons.push('protected');
    if(running_text) item.reasons.push('running');
    if(generated && !generated_pins_current) item.reasons.push('generated_stale');
    item.copy=row.template_revision && template_payload?renderTypeTemplate(template_payload):null;
    if(row.type_id && !item.copy) item.reasons.push('template');
    if(research?.reasons.some(r=>['facts_conflict','text_uncertain','text_translation'].includes(r)))
      item.reasons.push(...research.reasons.filter(r=>!item.reasons.includes(r)));
    if(!item.copy&&research?.reasons)item.reasons.push(...research.reasons.filter(reason=>!item.reasons.includes(reason)));
    if(item.source_id&&item.source_revision)item.source_refs=[{id:item.source_id,revision:item.source_revision}];
    if(!item.reasons.length) {
      item.outcome='ready';
      item.refresh=generated;
    }
  }
  item.token=fingerprint([generatedCopyRule,row,item]);
  return item;
}

export type TemplateOverride={type_id:string;revision:string;payload:TemplatePayload;actor_id:string};

export async function planGeneratedCopies(c:Client,parts:string[],override?:TemplateOverride) {
  await c.query('SET LOCAL jit=off');
  const selection=[...new Set(parts)].sort();
  const rows=(await c.query<Row>(observations,[selection])).rows;
  const research=await researchCopies(c,selection);
  const items=rows.map(row=>assess(override && row.type_id===override.type_id?{
    ...row,template_revision:override.revision,template_payload:override.payload,template_actor_id:override.actor_id,
  }:row,research.get(row.part_id)));
  const summary={parts:selection.length,ready:0,review:0,none:selection.length-items.length,refresh:0};
  for(const item of items) {
    summary[item.outcome]++;
    if(item.refresh) summary.refresh++;
  }
  return {rule:generatedCopyRule,token:fingerprint([generatedCopyRule,selection,items]),summary,items};
}

type Apply={command_id:string;parts:string[];token:string;reason:string};
type Rollback={command_id:string;action_id:string;reason:string};
type Applied={action_id:string;applied:number;skipped:number};
type Restored={action_id:string;restored:number;skipped:number};

// Type editors take the taxonomy lock before part locks. Source/text/research
// writers coordinate on the brand and part, then the evidence and run rows.
// The queue is acquired after these locks, since enqueue runs inside those writers.
async function lock(c:Client,parts:string[],fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
  await c.query('SELECT pg_advisory_xact_lock(742001,48)');
  const brands=await c.query<{id:string}>(`SELECT id FROM catalog.brands WHERE id IN
    (SELECT brand_id FROM catalog.parts WHERE id=ANY($1::uuid[])) ORDER BY id FOR SHARE`,[parts]);
  const selected=await c.query<{id:string;brand_id:string}>(`SELECT id,brand_id FROM catalog.parts WHERE id=ANY($1::uuid[])
    ORDER BY id FOR UPDATE`,[parts]);
  const brandIds=new Set(brands.rows.map(row=>row.id));
  if(selected.rowCount!==parts.length || selected.rows.some(row=>!brandIds.has(row.brand_id))) fail(409,'Детали изменились. Повторите расчёт.');
  await c.query(`SELECT id FROM taxonomy.part_types WHERE id IN (SELECT type_id FROM taxonomy.part_type_assignments
    WHERE part_id=ANY($1::uuid[])) ORDER BY id FOR SHARE`,[parts]);
  await c.query(`SELECT id FROM enrichment.runs WHERE part_id=ANY($1::uuid[]) AND block IN ('classification','text','translation','fitment')
    ORDER BY id FOR SHARE`,[parts]);
  await c.query(`SELECT id FROM evidence.part_sources WHERE part_id=ANY($1::uuid[]) ORDER BY id FOR SHARE`,[parts]);
}

async function priorResult<T extends Applied|Restored>(c:Client,input:Apply|Rollback,actor:string,method:string,fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock(742048,hashtext($1))',[input.command_id]);
  const prior=(await c.query<{result:T;same:boolean}>(`SELECT result,actor_id=$2 AND method=$3 AND request=$4::jsonb AS same
    FROM content.copy_actions WHERE id=$1`,[input.command_id,actor,method,input])).rows[0];
  if(prior && !prior.same) fail(409,'Номер операции уже занят.');
  return prior?.result;
}

async function record(c:Client,id:string,actor:string,method:string,request:object,result:Applied|Restored,previous?:string) {
  await c.query(`INSERT INTO content.copy_actions(id,actor_id,method,rule,request,result,rollback_of)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,actor,method,generatedCopyRule,request,result,previous??null]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success','content.copy_actions',$3,$4)`,[actor,'content.copy.'+method,id,result]);
}

// Preserve textual bigint representation in the journal; rollback compares
// revisions and immutable baseline values without JS integer precision loss.
const snapshot=`to_jsonb(g)||jsonb_build_object('revision',g.revision::text,
  'part_revision',g.part_revision::text,'brand_revision',g.brand_revision::text,
  'type_revision',g.type_revision::text,'assignment_revision',g.assignment_revision::text,
  'source_revision',g.source_revision::text,'manual_ru_revision',g.manual_ru_revision::text,
  'template_revision',g.template_revision::text,
  'manual_uk_revision',g.manual_uk_revision::text)`;
async function commit(c:Client,id:string,actor:string,method:string,request:object,items:GeneratedAssessment[]) {
  const ready=items.filter(item=>item.outcome==='ready');
  const result={action_id:id,applied:ready.length,skipped:items.length-ready.length};
  await record(c,id,actor,method,request,result);
  for(const item of ready) {
    if(!item.source_id||!item.source_revision||!item.copy||
      (item.mode==='research'&&(!item.research_ru_run_id||!item.research_uk_run_id))||
      (item.mode==='template'&&(!item.type_id||!item.type_name||!item.type_revision||!item.assignment_revision||
        !item.classification_run_id||!item.template_revision))) throw new Error('Incomplete generated copy assessment');
    const params=[item.part_id,item.type_id,item.type_name,item.type_revision,item.assignment_revision,
      item.mode==='template'?item.classification_run_id:null,item.part_revision,item.brand_id,item.brand_revision,item.brand,item.number,
      item.source_id,item.source_revision,item.manual_ru_revision,item.manual_uk_revision,item.copy.ru,item.copy.uk,id,actor,
      item.mode==='template'?item.template_revision:null,item.mode,item.research_ru_run_id,item.research_uk_run_id,
      JSON.stringify(item.source_refs),JSON.stringify(item.fitment_refs),JSON.stringify(item.specification_refs)];
    if(item.refresh) {
      const updated=await c.query(`WITH before_row AS MATERIALIZED (
        SELECT * FROM content.generated_copies WHERE part_id=$1 AND active AND revision=$27 FOR UPDATE
      ), changed AS (
        UPDATE content.generated_copies g SET type_id=$2,type_name=$3,type_revision=$4,assignment_revision=$5,
          classification_run_id=$6,part_revision=$7,brand_id=$8,brand_revision=$9,brand=$10,number=$11,
          source_id=$12,source_revision=$13,manual_ru_revision=$14,manual_uk_revision=$15,ru=$16,uk=$17,
          action_id=$18,updated_by=$19,template_revision=$20,mode=$21,research_ru_run_id=$22,research_uk_run_id=$23,
          source_refs=$24,fitment_refs=$25,specification_refs=$26,revision=g.revision+1,updated_at=clock_timestamp() FROM before_row b
        WHERE g.part_id=b.part_id RETURNING g.*
      ) INSERT INTO content.copy_changes(action_id,part_id,revision_after,before_state,after_state)
        SELECT $18,g.part_id,g.revision,(SELECT ${snapshot} FROM before_row g),${snapshot} FROM changed g`,
      [...params,item.generated_revision]);
      if(updated.rowCount!==1) throw new Error('Generated copy refresh failed');
      continue;
    }
    const inserted=await c.query(`WITH saved AS (
      INSERT INTO content.generated_copies(part_id,revision,active,type_id,type_name,type_revision,assignment_revision,
        classification_run_id,part_revision,brand_id,brand_revision,brand,number,source_id,source_revision,
        manual_ru_revision,manual_uk_revision,ru,uk,action_id,updated_by,template_revision,mode,research_ru_run_id,research_uk_run_id,
        source_refs,fitment_refs,specification_refs)
      VALUES($1,1,true,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26) RETURNING *
    ) INSERT INTO content.copy_changes(action_id,part_id,revision_after,before_state,after_state)
      SELECT $18,part_id,revision,NULL,${snapshot} FROM saved g`,params);
    if(inserted.rowCount!==1) throw new Error('Generated copy insertion failed');
  }
  return result;
}

export async function applyGeneratedCopies(c:Client,input:Apply,actor:string,fail:Fail):Promise<Applied> {
  const parts=[...new Set(input.parts)].sort();
  input={...input,parts};
  const prior=await priorResult<Applied>(c,input,actor,'batch',fail);
  if(prior) return prior;
  await lock(c,parts,fail);
  const plan=await planGeneratedCopies(c,parts);
  if(plan.token!==input.token) fail(409,'Изменились сведения о деталях или тексты. Повторите расчёт.');
  if(!plan.summary.ready) fail(409,'Нет однозначных описаний для формирования.');
  return commit(c,input.command_id,actor,'batch',input,plan.items);
}

const abort:Fail=()=>{throw new Error('Generation scope changed');};
export async function applyGeneratedJob(c:Client,partId:string,generation:string,researchPending=false):Promise<number|null> {
  await lock(c,[partId],abort);
  if(await isDeferred(c,partId)) return null;
  const job=(await c.query<{generation:string}>(`SELECT generation FROM content.generation_jobs
    WHERE part_id=$1 AND (finished_at IS NULL OR ($2 AND research_pending)) FOR UPDATE`,[partId,researchPending])).rows[0];
  if(!job || job.generation!==generation) return null;
  if(researchPending)await c.query('UPDATE content.generation_jobs SET attempts=0,finished_at=NULL WHERE part_id=$1 AND research_pending',[partId]);
  const plan=await planGeneratedCopies(c,[partId]);
  const item=plan.items[0];
  if(!item || item.outcome!=='ready') return 0;
  const actor=item.research_actor_id??item.template_actor_id??item.classification_actor_id;
  if(!actor) return 0;
  return (await commit(c,randomUUID(),actor,'auto',{part_id:partId,generation,token:plan.token},[item])).applied;
}

export async function undoGeneratedCopies(c:Client,input:Rollback,actor:string,fail:Fail):Promise<Restored> {
  const prior=await priorResult<Restored>(c,input,actor,'rollback',fail);
  if(prior) return prior;
  const changes=(await c.query<{part_id:string;revision_after:string}>(`SELECT x.part_id,x.revision_after
    FROM content.copy_changes x JOIN content.copy_actions a ON a.id=x.action_id
    WHERE x.action_id=$1 AND a.method<>'rollback' ORDER BY x.part_id`,[input.action_id])).rows;
  if(!changes.length) fail(404,'Операция формирования текстов не найдена.');
  await lock(c,changes.map(row=>row.part_id),fail);
  // Do not touch the manual rows, even if they have superseded the generated
  // text. Additionally skip a generation if the editor has changed either
  // baseline manual revision since the original batch.
  const eligible=(await c.query<{part_id:string;revision:string}>(`SELECT g.part_id,g.revision
    FROM content.generated_copies g JOIN content.copy_changes x ON x.part_id=g.part_id AND x.revision_after=g.revision
    WHERE x.action_id=$1 AND g.active AND g.action_id=$1 AND
      g.manual_ru_revision IS NOT DISTINCT FROM (SELECT revision FROM content.part_texts t WHERE t.part_id=g.part_id AND t.language='ru') AND
      g.manual_uk_revision IS NOT DISTINCT FROM (SELECT revision FROM content.part_texts t WHERE t.part_id=g.part_id AND t.language='uk')
    ORDER BY g.part_id`,[input.action_id])).rows;
  const result={action_id:input.command_id,restored:eligible.length,skipped:changes.length-eligible.length};
  await record(c,input.command_id,actor,'rollback',input,result,input.action_id);
  for(const item of eligible) {
    const changed=await c.query(`WITH before_row AS MATERIALIZED (
      SELECT * FROM content.generated_copies WHERE part_id=$1 AND revision=$2 FOR UPDATE
    ), changed AS (
      UPDATE content.generated_copies g SET active=false,revision=g.revision+1,action_id=$3,
        updated_by=$4,updated_at=clock_timestamp() FROM before_row b WHERE g.part_id=b.part_id RETURNING g.*
    ) INSERT INTO content.copy_changes(action_id,part_id,revision_after,before_state,after_state)
      SELECT $3,g.part_id,g.revision,(SELECT ${snapshot} FROM before_row g),${snapshot} FROM changed g`,
    [item.part_id,item.revision,input.command_id,actor]);
    if(changed.rowCount!==1) throw new Error('Generated copy changed');
  }
  return result;
}

export async function generatedHistory(c:Client,partId:string) {
  return {items:(await c.query(`SELECT a.id,a.method,a.created_at,a.rollback_of,a.rule,a.result,
    (SELECT count(*)::int FROM content.copy_changes x WHERE x.action_id=a.id) AS parts
    FROM content.copy_actions a WHERE EXISTS(SELECT FROM content.copy_changes x
      WHERE x.part_id=$1 AND (x.action_id=a.id OR x.action_id=a.rollback_of)) ORDER BY a.created_at DESC,a.id LIMIT 100`,[partId])).rows};
}
