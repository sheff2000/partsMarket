import { z } from 'zod';
import { canonical, SearchError } from '../../enrichment/search.js';
import { providerOf } from '../../enrichment/models.js';
import { secret, type ResearchOptions } from '../../enrichment/queue.js';
import { path, scope, section, snapshotPrompt, sameSite, type Section } from './contract.js';

const output=z.strictObject({
  scope,complete:z.boolean(),coverage:z.string(),
  nodes:z.array(z.strictObject({path,ru_path:path,source_url:z.string()})),
});
const {$schema,...schema}=z.toJSONSchema(output);
const responseSchema=z.object({
  status:z.string().optional(),stop_reason:z.string().optional(),
  output:z.array(z.object({type:z.string(),status:z.string().optional(),action:z.object({
    url:z.string().optional(),sources:z.array(z.object({url:z.string().optional()})).optional(),
  }).optional(),content:z.array(z.object({type:z.string(),text:z.string().optional(),annotations:z.array(z.object({
    type:z.string(),url:z.string().optional(),
  })).optional()})).optional()})).optional(),
  content:z.array(z.object({type:z.string(),text:z.string().optional(),content:z.unknown().optional()})).optional(),
});

export async function researchSection(options:ResearchOptions,model:string,url:string,branch:string[],knownPaths:string[][]=[]):Promise<Section> {
  const key=await secret(options,model)?.read();
  if(!key) throw new SearchError('Для модели нет ключа.');
  const claude=providerOf(model)==='anthropic';
  const input=JSON.stringify({url,scope:branch,...(knownPaths.length?{known_paths:knownPaths}:{})});
  const instructions=snapshotPrompt+'\nВерни scope в точности из задания. До 250 путей. Для корня начни с верхних уровней. Для ветви сохраняй полный путь. known_paths — выборка уже наблюдавшихся публичных путей. Ищи новые рубрики и недостающие подветви, не трать поиск на повтор без необходимости. При частичном охвате верни найденные пути с complete=false. complete=true допустимо только после полной повторной проверки области с перечислением всех наблюдавшихся путей; старые пути сохраняй в ответе, если они ещё существуют.';
  const body=claude?{
    model,max_tokens:12000,system:instructions+'\nВерни JSON по схеме: '+JSON.stringify(schema),
    messages:[{role:'user',content:input}],tools:[{type:'web_search_20250305',name:'web_search',max_uses:8}],
  }:{
    model,store:false,instructions,input,max_output_tokens:12000,
    tools:[{type:'web_search'}],tool_choice:'required',max_tool_calls:8,include:['web_search_call.action.sources'],
    text:{format:{type:'json_schema',name:'taxonomy_snapshot',strict:true,schema}},
  };
  const response=await (options.request??fetch)(claude?'https://api.anthropic.com/v1/messages':'https://api.openai.com/v1/responses',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(210000),
    headers:{'Content-Type':'application/json',...(claude?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:'Bearer '+key})},
    body:JSON.stringify(body),
  });
  if(!response.ok) throw new SearchError('Провайдер отклонил запрос (HTTP '+response.status+').');
  const decoded=responseSchema.safeParse(await response.json());
  if(!decoded.success) throw new SearchError('Неожиданный формат ответа провайдера.');
  const data=decoded.data,pages=new Set<string>();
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
  let result:Section;
  try { result=section.parse(JSON.parse(raw)); }
  catch { throw new SearchError('Ответ не соответствует формату снимка. Повторите для меньшей ветви.'); }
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
