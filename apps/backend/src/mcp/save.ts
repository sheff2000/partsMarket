import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { lockEvidence } from '../content/routes.js';
import { copySafe, copyTranslationSafe, copyFormatError, translationFormatError } from '../content/copy-quality.js';
import { canonical } from '../enrichment/search.js';
import { researchClaim, saveLeads } from '../fitment/claims.js';
import { normalizeRelationGuidance, saveRelations } from '../relations/claims.js';
import { dictionary, matchDraft, draftMedia, draftText, draftValues, recordSources,
  classificationSourceRevisions } from '../enrichment/drafts.js';
import { referencePaths, selectedReferences } from '../taxonomy/snapshots/references.js';
import { loadRubricHints,rankRubricHints } from '../taxonomy/snapshots/rubric-hints.js';
import { deletedParameterNamesForPart, termKey, vocabulary } from '../specifications/vocabulary.js';
import { canonicalResearchAttributes, proposalRulesForPart } from '../specifications/proposal-rules.js';
import { hashPassword } from '../password.js';
import { Refusal, type Input } from './contract.js';
import { context, digest, fail } from './read.js';
import { permitsNamedPart, type NamedPartScope } from './part-scope.js';

export async function author(db:pg.PoolClient):Promise<string> {
  const lookup = "SELECT id FROM staff.users WHERE is_codex AND status='disabled'";
  const existing=(await db.query(lookup)).rows[0];
  if(existing) return existing.id;
  await db.query(`INSERT INTO staff.users(login,display_name,password_hash,status,is_codex)
    VALUES('partsmarket.codex','Codex (MCP)',$1,'disabled',true) ON CONFLICT DO NOTHING`,
    [await hashPassword(randomBytes(32).toString('hex'))]);
  const actor=(await db.query(lookup)).rows[0];
  if(!actor) throw new Refusal('Логин технического автора занят.');
  return actor.id;
}

function link(value:string) {
  const url=canonical(value);
  if(!url || url.length>2048) throw new Refusal('Недопустимый URL.');
  const {hostname,port}=new URL(url);
  if(port || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(hostname) || /\.(local|localhost|internal)$/i.test(hostname))
    throw new Refusal('Нужна публичная страница источника.');
  return url;
}

export async function save(db:pg.PoolClient, input:Input<'save_research_draft'>,scope?:NamedPartScope) {
  const {part_id,brand,number,snapshot,...payload}=input;
  const identity=await lockEvidence(fail,db,part_id,input);
  if(scope && !await permitsNamedPart(db,scope,part_id))
    throw new Refusal('Запись этой детали не разрешена: изменились бренд или артикул. Откройте новый мост для точной детали.');
  if(brand!==identity.brand_name || number!==identity.number) fail();
  const key=digest([part_id,brand,number,payload]);
  const previous=(await db.query('SELECT id,result FROM enrichment.runs WHERE import_key=$1',[key])).rows[0];
  if(previous) {
    let drafted=previous.result.drafted;
    if(input.block==='specifications' && Array.isArray(drafted)) {
      const deleted=await deletedParameterNamesForPart(db,part_id);
      drafted=drafted.filter((name:unknown)=>typeof name!=='string' || !deleted.has(termKey(name)));
    }
    return {run_id:previous.id,drafted,repeated:true};
  }

  const current=await context(db,part_id,identity);
  if(current.snapshot!==snapshot || current.runs.some(r=>r.status==='running' &&
      (r.block===input.block || (input.block==='text' && r.block==='translation')))) fail();
  const urls=new Set<string>();
  const sources=input.sources.map(source=>{
    const url=link(source.url);
    if(urls.has(url)) throw new Refusal('Источник указан дважды.');
    if(source.accessed_on>new Date().toISOString().slice(0,10)) throw new Refusal('Дата просмотра в будущем.');
    if(current.sources.some(s=>s.url===url && (s.stale || s.decision==='rejected')))
      throw new Refusal('Сначала перепроверьте устаревший или отклонённый источник.');
    urls.add(url);
    return {...source,url,findings:[source.origin,source.accessed_on,source.findings].join(' · ')};
  });
  const matches=await db.query(`SELECT FROM unnest($1::text[],$2::text[]) s(brand,number)
    WHERE catalog.strict_key(s.brand)=catalog.strict_key($3) AND EXISTS(
      SELECT FROM catalog.part_numbers WHERE part_id=$4 AND strict_key=catalog.strict_key(s.number))`,
    [sources.map(s=>s.brand),sources.map(s=>s.number),brand,part_id]);
  if(matches.rowCount!==sources.length) throw new Refusal('Проверьте точное совпадение бренда и номера на странице.');

  function checked(value:string) {
    const url=link(value);
    if(!urls.has(url)) throw new Refusal('Ссылка должна быть в списке источников запуска.');
    return url;
  }
  const notes=[input.uncertainty,...input.unknown.map(x=>'Не установлено — '+x)];
  const run={part_id,brand,number,brand_id:identity.brand_id};
  type Run=typeof run & {id:string; started_by:string};
  let result:object;
  let apply:(r:Run)=>Promise<number|string[]>;
  if(input.attributes) {
    const candidates=input.attributes.map(a=>({...a,source_urls:[...new Set(a.source_urls.map(checked))]}));
    if(!candidates.length && !input.unknown.length) throw new Refusal('Пустой результат.');
    const attributes=canonicalResearchAttributes(await vocabulary(db,part_id),candidates,await deletedParameterNamesForPart(db,part_id),
      await proposalRulesForPart(db,part_id))
      .map((a,i)=>({...a,basis:candidates[i]!.basis,condition:candidates[i]!.condition}));
    const conditional=new Set(attributes.filter(a=>a.condition).map(a=>a.parameter));
    notes.push(...attributes.map(a=>[a.parameter+' '+a.value+' '+a.unit,a.basis,a.condition].filter(Boolean).join(' · ')),
      ...sources.filter(s=>!attributes.some(a=>a.source_urls.includes(s.url))).map(s=>s.source_name+' · '+s.url+' · '+s.findings));
    result={attributes};
    apply=r=>draftValues(db,r,attributes.filter(a=>!conditional.has(a.parameter)));
  } else if(input.text) {
    const {language,...copy}=input.text;
    if(!copySafe(copy)) throw new Refusal(copyFormatError);
    const original=language==='uk'?current.texts.find(t=>t.language==='ru'):undefined;
    const from=original?.revision??null;
    if(language==='uk' && !original) throw new Refusal('Сначала сохраните русский текст.');
    if(original && (!copySafe(original)||!copyTranslationSafe(original,copy))) throw new Refusal(translationFormatError);
    result=copy;
    apply=r=>draftText(db,r,copy,[...urls],language,from);
  } else if(input.classification) {
    // Keep selected and locally ranked snapshot evidence stable until the draft is saved.
    await db.query('SELECT pg_advisory_xact_lock_shared(742001,12)');
    const {snapshot_references:selection,...proposal}=structuredClone(input.classification);
    const references=await selectedReferences(db,selection??[]);
    if(selection && references.length!==selection.length) throw new Refusal('Путь внешнего снимка не найден или повторён. Перечитайте ориентиры.');
    const sourceUrl=proposal.source_url && canonical(proposal.source_url);
    if(proposal.source_url!==undefined) proposal.source_url=sourceUrl && urls.has(sourceUrl)?sourceUrl:'';
    if(proposal.certainty==='confirmed' && (!proposal.basis || !proposal.source_url)) {
      proposal.certainty='uncertain';
      notes.push('Проверьте назначение, обоснование и ссылку классификации.');
    }
    const dict=await dictionary(db);
    const draft=matchDraft(dict,proposal);
    const query=[draft.part_type,...draft.category_paths.flat()].join(' ');
    result={...draft,snapshot_context:references,snapshot_references:await referencePaths(db,query,12),
      rubric_references:rankRubricHints(await loadRubricHints(db,dict.nodes),query)};
    // The classification itself stays in the run for taxonomy.pending and reviewDraft.
    apply=async()=>1;
  } else if(input.materials) {
    const materials=input.materials.map(item=>({...item,source_url:checked(item.source_url)}));
    if(materials.some(m=>current.sources.some(s=>s.url===m.source_url &&
      current.visibility.some(v=>v.source_id===s.id && v.hidden)))) throw new Refusal('Страница скрыта в галерее.');
    result={materials};
    apply=r=>draftMedia(db,r,materials);
  } else if(input.vehicles) {
    const vehicles=input.vehicles.map(({source_url,...data})=>({
      ...researchClaim.parse(data),restriction:data.restriction??'',source_url:checked(source_url),
    }));
    result={vehicles};
    apply=async r=>{
      const {drafted,guidanceConflict}=await saveLeads(db,r,vehicles);
      if(guidanceConflict) throw new Refusal('Для одной применяемости на той же странице указаны разные оговорки. Сверьте новые и сохранённые строки.');
      return drafted;
    };
  } else if(input.relations) {
    const relations=input.relations.map(row=>({...normalizeRelationGuidance(row),source_url:checked(row.source_url)}));
    const self=await db.query(`SELECT FROM unnest($1::text[],$2::text[]) s(brand,number)
      JOIN catalog.part_numbers n ON n.part_id=$3 AND n.strict_key=catalog.strict_key(s.number)
      WHERE catalog.strict_key(s.brand)=catalog.strict_key($4)`,
      [relations.map(r=>r.brand),relations.map(r=>r.number),part_id,brand]);
    if(self.rowCount) throw new Refusal('Связь с собственным номером недопустима.');
    result={relations};
    apply=async r=>{
      const {drafted,guidanceConflict}=await saveRelations(db,r,relations);
      if(guidanceConflict) throw new Refusal('Для одной связи на той же странице указаны разные основания. Сверьте новые и сохранённые строки.');
      return drafted;
    };
  } else throw new Refusal('Не указан блок.');
  const output={...result,sources,unknown:input.unknown,uncertainty:notes.filter(Boolean).join('\n')};
  const started_by=await author(db);
  const inserted=await db.query(`INSERT INTO enrichment.runs(
      part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,origin,import_key,status,finished_at,result)
    VALUES($1,$2,$3,$4,$8,$9,'Codex (MCP)',$5,0,'codex_mcp',$6,'completed',clock_timestamp(),$7)
    RETURNING id`,[part_id,identity.brand_id,brand,number,started_by,key,output,input.block,input.text?.language??'ru']);
  const imported={...run,id:inserted.rows[0].id,started_by};
  await recordSources(db,imported,sources);
  const drafted=await apply(imported);
  const pins=input.classification?{source_revisions:await classificationSourceRevisions(db,part_id,[...urls])}:{};
  await db.query(`UPDATE enrichment.runs SET result=result || $2::jsonb WHERE id=$1`,[imported.id,{drafted,...pins}]);
  await db.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'enrichment.codex.imported','success','enrichment.runs',$2,$3)`,
    [started_by,imported.id,{part_id,origin:'codex_mcp',block:input.block,sources:sources.length,drafted,snapshot}]);
  return {run_id:imported.id,drafted,repeated:false};
}
