import { z } from 'zod';
import { providerOf } from '../../enrichment/models.js';
import { secret, type ResearchOptions } from '../../enrichment/queue.js';
import { SearchError } from '../../enrichment/search.js';
import { httpFailure, requestOpenAi, transportFailure } from './provider.js';
import { rubricUpdatePrompt, rubricUpdateResult, type RubricUpdateContext, type RubricUpdateResult } from './rubric-update-contract.js';

const responseSchema=z.object({
  status:z.string().optional(),stop_reason:z.string().optional(),
  incomplete_details:z.object({reason:z.string()}).nullish(),
  output:z.array(z.object({type:z.string(),content:z.array(z.object({type:z.string(),text:z.string().optional()})).optional()})).optional(),
  content:z.array(z.object({type:z.string(),text:z.string().optional()})).optional(),
});

export async function researchRubricUpdate(options:ResearchOptions,model:string,context:RubricUpdateContext):Promise<RubricUpdateResult> {
  const key=await secret(options,model)?.read();
  if(!key) throw new SearchError('Для модели нет ключа.');
  const claude=providerOf(model)==='anthropic';
  const {$schema,...schema}=z.toJSONSchema(rubricUpdateResult);
  // The provider receives names and public evidence only. Stable local codes,
  // record IDs and revisions stay in the saved update for server-side checks.
  const input=JSON.stringify({scope:context.scope,basis:context.basis,
    project:context.project.map(({path,uk_path,linked})=>({path,uk_path,linked})),catalog:context.catalog,
    references:context.references.map(({ref,source_name,snapshot_date,path,ru_path,source_url,complete})=>
      ({ref,source_name,snapshot_date,path,ru_path,source_url,complete})),
  });
  const instructions=rubricUpdatePrompt+'\nИспользуй только переданный контекст. Не обращайся к внешним сайтам. В references каждого изменения перечисли номера ref соответствующих сохранённых ориентиров; не выдумывай номера. Если подходящих изменений нет, верни пустой список и поясни в note.';
  const body=claude?{model,max_tokens:12000,system:instructions+'\nВерни только JSON по схеме: '+JSON.stringify(schema),
    messages:[{role:'user',content:input}]}:{model,store:false,instructions,input,max_output_tokens:12000,
    text:{format:{type:'json_schema',name:'rubric_update',strict:true,schema}}};
  const request=options.request??(claude?fetch:requestOpenAi);
  const response=await request(claude?'https://api.anthropic.com/v1/messages':'https://api.openai.com/v1/responses',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(210000),
    headers:{'Content-Type':'application/json',...(claude?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:'Bearer '+key})},
    body:JSON.stringify(body),
  }).catch((error:unknown)=>{throw transportFailure(error);});
  if(!response.ok) throw httpFailure(response.status,false);
  const envelope:unknown=await response.json().catch((error:unknown)=>{throw transportFailure(error,true);});
  const decoded=responseSchema.safeParse(envelope);
  if(!decoded.success) throw new SearchError('Неожиданный формат ответа провайдера.');
  const data=decoded.data;
  if(data.stop_reason==='max_tokens'||data.incomplete_details?.reason==='max_output_tokens')
    throw new SearchError('Модель достигла лимита длины ответа. Исследуйте меньшую ветвь или выберите другую модель.');
  if(data.stop_reason==='refusal') throw new SearchError('Модель отказалась выполнить исследование. Выберите другую модель.');
  if(claude?data.stop_reason!=='end_turn':data.status!=='completed')
    throw new SearchError('Провайдер вернул неполный ответ. Исследуйте ветвь отдельно.');
  const blocks=claude?data.content??[]:(data.output??[]).filter(item=>item.type==='message').flatMap(item=>item.content??[]);
  const raw=blocks.filter(item=>item.type===(claude?'text':'output_text')).map(item=>item.text??'').join('').trim()
    .replace(/^\x60{3}(json)?\s*|\s*\x60{3}$/g,'');
  if(!raw) throw new SearchError('Модель не вернула итоговый текст. Повторите запрос или выберите другую модель.');
  let payload:unknown;
  try {payload=JSON.parse(raw);}
  catch {throw new SearchError('Ответ не соответствует формату обновления рубрикатора: некорректный JSON.');}
  const parsed=rubricUpdateResult.safeParse(payload);
  if(!parsed.success) {
    const field=parsed.error.issues[0]?.path.join('.');
    throw new SearchError('Ответ не соответствует формату обновления рубрикатора'+(field?' (поле '+field+')':'')+'.');
  }
  const refs=new Set(context.references.map(reference=>reference.ref));
  if(parsed.data.changes.some(change=>change.references.some(ref=>!refs.has(ref))))
    throw new SearchError('В ответе указаны отсутствующие в задании внешние ориентиры. Повторите исследование.');
  return parsed.data;
}
