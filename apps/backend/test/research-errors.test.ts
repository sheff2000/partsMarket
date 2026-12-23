import assert from 'node:assert/strict';
import { it } from 'node:test';
import { searchPart, SearchError } from '../src/enrichment/search.js';
import { conditions, researchClaim, saveLeads } from '../src/fitment/claims.js';
import { inputs } from '../src/mcp/contract.js';
import type pg from 'pg';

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

const url='https://example.org/catalog/01';
const source={url,source_name:'Catalog',original_name:'Filter',findings:'Применяемость',
  origin:'catalog',brand:'Example',number:'01'};
const vehicle={make:'Example',model:'Delta',year_from:'2022',year_to:'2023',verdict:'fits',
  engine:'2.0',generation:'',modification:'',market:'',body:'',trim:'',transmission:'',drive:'',
  production_from:'',production_to:'',equipment:'',note:'',source_url:url};
const guidance={basis:'Таблица по полному номеру. МКПП исключена.',checks:['trim','oe'],restriction:'no_manual'};
async function research(prompt_version:number,vehicles:object[]) {
  const input={brand:'Example',number:'01',block:'fitment',model:'gpt-5.4-mini',prompt_version} as const;
  let required:string[]=[];
  const {result}=await searchPart(input,'unused',async(_url,init)=>{
    const body=JSON.parse(String(init?.body));
    required=body.text.format.schema.properties.vehicles.items.required;
    return Response.json({status:'completed',output:[
      {type:'web_search_call',status:'completed',action:{url}},
      {type:'message',content:[{type:'output_text',text:JSON.stringify({vehicles,sources:[source],uncertainty:''})}]},
    ]});
  });
  assert.ok('vehicles' in result);
  return {required,result};
}

it('keeps the v8 vehicle contract and requires per-row guidance for v9',async()=>{
  const old=await research(8,[vehicle]);
  assert.deepEqual(old.result.vehicles,[vehicle]);
  const row={...vehicle,...guidance};
  const current=await research(9,[row]);
  assert.deepEqual(current.result.vehicles,[row]);
  for(const key of Object.keys(guidance)) {
    assert.ok(!old.required.includes(key));
    assert.ok(current.required.includes(key));
    await assert.rejects(research(9,[{...row,[key]:undefined}]),SearchError);
  }
  for(const invalid of [{checks:['VIN']},{restriction:'tow_hook'}])
    await assert.rejects(research(9,[{...row,...invalid}]),SearchError);
  const {result}=await research(9,[row,{...row,basis:' '},{...row,basis:'x'.repeat(601)},
    {...row,verdict:'excluded'},{...row,verdict:'uncertain'}]);
  assert.deepEqual(result.vehicles,[row]);
  assert.ok('fitment_incomplete' in result && result.fitment_incomplete);
});

it('requires model-year provenance in v10 and keeps gaps between explicitly listed years',async()=>{
  const row={...vehicle,...guidance,basis:'Таблица 2022–2023.'};
  assert.ok(!(await research(9,[row])).required.includes('year_basis'));
  await assert.rejects(research(10,[row]),SearchError);
  await assert.rejects(research(10,[{...row,year_basis:'estimated'}]),SearchError);
  const listed=(year:string)=>({...row,year_from:year,year_to:year,year_basis:'listed',basis:'Таблица '+year});
  const valid=[listed('2014'),listed('2015'),listed('2017'),{...row,year_basis:'range'}];
  const {required,result}=await research(10,valid);
  assert.ok(required.includes('year_basis'));
  assert.deepEqual(result.vehicles,valid);
  const invalid=await research(10,[...valid,{...row,year_basis:'listed',verdict:'excluded',restriction:''},
    {...row,year_basis:'range',year_from:''},{...listed('2016'),year_basis:'range'}]);
  assert.deepEqual(invalid.result.vehicles,valid);
  assert.ok('fitment_incomplete' in invalid.result && invalid.result.fitment_incomplete);
});

it('preserves separate reference periods and exclusions without generating model years',async()=>{
  const {source_url,...data}=vehicle;
  const reference={...data,basis:'Открытый период',year_basis:'open',year_to:''};
  const rows=[reference,{...reference,year_from:'2019'},
    {...data,year_basis:'indirect',verdict:'excluded',basis:'Явное исключение по поколению'},
    {...data,year_basis:'production',production_from:'2022-11',production_to:'2023-08'},
    {...data,year_basis:'range',basis:'Таблица 2022–2023'}]
    .map(item=>({...researchClaim.parse(item),source_url}));
  const calls:{sql:string;params:unknown[]}[]=[];
  const client={query:async(sql:string,params:unknown[])=>{
    calls.push({sql,params});
    return {rows:[{drafted:1,prior:[]}]};
  }} as unknown as pg.PoolClient;
  await saveLeads(client,{id:'run',part_id:'part',brand_id:'brand',brand:'Example',number:'01',started_by:'actor'},rows);
  for(const {sql} of calls.slice(0,4)) assert.match(sql,/LEFT JOIN LATERAL generate_series\(.*\) yr ON false/);
  assert.match(calls[4]!.sql,/generate_series\(.*\) yr ON true/);
  assert.notEqual(calls[0]!.params[10],calls[1]!.params[10]);
  assert.deepEqual(calls[2]!.params.slice(4,7),['2022','2023','excluded']);
  assert.deepEqual(calls[3]!.params[8],{engine:'2.0',production_from:'2022-11',production_to:'2023-08'});
  assert.deepEqual(calls[4]!.params[15],{basis:'Таблица 2022–2023',checks:[],year_basis:'range'});
});

it('accepts old and new MCP vehicles and keeps guidance outside conditions and proposal identity',async()=>{
  const draft={part_id:'00000000-0000-4000-8000-000000000001',brand:'Example',number:'01',
    part_revision:'1',brand_revision:'1',snapshot:'a'.repeat(64),block:'fitment',unknown:[],
    sources:[{...source,accessed_on:'2025-01-01'}]};
  const parse=(extra:object)=>inputs.save_research_draft.parse({...draft,vehicles:[{...vehicle,...extra}]});
  assert.throws(()=>parse({checks:['other']}));
  assert.throws(()=>parse({basis:'x'.repeat(601)}));
  assert.throws(()=>parse({year_basis:'guessed'}));
  const rows=[{},guidance,{checks:['body']},{basis:'Подтверждена АКПП, по МКПП нет данных.',restriction:'auto_only_evidence'},
    {year_basis:'range',basis:'Таблица 2022–2023'}]
    .map(extra=>{
      const {source_url,...fields}=parse(extra).vehicles![0]!;
      const row=researchClaim.parse(fields);
      assert.deepEqual(conditions(row),{engine:'2.0'});
      return {...row,source_url};
    });
  const {source_url,...base}=rows[0]!;
  assert.equal(researchClaim.safeParse({...base,restriction:'no_manual'}).success,false);
  const calls:{sql:string;params:unknown[]}[]=[];
  const client={query:async(sql:string,params:unknown[])=>{
    calls.push({sql,params});
    return {rows:[{drafted:1,prior:[]}]};
  }} as unknown as pg.PoolClient;
  await saveLeads(client,{...draft,id:'run',brand_id:'brand',started_by:'actor'},rows);
  assert.doesNotMatch(calls[0]!.sql,/updated_by,guidance/);
  assert.equal(new Set(calls.map(c=>c.params[10])).size,1);
  for(const call of calls) assert.deepEqual(call.params[8],{engine:'2.0'});
  assert.deepEqual(calls[1]!.params[15],guidance);
  assert.deepEqual(calls[2]!.params[15],{basis:'',checks:['body']});
  assert.deepEqual(calls[3]!.params[15],{basis:rows[3]!.basis,checks:[],restriction:'auto_only_evidence'});
  assert.deepEqual(calls[4]!.params[15],{basis:rows[4]!.basis,checks:[],year_basis:'range'});
});

it('does not silently discard changed guidance on overlapping years of one source',async()=>{
  const {source_url,...data}=vehicle;
  const row={source_url,...researchClaim.parse({...data,...guidance})};
  const run={id:'run',part_id:'part',brand_id:'brand',brand:'Example',number:'01',started_by:'actor'};
  async function repeat(same_run:boolean,old:object) {
    const client={query:async()=>({rows:[{drafted:0,prior:[{same_run,guidance:old}]}]})} as unknown as pg.PoolClient;
    return (await saveLeads(client,run,[row])).guidanceConflict;
  }
  assert.equal(await repeat(true,{...guidance,checks:['oe','trim']}),false);
  assert.equal(await repeat(true,{...guidance,basis:'Другая строка каталога'}),true);
  assert.equal(await repeat(false,{...guidance,basis:'Иная формулировка'}),false);
  for(const current of [true,false]) {
    assert.equal(await repeat(current,{...guidance,restriction:'auto_only_evidence'}),true);
    assert.equal(await repeat(current,{...guidance,checks:['trim']}),true);
    assert.equal(await repeat(current,{}),true);
  }
});
