import { translationOrder } from '../preview/routes.js';
import { sameIdentifiers } from '../preview/translations.js';
import { vehicleVocabulary } from '../fitment/vocabulary.js';
import { canonicalAttributes, searchVocabulary, vocabulary } from '../specifications/vocabulary.js';
import {diagram,proposal,visualInput} from './location.js';
import { saveRelations } from '../relations/claims.js';
import { saveLeads } from '../fitment/claims.js';
import { contextFor, recentPaths, dictionary, draftValues, matchDraft, classificationHints } from './drafts.js';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Credentials } from './credentials.js';
import { providerOf } from './models.js';
import { searchPart, SearchError, type SearchInput, type Copy } from './search.js';

export type ResearchOptions = { credentials: Credentials; anthropic?: Credentials; request?: typeof fetch };
export function secret(options: ResearchOptions, model: string) {
  const provider = providerOf(model);
  return provider === 'anthropic' ? options.anthropic : provider === 'openai' ? options.credentials : undefined;
}
type Run = SearchInput & { car_id:string; id: string; phrase_token:string; diagram_id:string; part_id: string; started_by: string; brand_id: string; input_revision: string; target_revision: string };
const live = `SELECT r.*,s.enabled,
  (r.block='vehicle_copy' OR p.brand_id=r.brand_id AND catalog.strict_key(r.number)=n.strict_key AND catalog.strict_key(r.brand)=catalog.strict_key(b.name)) AS current_part,
  (u.status='active' AND u.deleted_at IS NULL AND (SELECT count(DISTINCT gp.permission_code)=3
    FROM staff.user_groups ug JOIN staff.group_permissions gp ON gp.group_id=ug.group_id
    WHERE ug.user_id=u.id AND gp.permission_code IN ('admin.access','catalog.read','catalog.manage'))) AS allowed
  FROM enrichment.runs r LEFT JOIN catalog.parts p ON p.id=r.part_id LEFT JOIN catalog.brands b ON b.id=p.brand_id
  LEFT JOIN catalog.part_numbers n ON n.id=p.primary_number_id JOIN staff.users u ON u.id=r.started_by CROSS JOIN enrichment.settings s
  WHERE r.id=$1 AND r.status='running'`;
async function validate(db: pg.Pool | pg.PoolClient, run: Run, dispatch: boolean) {
  const row = (await db.query(live, [run.id])).rows[0];
  if (!row || !row.allowed || !row.current_part || (dispatch && !row.enabled))
    throw new SearchError('Изменились права, настройки или идентификаторы детали. Запустите заново после проверки.');
  if (run.block !== 'translation') return;
  const { rows } = await db.query(`SELECT name,aliases,description,short_description FROM content.part_texts t
    WHERE part_id=$1 AND language='ru' AND revision=$2 AND coalesce((SELECT revision FROM content.part_texts
      WHERE part_id=$1 AND language='uk'),0)=$3`, [run.part_id,run.input_revision,run.target_revision]);
  if (!rows.length) throw new SearchError('Тексты изменились. Перевод не применён.');
  return rows[0] as Copy;
}

async function translationInputs(pool:pg.Pool,run:Run) {
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    const batch=await translationOrder(c,run.part_id,run.phrase_token,(_status,message)=>{throw new SearchError(message);});
    await c.query('COMMIT');
    return batch;
  } catch(error) {
    await c.query('ROLLBACK');
    throw error;
  } finally {c.release();}
}

async function processRun(pool: pg.Pool, options: ResearchOptions, run: Run) {
  const original = await validate(pool,run,true);
  const key = await secret(options,run.model)?.read();
  if (!key) throw new SearchError('Нет ключа провайдера.');
  if(run.block==='vehicle_copy')
    run.model_year=(await pool.query('SELECT model_year FROM vehicles.cars WHERE id=$1',[run.car_id])).rows[0].model_year;
  const dict=run.block==='classification' && run.prompt_version>=4 ? await dictionary(pool) : undefined;
  const taxonomy=dict ? contextFor(dict,(await pool.query('SELECT name FROM catalog.parts WHERE id=$1',[run.part_id])).rows[0].name,
    await recentPaths(pool,run.part_id,dict)) : undefined;
  const hints=run.block==='specifications' || run.block==='fitment'?await classificationHints(pool,run.part_id):undefined;
  const parameters=run.block==='specifications'?await vocabulary(pool,run.part_id,hints):undefined;
  const vehicles=run.block==='fitment'?await vehicleVocabulary(pool,run.part_id,hints):undefined;
  const image=run.block==='locate'?await diagram(pool,run.part_id,run.diagram_id,run.input_revision,true):null;
  if(run.block==='locate' && !image) throw new SearchError('Схема изменилась до отправки.');
  const batch=run.block==='localization'?await translationInputs(pool,run):undefined;
  const { result, usage } = await searchPart(run,key,options.request,{
    phrases:batch?.map(({context,source},id)=>({id,context,source})),
    original,taxonomy,vision:image?await visualInput(image):undefined,
    specification_vocabulary:parameters?searchVocabulary(parameters):undefined,vehicle_vocabulary:vehicles,
  })
    .catch((error:unknown)=>{
      if(error instanceof SearchError || (error instanceof Error && error.name==='TimeoutError')) throw error;
      throw new SearchError('Не удалось обработать данные провайдера. Проверьте модель и повторите запрос.');
    });
  if(parameters && 'attributes' in result) result.attributes=canonicalAttributes(parameters,result.attributes);
  let output:object=dict && 'part_type' in result ? {...matchDraft(dict,result),partial:taxonomy?.partial} : result;
  if('phrases' in result) {
    const byId=new Map(result.phrases.map(p=>[p.id,p.text.trim()]));
    if(!batch || result.phrases.length!==batch.length || byId.size!==batch.length)
      throw new SearchError('Провайдер вернул неполный список переводов. Повторите запрос.');
    output={phrases:batch.map(({key,revision,context,source},id)=>{
      const text=byId.get(id);
      if(!text || text.length>2400 || !sameIdentifiers(source,text))
        throw new SearchError('Проверьте перевод. Модель пропустила строку или изменила числа и обозначения.');
      return {key,revision,context,source,text};
    })};
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    if(run.block!=='vehicle_copy') await db.query('SELECT id FROM catalog.parts WHERE id=$1 FOR UPDATE',[run.part_id]);
    await validate(db,run,false);
    if(image && !await diagram(db,run.part_id,run.diagram_id,run.input_revision))
      throw new SearchError('Схема изменилась. Выделение не применено.');
    const urls: string[] = [];
    if ('sources' in result) {
      for (const source of result.sources) {
        urls.push(source.url);
        if(run.block==='vehicle_copy') continue;
        await db.query(`INSERT INTO evidence.part_sources(part_id,brand_id,brand_name,number,url,source_name,original_name,findings,recorded_by,run_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(part_id,url) DO NOTHING`,
          [run.part_id,run.brand_id,run.brand,run.number,source.url,source.source_name,source.original_name,source.findings,run.started_by,run.id]);
      }
    }
    if ('relations' in result) Object.assign(output,{drafted:await saveRelations(db,run,result.relations)});
    if ('vehicles' in result) Object.assign(output,{drafted:await saveLeads(db,run,result.vehicles)});
    if ('attributes' in result) Object.assign(output,{drafted:await draftValues(db,run,result.attributes)});
    if ('materials' in result) {
      for (const item of result.materials) {
        // A second search must not reset decisions, including a rejection. Retain competing callouts.
        const key=createHash('sha256').update(JSON.stringify([item.kind,item.view,item.title,item.code,item.configuration,item.callout])).digest('hex');
        await db.query(`INSERT INTO media.items(part_id,source_id,source_revision,run_id,proposal_key,kind,caption,
          view,group_name,title,code,configuration,callout,note,updated_by)
          SELECT part_id,id,revision,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 FROM evidence.part_sources
          WHERE part_id=$1 AND url=$2 AND decision<>'rejected' AND brand_id=$15
            AND NOT EXISTS(SELECT FROM media.source_visibility v WHERE v.source_id=part_sources.id AND v.part_id=$1 AND v.hidden)
            AND catalog.strict_key(number)=catalog.strict_key($16) AND catalog.strict_key(brand_name)=catalog.strict_key($17)
          ON CONFLICT DO NOTHING`,[run.part_id,item.source_url,run.id,key,item.kind,item.caption,item.view,item.group_name,
          item.title,item.code,item.configuration,item.callout,item.note,run.started_by,run.brand_id,run.number,run.brand]);
      }
    }
    if ('name' in result && (result.name.trim() || result.short_description.trim())) {
      const translating = run.block === 'translation';
      const saved = await db.query(`INSERT INTO content.part_texts AS t(part_id,language,name,aliases,short_description,description,updated_by,translated_from)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (part_id,language) ${translating
        ? 'DO UPDATE SET name=$3,aliases=$4,short_description=$5,description=$6,updated_by=$7,translated_from=$8,updated_at=clock_timestamp(),revision=t.revision+1,reviewed_by=NULL,reviewed_at=NULL'
        : 'DO NOTHING'}`, [run.part_id,translating ? 'uk' : 'ru',result.name,result.aliases,result.short_description,result.description,run.started_by,run.input_revision]);
      if (saved.rowCount && translating) {
        await db.query("DELETE FROM content.text_sources WHERE part_id=$1 AND language='uk'",[run.part_id]);
        await db.query(`INSERT INTO content.text_sources SELECT part_id,'uk',source_id,source_revision FROM content.text_sources
          WHERE part_id=$1 AND language='ru'`,[run.part_id]);
      } else if (saved.rowCount) {
        await db.query(`INSERT INTO content.text_sources SELECT part_id,'ru',id,revision FROM evidence.part_sources
          WHERE part_id=$1 AND url=ANY($2::text[]) AND decision<>'rejected' AND brand_id=$3
          AND catalog.strict_key(number)=catalog.strict_key($4) AND catalog.strict_key(brand_name)=catalog.strict_key($5)`,
          [run.part_id,urls,run.brand_id,run.number,run.brand]);
      }
    } else if (run.block === 'translation') throw new SearchError('Получен пустой перевод.');
    const done = await db.query(`UPDATE enrichment.runs SET result=$2,usage=$3,status='completed',finished_at=clock_timestamp()
      WHERE id=$1 AND status='running'`, [run.id,'found' in result?proposal(result,image):output,usage]);
    if (!done.rowCount) throw new SearchError('Запуск устарел.');
    await db.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
      VALUES($1,'enrichment.run.completed','success','enrichment.runs',$2,$3)`, [run.started_by,run.id,{ part_id: run.part_id, block: run.block, sources: urls.length }]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    if(error instanceof SearchError) throw error;
    throw new SearchError('Не удалось сохранить результат в базе. Изменения отменены. Повторите запрос позже.');
  } finally { db.release(); }
}

// Claim before external I/O. A dispatched request is never automatically charged twice.
export async function drainResearch(pool: pg.Pool, options: ResearchOptions) {
  for (;;) {
    const db = await pool.connect();
    let run: Run | undefined;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(742001,11)');
      await db.query(`UPDATE enrichment.runs SET status='failed',error='Время ожидания истекло.',finished_at=clock_timestamp()
        WHERE status='running' AND (dispatched_at<now()-interval '5 minutes' OR prompt_version<2)`);
      run = (await db.query<Run>(`UPDATE enrichment.runs SET dispatched_at=clock_timestamp() WHERE id=(
        SELECT q.id FROM enrichment.runs q WHERE q.status='running' AND q.dispatched_at IS NULL AND q.prompt_version IN (2,3,4,5,6,7)
        AND (q.block NOT IN ('specifications','fitment') OR NOT EXISTS (
          SELECT FROM enrichment.runs t WHERE t.part_id=q.part_id AND t.batch_id=q.batch_id
            AND t.block='classification' AND t.status='running'))
        AND (SELECT count(*) FROM enrichment.runs WHERE status='running' AND dispatched_at IS NOT NULL)<2
        ORDER BY started_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)).rows[0];
      await db.query('COMMIT');
    } catch (error) { await db.query('ROLLBACK'); throw error; }
    finally { db.release(); }
    if (!run) return;
    try { await processRun(pool,options,run); }
    catch (error) {
      const message = error instanceof SearchError ? error.message : error instanceof Error && error.name === 'TimeoutError'
        ? 'Превышено время ожидания.' : 'Не удалось подготовить запуск или подключиться к базе. Повторите запрос позже.';
      await pool.query(`UPDATE enrichment.runs SET error=$2,status='failed',finished_at=clock_timestamp()
        WHERE id=$1 AND status='running'`, [run.id,message]);
    }
  }
}
