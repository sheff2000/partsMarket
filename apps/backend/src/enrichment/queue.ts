import { batchHints } from '../specifications/hints.js';
import { translationOrder } from '../preview/routes.js';
import { sameIdentifiers } from '../preview/translations.js';
import { vehicleVocabulary } from '../fitment/vocabulary.js';
import { deletedParameterNamesForPart, searchVocabulary, vocabulary } from '../specifications/vocabulary.js';
import { canonicalResearchAttributes, proposalRulesForPart } from '../specifications/proposal-rules.js';
import {diagram,proposal,visualInput} from './location.js';
import { saveRelations } from '../relations/claims.js';
import { saveLeads } from '../fitment/claims.js';
import { contextFor, recentVocabulary, dictionary, recordSources, classificationSourceRevisions,
  draftValues, draftMedia, draftText, matchDraft, classificationHints, hasCurrentClassificationPath } from './drafts.js';
import type pg from 'pg';
import type { Credentials } from './credentials.js';
import { referenceNodes,publicReferences,rankReferences,pathRanker,type SnapshotReference } from '../taxonomy/snapshots/references.js';
import { loadRubricHints,rankRubricHints,rubricPrompt } from '../taxonomy/snapshots/rubric-hints.js';
import { providerOf } from './models.js';
import { searchPart, refineClassificationPaths, documentedClassification, SearchError, type SearchInput, type Copy } from './search.js';
import { dailyResearchUsage } from './quota.js';

export type ResearchOptions = { credentials: Credentials; anthropic?: Credentials; request?: typeof fetch; wake?: () => void };
export function secret(options: ResearchOptions, model: string) {
  const provider = providerOf(model);
  return provider === 'anthropic' ? options.anthropic : provider === 'openai' ? options.credentials : undefined;
}
type Run = SearchInput & { batch_id:string|null; deferred_revision:string|null; car_id:string; id: string; phrase_token:string; diagram_id:string; part_id: string; started_by: string; brand_id: string; input_revision: string; target_revision: string };
type DeferredScope = Pick<Run,'part_id'|'deferred_revision'>;

// Same parent-row lock as the deferral editor. The fresh check after locking
// orders each provider reservation against the manager's latest decision.
async function canDispatch(c:pg.PoolClient,run:DeferredScope) {
  if(!run.part_id) return true;
  if(!(await c.query('SELECT id FROM catalog.parts WHERE id=$1 FOR SHARE SKIP LOCKED',[run.part_id])).rowCount) return false;
  return !(await c.query(`SELECT FROM catalog.part_deferrals WHERE part_id=$1 AND deferred_at IS NOT NULL
    AND revision IS DISTINCT FROM $2::bigint`,[run.part_id,run.deferred_revision])).rowCount;
}

// Both a queue tick and a new manual order can recover an expired reservation.
// The non-blocking transaction lock prevents either from expiring live work.
export async function expireResearch(c:pg.PoolClient) {
  await c.query(`UPDATE enrichment.runs SET status='failed',error='Время ожидания истекло.',finished_at=clock_timestamp()
    WHERE status='running' AND (prompt_version<2 OR CASE WHEN dispatched_at<now()-interval '5 minutes'
      THEN pg_try_advisory_xact_lock(hashtextextended('research-run:'||id::text,742011)) ELSE false END)`);
}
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

async function translationInputs(c:pg.PoolClient,run:Run) {
  try {
    await c.query('BEGIN');
    const batch=await translationOrder(c,run.part_id,run.phrase_token,(_status,message)=>{throw new SearchError(message);});
    await c.query('COMMIT');
    return batch;
  } catch(error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

// The second paid request has its own slot and is reserved atomically with
// the same settings lock as every other API launch. The first result can
// still be saved when this slot is unavailable.
async function reserveClassificationRefinement(c:pg.PoolClient,run:Run) {
  try {
    await c.query('BEGIN');
    if(!await canDispatch(c,run)) { await c.query('COMMIT'); return false; }
    const config=(await c.query('SELECT enabled,daily_limit FROM enrichment.settings FOR UPDATE')).rows[0];
    let reserved=false;
    if(config.enabled&&Number((await c.query(dailyResearchUsage)).rows[0].used)<Number(config.daily_limit)) {
      await validate(c,run,true);
      reserved=!!(await c.query(`UPDATE enrichment.runs SET classification_refinement_started_at=clock_timestamp()
        WHERE id=$1 AND status='running' AND classification_refinement_started_at IS NULL`,[run.id])).rowCount;
    }
    await c.query('COMMIT');
    return reserved;
  } catch(error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

function totalUsage(first:Awaited<ReturnType<typeof searchPart>>['usage'],second:Awaited<ReturnType<typeof refineClassificationPaths>>['usage']) {
  const add=(a:number|undefined,b:number|undefined)=>a===undefined||b===undefined?undefined:a+b;
  return {input_tokens:add(first.input_tokens,second.input_tokens),output_tokens:add(first.output_tokens,second.output_tokens),
    web_calls:first.web_calls+second.web_calls};
}

async function processRun(db: pg.PoolClient, options: ResearchOptions, run: Run) {
  const original = await validate(db,run,true);
  const key = await secret(options,run.model)?.read();
  if (!key) throw new SearchError('Нет ключа провайдера.');
  if(run.block==='vehicle_copy')
    run.model_year=(await db.query('SELECT model_year FROM vehicles.cars WHERE id=$1',[run.car_id])).rows[0].model_year;
  const dict=run.block==='classification' && run.prompt_version>=4 ? await dictionary(db) : undefined;
  const hint=dict?(await db.query('SELECT name FROM catalog.parts WHERE id=$1',[run.part_id])).rows[0].name:'';
  // With no live categories, a fallback would be inevitable. Include the
  // project in the initial research in that case, preserving a single call.
  const staged=!!dict&&run.prompt_version>=15&&dict.nodes.length>0;
  let snapshots=dict&&!staged?await referenceNodes(db):[];
  let refs:SnapshotReference[]=rankReferences(snapshots,hint);
  let rubric=dict&&!staged?await loadRubricHints(db,dict.nodes):[];
  const taxonomy=dict ? {...contextFor(dict,hint,await recentVocabulary(db,run.part_id,dict,run.batch_id)),
    ...(!staged&&{recommended_rubric:rubricPrompt(rubric,hint),
      ...(refs.length&&{external_references:publicReferences(refs)})})} : undefined;
  const hints=run.block==='specifications' || run.block==='fitment'?await classificationHints(db,run.part_id):undefined;
  const parameters=run.block==='specifications'?await vocabulary(db,run.part_id,hints):undefined;
  const vehicles=run.block==='fitment'?await vehicleVocabulary(db,run.part_id,hints):undefined;
  const image=run.block==='locate'?await diagram(db,run.part_id,run.diagram_id,run.input_revision,true):null;
  if(run.block==='locate' && !image) throw new SearchError('Схема изменилась до отправки.');
  const batch=run.block==='localization'?await translationInputs(db,run):undefined;
  let { result, usage } = await searchPart(run,key,options.request,{
    phrases:batch?.map(({context,source},id)=>({id,context,source})),
    original,taxonomy,vision:image?await visualInput(image):undefined,
    specification_vocabulary:parameters?searchVocabulary(parameters,await batchHints(db,run,parameters)):undefined,vehicle_vocabulary:vehicles,
  })
    .catch((error:unknown)=>{
      if(error instanceof SearchError || (error instanceof Error && error.name==='TimeoutError')) throw error;
      throw new SearchError('Не удалось обработать данные провайдера. Проверьте модель и повторите запрос.');
    });
  if(parameters && 'attributes' in result) result.attributes=canonicalResearchAttributes(parameters,result.attributes,
    await deletedParameterNamesForPart(db,run.part_id),await proposalRulesForPart(db,run.part_id));
  let output:object=result;
  if(dict && 'part_type' in result) {
    let refinement:string|undefined;
    if(staged&&!hasCurrentClassificationPath(dict,result)) {
      const query=[result.part_type,...result.category_paths.map(path=>path.at(-1))].join(' ');
      snapshots=await referenceNodes(db);
      rubric=await loadRubricHints(db,dict.nodes);
      const candidates=rankReferences(snapshots,query,12);
      const recommended=rankRubricHints(rubric,query);
      const documented=documentedClassification.safeParse(result);
      if(documented.success&&documented.data.certainty==='confirmed'&&!documented.data.changes.length) {
        if(!candidates.length&&!recommended.length) refinement='no_references';
        else if(!await reserveClassificationRefinement(db,run)) refinement='not_reserved';
        else {
          refs=candidates;
          const rank=pathRanker(query);
          const current=dict.nodes.map(node=>({path:node.names,score:rank([node.names])}))
            .filter(node=>node.score>0).sort((a,b)=>b.score-a.score).slice(0,20).map(node=>node.path);
          try {
            const evidence=documented.data;
            const refined=await refineClassificationPaths(run.model,key,options.request??fetch,{
              part_type:result.part_type,basis:evidence.basis,original_name:evidence.sources.find(s=>s.url===evidence.source_url)?.original_name??'',
              category_paths:result.category_paths,taxonomy:{category_paths:current,
                recommended_paths:recommended.map(({path,state})=>({path,state})),external_references:publicReferences(refs)},
            });
            usage=totalUsage(usage,refined.usage);
            if(refined.paths) result.category_paths=refined.paths;
            refinement=refined.paths?'completed':'uncertain';
          } catch {
            refinement='failed';
          }
        }
      }
    }
    const draft=matchDraft(dict,result);
    const query=[draft.part_type,...draft.category_paths.flat()].join(' ');
    output={...draft,partial:taxonomy?.partial,snapshot_context:refs,
      ...(refinement&&{classification_refinement:refinement}),
      snapshot_references:rankReferences(snapshots,query,12),rubric_references:rankRubricHints(rubric,query)};
  }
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
  try {
    await db.query('BEGIN');
    if(run.block!=='vehicle_copy') await db.query('SELECT id FROM catalog.parts WHERE id=$1 FOR UPDATE',[run.part_id]);
    await validate(db,run,false);
    if(image && !await diagram(db,run.part_id,run.diagram_id,run.input_revision))
      throw new SearchError('Схема изменилась. Выделение не применено.');
    const urls = !('sources' in result) ? [] : run.block==='vehicle_copy'
      ? result.sources.map(s=>s.url) : await recordSources(db,run,result.sources);
    if('part_type' in result && run.prompt_version>=11)
      Object.assign(output,{source_revisions:await classificationSourceRevisions(db,run.part_id,urls)});
    if ('relations' in result) {
      const {drafted,guidanceConflict}=await saveRelations(db,run,result.relations);
      Object.assign(output,{drafted});
      if(guidanceConflict) Object.assign(output,{relations_incomplete:true,
        uncertainty:result.uncertainty+' Для одной связи на той же странице указаны разные основания. Сверьте сохранённые строки.'});
    }
    if ('vehicles' in result) {
      const {drafted,guidanceConflict}=await saveLeads(db,run,result.vehicles);
      Object.assign(output,{drafted});
      if(guidanceConflict) Object.assign(output,{fitment_incomplete:true,
        uncertainty:result.uncertainty+' Для одной применяемости на той же странице указаны разные оговорки. Сверьте строки перед привязкой.'});
    }
    if ('attributes' in result) Object.assign(output,{drafted:await draftValues(db,run,result.attributes)});
    if ('materials' in result) await draftMedia(db,run,result.materials);
    if ('name' in result && (result.name.trim() || result.short_description.trim())) {
      const translating = run.block === 'translation';
      await draftText(db,run,result,urls,translating ? 'uk' : 'ru',run.input_revision,translating);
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
  }
}

// Claim before external I/O. A dispatched request is never automatically charged twice.
// A session lock proves the worker is still alive even if preparation, the
// provider/refinement or the result transaction takes longer than five minutes.
// Keep one connection per lane, outside any transaction during external I/O.
export async function drainResearch(pool: pg.Pool, options: ResearchOptions, active = () => true) {
  while (active()) {
    const db = await pool.connect();
    let connectionError: Error | undefined;
    let lockedRun: string | undefined;
    const disconnected = new AbortController();
    const lost = (error: Error) => {
      connectionError ??= error;
      disconnected.abort(error);
    };
    const ended = () => lost(new Error('Research database connection ended.'));
    db.on('error', lost);
    db.on('end', ended);
    try {
      let run: Run | undefined;
      try {
        await db.query('BEGIN');
        await db.query('SELECT pg_advisory_xact_lock(742001,11)');
        if (!active()) { await db.query('COMMIT'); return; }
        await expireResearch(db);
        if (!active()) { await db.query('COMMIT'); return; }
        // An editor can hold the earliest card's parent lock. Check later
        // eligible runs rather than leaving both dispatch lanes idle.
        const skipped:string[]=[];
        while(active() && skipped.length<20) {
          const candidate=(await db.query<DeferredScope&{id:string}>(`SELECT q.id,q.part_id,q.deferred_revision
            FROM enrichment.runs q WHERE q.status='running' AND q.dispatched_at IS NULL AND q.prompt_version IN (2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)
            AND q.id<>ALL($1::uuid[])
            AND NOT EXISTS (SELECT FROM catalog.part_deferrals d WHERE d.part_id=q.part_id AND d.deferred_at IS NOT NULL
              AND d.revision IS DISTINCT FROM q.deferred_revision)
            AND (q.deferred_revision IS NOT NULL OR q.block NOT IN ('specifications','fitment') OR NOT EXISTS (
              SELECT FROM enrichment.runs t WHERE t.part_id=q.part_id AND t.batch_id=q.batch_id
                AND t.block='classification' AND t.status='running'))
            AND (SELECT count(*) FROM enrichment.runs WHERE status='running' AND dispatched_at IS NOT NULL)<2
            ORDER BY started_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[skipped])).rows[0];
          if(!candidate) break;
          if(await canDispatch(db,candidate)) {
            run=(await db.query<Run>('UPDATE enrichment.runs SET dispatched_at=clock_timestamp() WHERE id=$1 RETURNING *',[candidate.id])).rows[0];
            break;
          }
          skipped.push(candidate.id);
        }
        if (!active()) { await db.query('ROLLBACK'); return; }
        if (run) {
          const {rows} = await db.query<{locked:boolean}>(
            "SELECT pg_try_advisory_lock(hashtextextended('research-run:'||$1::uuid::text,742011)) AS locked", [run.id]);
          if (!rows[0]?.locked) { await db.query('ROLLBACK'); return; }
          lockedRun = run.id;
        }
        if (!active()) { await db.query('ROLLBACK'); return; }
        // From the instant COMMIT is sent we own this reservation. Finish it
        // even on shutdown; it must never be re-claimed or silently retried.
        await db.query('COMMIT');
      } catch (error) {
        try { await db.query('ROLLBACK'); }
        catch (rollbackError) { lost(rollbackError as Error); }
        throw error;
      }
      if (!run) return;
      let firstRequest = true;
      let parked = false;
      const request: typeof fetch = async (input, init) => {
        disconnected.signal.throwIfAborted();
        if(firstRequest) {
          // Preparing a search can take time. If the card was deferred since
          // reservation, release the undispatched run back into the queue.
          await db.query('BEGIN');
          try {
            if(!await canDispatch(db,run!)) {
              await db.query("UPDATE enrichment.runs SET dispatched_at=NULL WHERE id=$1 AND status='running'",[run!.id]);
              parked=true;
            }
            await db.query('COMMIT');
          } catch(error) {
            await db.query('ROLLBACK');
            throw error;
          }
          if(parked) throw new SearchError('Запчасть отложена менеджером.');
          firstRequest=false;
        }
        const signal = init?.signal ? AbortSignal.any([init.signal, disconnected.signal]) : disconnected.signal;
        return (options.request ?? fetch)(input, {...init, signal});
      };
      try { await processRun(db, {...options,request}, run); }
      catch (error) {
        // A lost connection released the live lock. Keep the dispatch
        // reservation so recovery can mark it failed without repeating I/O.
        if (connectionError || parked) return;
        const message = error instanceof SearchError ? error.message : error instanceof Error && error.name === 'TimeoutError'
          ? 'Превышено время ожидания.' : 'Не удалось подготовить запуск или подключиться к базе. Повторите запрос позже.';
        await db.query(`UPDATE enrichment.runs SET error=$2,status='failed',finished_at=clock_timestamp()
          WHERE id=$1 AND status='running'`, [run.id,message]);
      }
    } finally {
      if (lockedRun && !connectionError) {
        try {
          const {rows} = await db.query<{unlocked:boolean}>(
            "SELECT pg_advisory_unlock(hashtextextended('research-run:'||$1::uuid::text,742011)) AS unlocked", [lockedRun]);
          if (!rows[0]?.unlocked) lost(new Error('Research run lock was lost.'));
        } catch (error) { lost(error as Error); }
      }
      db.off('error',lost);
      db.off('end',ended);
      db.release(connectionError);
    }
  }
}

// The database owns the dispatch limit and reservation state. Polling also
// recovers timed-out requests after a restart, even when no new order arrives.
export function startResearchWorker(pool: pg.Pool, options: ResearchOptions, pollMs = 2000) {
  let stopped = false;
  const lanes = Array.from({length: 2}, () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<void> | undefined;
    function wake() {
      if (stopped || running) return;
      if (timer) clearTimeout(timer);
      timer = undefined;
      running = drainResearch(pool, options, () => !stopped)
        .catch(() => { console.error('Research queue unavailable.'); })
        .finally(() => {
          running = undefined;
          if (!stopped) {
            timer = setTimeout(wake, pollMs);
            timer.unref();
          }
        });
    }
    return {
      wake,
      async stop() {
        if (timer) clearTimeout(timer);
        await running;
      },
    };
  });
  const wake = () => { for (const lane of lanes) lane.wake(); };
  wake();
  return {
    wake,
    async stop() {
      stopped = true;
      await Promise.all(lanes.map(lane => lane.stop()));
    },
  };
}
