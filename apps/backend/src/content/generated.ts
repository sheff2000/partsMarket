import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Fail } from '../catalog/routes.js';
import { fingerprint } from '../taxonomy/tree.js';

export const generatedCopyRule='generated-copy-v1';
export type LocalizedCopy={name:string;short_description:string;description:string};
export type GeneratedCopy={ru:LocalizedCopy;uk:LocalizedCopy};
type TemplateWords=[name:string,summary:string,purpose:string,check:string,feature?:string];
type Template={ru:TemplateWords;uk:TemplateWords};

const templates:Record<string,Template>={
  'Радиатор охлаждения двигателя':{
    ru:['Радиатор охлаждения двигателя','Радиатор для контура охлаждения двигателя.','Отводит тепло из системы охлаждения двигателя.','Сверьте размеры, расположение патрубков и креплений.'],
    uk:['Радіатор охолодження двигуна','Радіатор для контуру охолодження двигуна.','Відводить тепло із системи охолодження двигуна.','Звірте розміри, розташування патрубків і кріплень.'],
  },
  'Радиатор охлаждения инвертора':{
    ru:['Радиатор охлаждения инвертора','Радиатор для контура охлаждения инвертора.','Отводит тепло из системы охлаждения инвертора.','Сверьте контур охлаждения, размеры, расположение патрубков и креплений.'],
    uk:['Радіатор охолодження інвертора','Радіатор для контуру охолодження інвертора.','Відводить тепло із системи охолодження інвертора.','Звірте контур охолодження, розміри, розташування патрубків і кріплень.'],
  },
  'Усилитель бампера переднего':{
    ru:['Усилитель переднего бампера','Элемент конструкции переднего бампера.','Предназначен для усиления конструкции переднего бампера.','Сверьте исполнение кузова и конструкцию креплений усилителя.'],
    uk:['Підсилювач переднього бампера','Елемент конструкції переднього бампера.','Призначений для підсилення конструкції переднього бампера.','Звірте виконання кузова та конструкцію кріплень підсилювача.'],
  },
  'Крыло переднее':{
    ru:['Переднее крыло','Передняя наружная панель кузова.','Формирует внешнюю поверхность кузова.','Сверьте сторону установки, исполнение кузова и расположение креплений.','Расположено возле передней колесной арки.'],
    uk:['Переднє крило','Передня зовнішня панель кузова.','Формує зовнішню поверхню кузова.','Звірте бік встановлення, виконання кузова та розташування кріплень.','Розташоване біля передньої колісної арки.'],
  },
  'Облицовка бампера':{
    ru:['Облицовка бампера','Наружная панель бампера.','Оформляет внешнюю поверхность бампера.','Сверьте место установки, исполнение бампера и расположение креплений.'],
    uk:['Облицювання бампера','Зовнішня панель бампера.','Оформлює зовнішню поверхню бампера.','Звірте місце встановлення, виконання бампера та розташування кріплень.'],
  },
  'Накладка переднего бампера':{
    ru:['Накладка переднего бампера','Элемент облицовки переднего бампера.','Устанавливается на переднем бампере как часть его наружного оформления.','Сверьте исполнение бампера, форму и расположение креплений.'],
    uk:['Накладка переднього бампера','Елемент облицювання переднього бампера.','Встановлюється на передньому бампері як частина його зовнішнього оформлення.','Звірте виконання бампера, форму та розташування кріплень.'],
  },
};

// All text is written by the application, exclusively from a recognized type.
// Individual specifications and applicability are shown by their own current
// public projections, so revoking them cannot leave a contradictory description.
export function copyForType(type:string):GeneratedCopy|null {
  if(!Object.hasOwn(templates,type)) return null;
  const item=templates[type]!;
  function localize(language:'ru'|'uk'):LocalizedCopy {
    const [name,summary,purpose,check,feature]=item[language];
    const heading=language==='ru'?'Назначение':'Призначення';
    const features=language==='ru'?'Особенности':'Особливості';
    const before=language==='ru'?'Перед заказом':'Перед замовленням';
    const vin=language==='ru'?'Сверьте полный артикул и применимость к вашему автомобилю по VIN.'
      :'Звірте повний артикул і застосовність до вашого автомобіля за VIN.';
    const sections=[heading+'\n'+purpose];
    if(feature) sections.push(features+'\n'+feature);
    sections.push(before+'\n'+check+' '+vin);
    return {name,short_description:summary,description:sections.join('\n\n')};
  }
  return {ru:localize('ru'),uk:localize('uk')};
}

type Client=pg.PoolClient;
type Outcome='ready'|'review'|'none';
type Row={
  part_id:string;part_revision:string;brand_id:string;brand:string;brand_revision:string;number:string;
  type_id:string|null;type_name:string|null;type_revision:string|null;assignment_revision:string|null;
  classification_run_id:string|null;classification_actor_id:string|null;source_id:string|null;source_revision:string|null;
  evidence_current:boolean;classification_conflict:boolean;running_text:boolean;dismissed_text:boolean;
  manual_ru_revision:string|null;manual_uk_revision:string|null;
  manual_ru_safe:boolean;manual_uk_safe:boolean;
  generated_revision:string|null;generated_active:boolean|null;generated_visible:boolean;
};
export type GeneratedAssessment=Omit<Row,'manual_ru_safe'|'manual_uk_safe'|'evidence_current'|'classification_conflict'|'running_text'|'dismissed_text'> & {
  token:string;outcome:Outcome;reasons:string[];copy:GeneratedCopy|null;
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
    WHERE pending.part_id=p.part_id AND pending.run_id<>r.id AND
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
  gc.revision AS generated_revision,gc.active AS generated_active,
  active.part_id IS NOT NULL AS generated_visible
FROM selected p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.part_id
LEFT JOIN taxonomy.part_types t ON t.id=a.type_id
LEFT JOIN taxonomy.changes tc ON tc.part_id=p.part_id AND tc.revision_after=a.revision
LEFT JOIN taxonomy.actions ca ON ca.id=tc.action_id
LEFT JOIN enrichment.runs r ON r.id=tc.run_id AND r.part_id=p.part_id
LEFT JOIN evidence.part_sources s ON s.part_id=p.part_id AND s.id::text=tc.assessment->'evidence'->>'id'
LEFT JOIN drafts ru ON ru.part_id=p.part_id AND ru.language='ru'
LEFT JOIN drafts uk ON uk.part_id=p.part_id AND uk.language='uk'
LEFT JOIN content.generated_copies gc ON gc.part_id=p.part_id
LEFT JOIN content.active_generated_copies active ON active.part_id=p.part_id ORDER BY p.part_id`;

function assess(row:Row):GeneratedAssessment {
  const {manual_ru_safe,manual_uk_safe,evidence_current,classification_conflict,running_text,dismissed_text,...facts}=row;
  const item:GeneratedAssessment={...facts,token:'',outcome:'review',reasons:[],copy:null};
  if(row.generated_revision!==null) {
    item.outcome=row.generated_active && !row.generated_visible?'review':'none';
    item.reasons.push(row.generated_visible?'generated':row.generated_active?'generated_stale':'rolled_back');
  } else {
    if(!row.type_id) item.reasons.push('type');
    if(!evidence_current) item.reasons.push('evidence');
    if(classification_conflict) item.reasons.push('classification_conflict');
    if(!manual_ru_safe || !manual_uk_safe || dismissed_text) item.reasons.push('protected');
    if(running_text) item.reasons.push('running');
    item.copy=row.type_name?copyForType(row.type_name):null;
    if(row.type_name && !item.copy) item.reasons.push('template');
    if(!item.reasons.length) item.outcome='ready';
  }
  item.token=fingerprint([generatedCopyRule,row,item]);
  return item;
}

export async function planGeneratedCopies(c:Client,parts:string[]) {
  await c.query('SET LOCAL jit=off');
  const selection=[...new Set(parts)].sort();
  const rows=(await c.query<Row>(observations,[selection])).rows;
  const items=rows.map(assess);
  const summary={parts:selection.length,ready:0,review:0,none:selection.length-items.length};
  for(const item of items) summary[item.outcome]++;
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
  await c.query(`SELECT id FROM enrichment.runs WHERE part_id=ANY($1::uuid[]) AND block IN ('classification','text','translation')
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
  'manual_uk_revision',g.manual_uk_revision::text)`;
async function commit(c:Client,id:string,actor:string,method:string,request:object,items:GeneratedAssessment[]) {
  const ready=items.filter(item=>item.outcome==='ready');
  const result={action_id:id,applied:ready.length,skipped:items.length-ready.length};
  await record(c,id,actor,method,request,result);
  for(const item of ready) {
    if(!item.type_id||!item.type_name||!item.assignment_revision||!item.type_revision||!item.source_id||!item.source_revision||
      !item.classification_run_id||!item.copy) throw new Error('Incomplete generated copy assessment');
    const inserted=await c.query(`WITH saved AS (
      INSERT INTO content.generated_copies(part_id,revision,active,type_id,type_name,type_revision,assignment_revision,
        classification_run_id,part_revision,brand_id,brand_revision,brand,number,source_id,source_revision,
        manual_ru_revision,manual_uk_revision,ru,uk,action_id,updated_by)
      VALUES($1,1,true,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *
    ) INSERT INTO content.copy_changes(action_id,part_id,revision_after,before_state,after_state)
      SELECT $18,part_id,revision,NULL,${snapshot} FROM saved g`,[item.part_id,item.type_id,item.type_name,item.type_revision,
      item.assignment_revision,item.classification_run_id,item.part_revision,item.brand_id,item.brand_revision,item.brand,item.number,
      item.source_id,item.source_revision,item.manual_ru_revision,item.manual_uk_revision,item.copy.ru,item.copy.uk,id,actor]);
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
export async function applyGeneratedJob(c:Client,partId:string,generation:string):Promise<number|null> {
  await lock(c,[partId],abort);
  const job=(await c.query<{generation:string}>(`SELECT generation FROM content.generation_jobs
    WHERE part_id=$1 AND finished_at IS NULL FOR UPDATE`,[partId])).rows[0];
  if(!job || job.generation!==generation) return null;
  const plan=await planGeneratedCopies(c,[partId]);
  const item=plan.items[0];
  if(!item || item.outcome!=='ready' || !item.classification_actor_id) return 0;
  return (await commit(c,randomUUID(),item.classification_actor_id,'auto',{part_id:partId,generation,token:plan.token},[item])).applied;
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
