import { z } from 'zod';
import { request as httpsRequest } from 'node:https';
import { canonical, SearchError } from '../../enrichment/search.js';
import { providerOf } from '../../enrichment/models.js';
import { secret, type ResearchOptions } from '../../enrichment/queue.js';
import { path, scope, section, snapshotPrompt, sameSite, type Section } from './contract.js';
import { compactPathTree, compactPathTreeGuide } from './compact-paths.js';

const output=z.strictObject({
  scope,complete:z.boolean(),coverage:z.string(),
  nodes:z.array(z.strictObject({path,ru_path:path,source_url:z.string()})),
});
const {$schema,...schema}=z.toJSONSchema(output);
const responseSchema=z.object({
  status:z.string().optional(),stop_reason:z.string().optional(),
  incomplete_details:z.object({reason:z.string()}).nullish(),
  output:z.array(z.object({type:z.string(),status:z.string().optional(),action:z.object({
    url:z.string().optional(),sources:z.array(z.object({url:z.string().optional()})).optional(),
  }).optional(),content:z.array(z.object({type:z.string(),text:z.string().optional(),annotations:z.array(z.object({
    type:z.string(),url:z.string().optional(),
  })).optional()})).optional()})).optional(),
  content:z.array(z.object({type:z.string(),text:z.string().optional(),content:z.unknown().optional()})).optional(),
});

const transportCodes:Record<string,string>={
  ENOTFOUND:'DNS',EAI_AGAIN:'DNS',ECONNREFUSED:'ECONNREFUSED',ECONNRESET:'ECONNRESET',
  EPIPE:'EPIPE',UND_ERR_SOCKET:'UND_ERR_SOCKET',ETIMEDOUT:'ETIMEDOUT',
  UND_ERR_CONNECT_TIMEOUT:'UND_ERR_CONNECT_TIMEOUT',UND_ERR_HEADERS_TIMEOUT:'UND_ERR_HEADERS_TIMEOUT',
  UND_ERR_BODY_TIMEOUT:'UND_ERR_BODY_TIMEOUT',CERT_HAS_EXPIRED:'CERT_HAS_EXPIRED',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  SELF_SIGNED_CERT_IN_CHAIN:'SELF_SIGNED_CERT_IN_CHAIN',
};

export function transportFailure(error:unknown,reading=false) {
  if(error instanceof Error && (error.name==='TimeoutError'||error.name==='AbortError'))
    return new SearchError('Истекло время ожидания ответа провайдера. Повторите для меньшей ветви или выберите другую модель.');
  if(reading && error instanceof SyntaxError)
    return new SearchError('Не удалось прочитать ответ провайдера: получен некорректный JSON. Повторите позже.');
  const details=error as {code?:unknown;cause?:{code?:unknown}} | null;
  const rawCode=details?.cause?.code??details?.code;
  const code=typeof rawCode==='string'&&Object.hasOwn(transportCodes,rawCode)?transportCodes[rawCode]:null;
  return new SearchError((reading?'Не удалось прочитать ответ провайдера':'Не удалось соединиться с провайдером')+
    (code?' ('+code+').':'.')+' Проверьте подключение и повторите запрос.');
}

export function httpFailure(status:number,webSearch=true) {
  const hint=status===401?'Проверьте ключ API.':status===403?'Проверьте права ключа и доступ к модели.':
    status===404?'Проверьте доступность выбранной модели.':status===429?'Проверьте квоту и баланс API.':
    status>=500?'Временная ошибка провайдера. Повторите позже.':webSearch?'Проверьте модель и доступ к веб-поиску.':'Проверьте выбранную модель и доступ к API.';
  return new SearchError('Провайдер отклонил запрос (HTTP '+status+'). '+hint);
}

type ProviderRequest={method:string;headers:Record<string,string>;signal:AbortSignal;body?:string;redirect:'error'};

// OpenAI's IPv4 route works when the automatic address-family selection times out.
// Connect directly once to avoid retrying a possibly billable POST.
export function requestOpenAi(url:string,options:ProviderRequest):Promise<Pick<Response,'ok'|'status'|'json'>> {
  return new Promise((resolve,reject)=>{
    const request=httpsRequest(url,{method:options.method,family:4,signal:options.signal,
      headers:{...options.headers,...(options.body!==undefined?{'Content-Length':Buffer.byteLength(options.body)}:{})},
    },response=>{
      const status=response.statusCode??0;
      const ok=status>=200&&status<300;
      response.on('error',reject);
      if(!ok) response.resume();
      resolve({ok,status,json:async()=>{
        response.setEncoding('utf8');
        let body='';
        for await(const chunk of response) body+=chunk;
        return JSON.parse(body);
      }});
    });
    request.on('error',reject);
    request.end(options.body);
  });
}

export async function researchSection(options:ResearchOptions,model:string,url:string,branch:string[],knownPaths:string[][]=[]):Promise<Section> {
  const key=await secret(options,model)?.read();
  if(!key) throw new SearchError('Для модели нет ключа.');
  const claude=providerOf(model)==='anthropic';
  const input=JSON.stringify({url,scope:branch,...(knownPaths.length?{known_tree:compactPathTree(knownPaths)}:{})});
  const instructions=snapshotPrompt+'\nВерни scope в точности из задания. До 250 путей. Для корня начни с верхних уровней. Для ветви сохраняй полный путь. При частичном охвате верни найденные пути с complete=false. complete=true допустимо только после полной повторной проверки области с перечислением всех наблюдавшихся путей; старые пути сохраняй в ответе, если они ещё существуют.'+
    (knownPaths.length?'\nknown_tree — выборка уже наблюдавшихся публичных путей. '+compactPathTreeGuide+' Ищи новые рубрики и недостающие подветви, не трать поиск на повтор без необходимости.':'');
  const body=claude?{
    model,max_tokens:12000,system:instructions+'\nВерни JSON по схеме: '+JSON.stringify(schema),
    messages:[{role:'user',content:input}],tools:[{type:'web_search_20250305',name:'web_search',max_uses:8}],
  }:{
    model,store:false,instructions,input,max_output_tokens:12000,
    tools:[{type:'web_search'}],tool_choice:'required',max_tool_calls:8,include:['web_search_call.action.sources'],
    text:{format:{type:'json_schema',name:'taxonomy_snapshot',strict:true,schema}},
  };
  const request=options.request??(claude?fetch:requestOpenAi);
  const response=await request(claude?'https://api.anthropic.com/v1/messages':'https://api.openai.com/v1/responses',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(210000),
    headers:{'Content-Type':'application/json',...(claude?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:'Bearer '+key})},
    body:JSON.stringify(body),
  }).catch((error:unknown)=>{throw transportFailure(error);});
  if(!response.ok) throw httpFailure(response.status);
  const envelope:unknown=await response.json().catch((error:unknown)=>{throw transportFailure(error,true);});
  const decoded=responseSchema.safeParse(envelope);
  if(!decoded.success) throw new SearchError('Неожиданный формат ответа провайдера.');
  const data=decoded.data,pages=new Set<string>();
  if(data.stop_reason==='max_tokens'||data.incomplete_details?.reason==='max_output_tokens')
    throw new SearchError('Модель достигла лимита длины ответа. Исследуйте меньшую ветвь или выберите другую модель.');
  if(data.stop_reason==='refusal') throw new SearchError('Модель отказалась выполнить исследование. Выберите другую модель.');
  const add=(value?:string)=>{const page=value&&canonical(value);if(page&&sameSite(page,url)) pages.add(page);};
  let raw='';
  if(claude) {
    if(data.stop_reason!=='end_turn') throw new SearchError('Провайдер вернул неполный ответ. Исследуйте ветвь отдельно.');
    const items=data.content??[];
    for(const item of items) if(item.type==='web_search_tool_result' && Array.isArray(item.content))
      for(const hit of item.content) if(hit?.type==='web_search_result'&&typeof hit.url==='string') add(hit.url);
    const last=items.map(item=>item.type).lastIndexOf('web_search_tool_result');
    raw=items.slice(last+1).filter(item=>item.type==='text').map(item=>item.text).join('').trim().replace(/^\x60{3}(json)?\s*|\s*\x60{3}$/g,'');
  } else {
    if(data.status!=='completed') throw new SearchError('Провайдер вернул неполный ответ. Исследуйте ветвь отдельно.');
    for(const item of data.output??[]) {
      if(item.type==='web_search_call'&&item.status==='completed') {
        add(item.action?.url);
        item.action?.sources?.forEach(source=>add(source.url));
      }
      if(item.type==='message') for(const content of item.content??[]) {
        if(content.type==='output_text') raw+=content.text??'';
        content.annotations?.forEach(annotation=>{if(annotation.type==='url_citation')add(annotation.url);});
      }
    }
  }
  if(!raw.trim()) throw new SearchError('Модель не вернула итоговый текст. Повторите запрос или выберите другую модель.');
  let payload:unknown;
  try {payload=JSON.parse(raw);}
  catch {throw new SearchError('Ответ не соответствует формату снимка: некорректный JSON. Повторите для меньшей ветви.');}
  const parsed=section.safeParse(payload);
  if(!parsed.success) {
    const field=parsed.error.issues[0]?.path.join('.');
    throw new SearchError('Ответ не соответствует формату снимка'+(field?' (поле '+field+')':'')+'. Повторите для меньшей ветви.');
  }
  const result:Section=parsed.data;
  if(JSON.stringify(result.scope)!==JSON.stringify(branch)) throw new SearchError('Провайдер изменил область исследования.');
  if(!pages.size) throw new SearchError('В ответе нет подтверждённой страницы выбранного сайта.');
  const verified=result.nodes.filter(node=>pages.has(node.source_url));
  if(verified.length!==result.nodes.length) {
    result.complete=false;
    result.coverage=(result.coverage.slice(0,1860)+' · Пропущено путей без подтверждённого URL: '+(result.nodes.length-verified.length)).slice(0,2000);
    result.nodes=verified;
  }
  return result;
}
