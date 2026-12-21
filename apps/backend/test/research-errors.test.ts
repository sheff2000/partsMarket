import assert from 'node:assert/strict';
import { it } from 'node:test';
import { searchPart, SearchError } from '../src/enrichment/search.js';

it('explains provider and structured output failures without returning response bodies or credentials',async()=>{
  const input={brand:'Example',number:'01',block:'specifications',model:'claude-haiku-5-5',prompt_version:3} as const;
  const check=async(request:typeof fetch,pattern:RegExp)=>assert.rejects(searchPart(input,'secret',request),error=>{
    assert.ok(error instanceof SearchError);
    assert.match(error.message,pattern);
    assert.doesNotMatch(error.message,/secret/);
    return true;
  });
  await check(async()=>{throw new TypeError('secret');},/соединиться/);
  await check(async()=>Response.json({stop_reason:'max_tokens'}),/лимита длины/);
  await check(async()=>new Response('secret'),/прочитать/);
  const response=(text:string)=>async()=>Response.json({stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1},
    content:[{type:'text',text}]});
  await check(response('secret'),/JSON/);
  await check(response('{"sources":[],"uncertainty":"","attributes":"secret"}'),/поле attributes/);
});

it('sends the same fitment vocabulary to Claude and still requires web evidence',async()=>{
  const input={brand:'Example',number:'01',block:'fitment',model:'claude-haiku-5-5',prompt_version:7} as const;
  const vehicle_vocabulary={models:[{make:'Honda',model:'Accord',model_aliases:['ACCORD']}],partial:true};
  let sent;
  const request:typeof fetch=async(_url,init)=>{
    const body=JSON.parse(String(init?.body));
    sent=JSON.parse(body.messages[0].content).vehicle_vocabulary;
    return Response.json({stop_reason:'end_turn',usage:{input_tokens:1,output_tokens:1},content:[
      {type:'text',text:JSON.stringify({sources:[],vehicles:[],uncertainty:''})},
    ]});
  };
  await assert.rejects(searchPart(input,'secret',request,{vehicle_vocabulary}),/Нет подтверждения веб-поиска/);
  assert.deepEqual(sent,vehicle_vocabulary);
});
