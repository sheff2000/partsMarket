import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { lockEvidence } from '../content/routes.js';
import { canonical } from '../enrichment/search.js';
import { draftValues, recordSources } from '../enrichment/drafts.js';
import { canonicalAttributes, vocabulary } from '../specifications/vocabulary.js';
import { hashPassword } from '../password.js';
import { Refusal, type Input } from './contract.js';
import { context, digest, fail } from './read.js';

async function author(db:pg.PoolClient):Promise<string> {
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

export async function save(db:pg.PoolClient, input:Input<'save_research_draft'>) {
  const {part_id,brand,number,snapshot,...payload}=input;
  const identity=await lockEvidence(fail,db,part_id,input);
  if(brand!==identity.brand_name || number!==identity.number) fail();
  const key=digest([part_id,brand,number,payload]);
  const previous=(await db.query('SELECT id,result FROM enrichment.runs WHERE import_key=$1',[key])).rows[0];
  if(previous) return {run_id:previous.id,drafted:previous.result.drafted,repeated:true};

  const current=await context(db,part_id,identity);
  if(current.snapshot!==snapshot || current.run?.status==='running') fail();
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

  const candidates=input.attributes.map(a=>{
    const source_urls=[...new Set(a.source_urls.map(link))];
    if(source_urls.some(url=>!urls.has(url))) throw new Refusal('Для значения не указана страница из списка источников.');
    return {...a,source_urls};
  });
  if(!candidates.length && !input.unknown.length) throw new Refusal('Пустой результат.');
  const attributes=canonicalAttributes(await vocabulary(db,part_id),candidates)
    .map((a,i)=>({...a,basis:candidates[i]!.basis,condition:candidates[i]!.condition}));
  const conditional=new Set(attributes.filter(a=>a.condition).map(a=>a.parameter));
  const uncertainty=[
    input.uncertainty,
    ...input.unknown.map(x=>'Не установлено — '+x),
    ...attributes.map(a=>[a.parameter+' '+a.value+' '+a.unit,a.basis,a.condition].filter(Boolean).join(' · ')),
    ...sources.filter(s=>!attributes.some(a=>a.source_urls.includes(s.url))).map(s=>s.source_name+' · '+s.url+' · '+s.findings),
  ].filter(Boolean).join('\n');
  const result={attributes,sources,unknown:input.unknown,uncertainty};
  const started_by=await author(db);
  const inserted=await db.query(`INSERT INTO enrichment.runs(
      part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,origin,import_key,status,finished_at,result)
    VALUES($1,$2,$3,$4,'specifications','ru','Codex (MCP)',$5,0,'codex_mcp',$6,'completed',clock_timestamp(),$7)
    RETURNING id`,[part_id,identity.brand_id,brand,number,started_by,key,result]);
  const run={id:inserted.rows[0].id,part_id,brand_id:identity.brand_id,brand,number,started_by};
  await recordSources(db,run,sources);
  const drafted=await draftValues(db,run,attributes.filter(a=>!conditional.has(a.parameter)));
  await db.query(`UPDATE enrichment.runs SET result=result || $2::jsonb WHERE id=$1`,[run.id,{drafted}]);
  await db.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'enrichment.codex.imported','success','enrichment.runs',$2,$3)`,
    [started_by,run.id,{part_id,origin:'codex_mcp',block:input.block,sources:sources.length,drafted,snapshot}]);
  return {run_id:run.id,drafted,repeated:false};
}
