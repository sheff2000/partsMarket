import assert from 'node:assert/strict';
import { it } from 'node:test';
import { searchPart, SearchError } from '../src/enrichment/search.js';
import { conditions, researchClaim, saveLeads } from '../src/fitment/claims.js';
import { normalizeRelationGuidance, researchRelation, saveRelations } from '../src/relations/claims.js';
import { inputs } from '../src/mcp/contract.js';
import { contextFor,matchDraft } from '../src/enrichment/drafts.js';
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

it('requires direct classification evidence in v11 and preserves proposals with uncertain references',async()=>{
  const taxonomy={types:[],category_paths:[],draft_types:['Фильтр'],draft_paths:[['Двигатель','Фильтры']],partial:false};
  const proposal={part_type:'Фильтр',category_paths:[['Двигатель','Фильтры']],changes:[],uncertainty:''};
  const evidence={basis:'По этому номеру указан фильтр.',source_url:url,certainty:'confirmed'};
  const {brand,number,origin,...oldSource}=source;
  async function classify(prompt_version:number,classification:object,sources:object[]) {
    const input={brand:'Example',number:'01',block:'classification',model:'gpt-5.4-mini',prompt_version} as const;
    let schema: {required:string[];properties:{sources:{items:{required:string[]}}}}|undefined;
    const {result}=await searchPart(input,'unused',async(_url,init)=>{
      const body=JSON.parse(String(init?.body));
      schema=body.text.format.schema;
      assert.deepEqual(JSON.parse(body.input).taxonomy,taxonomy);
      return Response.json({status:'completed',output:[
        {type:'web_search_call',status:'completed',action:{url}},
        {type:'message',content:[{type:'output_text',text:JSON.stringify({...classification,sources})}]},
      ]});
    },{taxonomy});
    assert.ok(schema);
    assert.ok('part_type' in result);
    return {schema,result};
  }
  const old=await classify(4,proposal,[oldSource]);
  assert.ok(!old.schema.required.includes('certainty'));
  const current=await classify(11,{...proposal,...evidence,source_url:url+'#position'},[source]);
  assert.ok(current.schema.required.includes('basis'));
  assert.ok(current.schema.properties.sources.items.required.includes('origin'));
  assert.deepEqual(current.result,{...proposal,...evidence,sources:[source]});
  for(const extra of [{source_url:'https://invented.example/'},{basis:''},{basis:'x'.repeat(601)}]) {
    const answer=await classify(11,{...proposal,...evidence,...extra},[source]);
    assert.ok('certainty' in answer.result && answer.result.certainty==='uncertain');
  }
  const unknown=await classify(11,{...proposal,basis:'',source_url:'',certainty:'uncertain'},[source]);
  assert.ok('certainty' in unknown.result && unknown.result.certainty==='uncertain');
  await assert.rejects(classify(11,proposal,[source]),SearchError);
  await assert.rejects(classify(11,{...proposal,...evidence},[oldSource]),SearchError);
});

const related={kind:'original',brand:'OE Example',number:'000-03',name:'Фильтр',conditions:'',
  quantity:'',reason:'Оба точных номера сопоставлены в таблице OE',source_url:url};
const relationGuidance={certainty:'confirmed',basis_kind:'oe_cross'};
async function relationsResearch(prompt_version:number,relations:object[],sources:object[]) {
  const input={brand:'Example',number:'01',block:'relations',model:'gpt-5.4-mini',prompt_version} as const;
  let schema:{properties:{relations:{items:{required:string[]}};sources:{items:{required:string[]}}}}|undefined;
  let instructions='';
  const {result}=await searchPart(input,'unused',async(_url,init)=>{
    const body=JSON.parse(String(init?.body));
    schema=body.text.format.schema;
    instructions=body.instructions;
    return Response.json({status:'completed',output:[
      {type:'web_search_call',status:'completed',action:{url}},
      {type:'message',content:[{type:'output_text',text:JSON.stringify({relations,sources,uncertainty:''})}]},
    ]});
  });
  assert.ok(schema);
  assert.ok('relations' in result);
  return {schema,instructions,result};
}

it('preserves v4 relation research and requires direct page identity and role evidence in v12',async()=>{
  const {brand,number,origin,...oldSource}=source;
  const old=await relationsResearch(4,[related],[oldSource]);
  assert.deepEqual(old.result.relations,[related]);
  const row={...related,...relationGuidance};
  const current=await relationsResearch(12,[row],[source]);
  assert.deepEqual(current.result,{relations:[row],sources:[source],uncertainty:''});
  assert.match(current.instructions,/Из совпадения двух позиций на схеме следует только same_assembly/);
  for(const key of ['certainty','basis_kind']) {
    assert.ok(!old.schema.properties.relations.items.required.includes(key));
    assert.ok(current.schema.properties.relations.items.required.includes(key));
    await assert.rejects(relationsResearch(12,[{...row,[key]:undefined}],[source]),SearchError);
  }
  for(const key of ['brand','number','origin']) assert.ok(current.schema.properties.sources.items.required.includes(key));
  await assert.rejects(relationsResearch(12,[row],[oldSource]),SearchError);
  await assert.rejects(relationsResearch(12,[{...row,basis_kind:'similar_number'}],[source]),SearchError);
});

it('requires a separate documented scope on API prompt 16 and preserves the actual conditions',async()=>{
  const scope={model:'Example Model',year:'2021',configuration:'EX 5AT',market:'Europe',catalog_code:'010AB01'};
  const row={...related,...relationGuidance,scope,conditions:'Сверить диаметр'};
  const result=await relationsResearch(16,[row],[source]);
  assert.deepEqual(result.result.relations,[row]);
  assert.ok(result.schema.properties.relations.items.required.includes('scope'));
  assert.match(result.instructions,/Контекст схемы не доказывает исключение других исполнений/);
  await assert.rejects(relationsResearch(16,[{...row,scope:undefined}],[source]),SearchError);
  await assert.rejects(relationsResearch(16,[{...row,scope:{model:'Example Model'}}],[source]),SearchError);
  const older=await relationsResearch(12,[{...related,...relationGuidance}],[source]);
  assert.ok(!older.schema.properties.relations.items.required.includes('scope'));
});

it('downgrades unsupported relation roles and keeps evidence for review when direct identity is absent',async()=>{
  const row={...related,...relationGuidance};
  const wrong={...row,kind:'required_with',basis_kind:'same_scheme'};
  const {result}=await relationsResearch(12,[row,wrong,{...row,number:''},
    {...row,source_url:'https://invented.example/'}],[source]);
  assert.deepEqual(result.relations,[row,{...wrong,certainty:'uncertain'}]);
  assert.ok('relations_incomplete' in result && result.relations_incomplete);
  for(const page of [{...source,brand:''},{...source,number:''}]) {
    const reviewed=await relationsResearch(12,[row],[page]);
    assert.deepEqual(reviewed.result.relations,[{...row,certainty:'uncertain'}]);
  }
});

it('accepts old and guided MCP relations and leaves previous decisions and proposal keys intact on replay',async()=>{
  const draft={part_id:'00000000-0000-4000-8000-000000000001',brand:'Example',number:'01',
    part_revision:'1',brand_revision:'1',snapshot:'a'.repeat(64),block:'relations',unknown:[],
    sources:[{...source,accessed_on:'2025-01-01'}]};
  const parse=(extra:object)=>inputs.save_research_draft.parse({...draft,relations:[{...related,...extra}]}).relations![0]!;
  assert.throws(()=>parse({basis_kind:'same_part_type'}));
  assert.throws(()=>parse({certainty:'likely'}));
  const rows=[{},relationGuidance,{certainty:'confirmed'},{basis_kind:'oe_cross'},
    {certainty:'confirmed',basis_kind:'same_scheme'}].map(extra=>{
      const {source_url,...fields}=parse(extra);
      return {...normalizeRelationGuidance(researchRelation.parse(fields)),source_url};
    });
  const calls:{sql:string;params:unknown[]}[]=[];
  const client={query:async(sql:string,params:unknown[])=>{
    calls.push({sql,params});
    return {rows:[{drafted:1,prior:[]}]};
  }} as unknown as pg.PoolClient;
  const run={...draft,id:'run',brand_id:'brand',started_by:'actor'};
  assert.deepEqual(await saveRelations(client,run,rows),{drafted:rows.length,guidanceConflict:false});
  assert.doesNotMatch(calls[0]!.sql,/updated_by,guidance/);
  assert.equal(new Set(calls.map(c=>c.params[3])).size,1);
  for(const call of calls) assert.deepEqual(call.params.slice(8,10),['',related.reason]);
  assert.deepEqual(calls.map(c=>c.params[15]),[undefined,relationGuidance,
    {certainty:'uncertain',basis_kind:'unknown'},{certainty:'uncertain',basis_kind:'oe_cross'},
    {certainty:'uncertain',basis_kind:'same_scheme'}]);
  const scope={model:'Example Model',year:'2021',configuration:'EX 5AT',market:'Europe',catalog_code:'010AB01'};
  const scoped=[scope,{...scope,year:'2022'}].map(scope=>parse({...relationGuidance,scope}));
  assert.equal(scoped[0]!.scope?.catalog_code,'010AB01');
  assert.throws(()=>parse({...relationGuidance,scope:{model:'Example Model'}}));
  await saveRelations(client,run,scoped);
  assert.notEqual(calls.at(-2)!.params[3],calls.at(-1)!.params[3]);
  assert.notEqual(calls[0]!.params[3],calls.at(-2)!.params[3]);
  assert.deepEqual(calls.at(-2)!.params[15],{...relationGuidance,scope});
  for(const [row,prior,guidanceConflict] of [
    [rows[1]!,relationGuidance,false], [rows[1]!,{},true],
    [rows[1]!,{certainty:'uncertain',basis_kind:'oe_cross'},true], [rows[0]!,relationGuidance,false],
  ] as const) {
    const replay={query:async()=>({rows:[{drafted:0,prior:[prior]}]})} as unknown as pg.PoolClient;
    assert.deepEqual(await saveRelations(replay,run,[row]),{drafted:0,guidanceConflict});
  }
});

it('provides bounded draft terms and pins current names and revisions while retaining new evidence',()=>{
  const dict={nodes:[{id:'root',names:['Двигатель'],revision:'3'},
    {id:'leaf',names:['Двигатель','Фильтры'],revision:'7'}],
    types:[{id:'type',name:'Масляный фильтр',revision:'5',paths:[['Двигатель','Фильтры']]}]};
  const context=contextFor(dict,'Фильтр',{
    types:['масляный фильтр','Новый фильтр','новый фильтр'],
    paths:[['Двигатель','Фильтры'],['Двигатель','Другие фильтры'],['двигатель','другие фильтры']],
  });
  assert.deepEqual(context.draft_types,['Новый фильтр']);
  assert.deepEqual(context.draft_paths,[['Двигатель','Другие фильтры']]);
  const fields={basis:'Фильтр в каталоге.',source_url:url,certainty:'confirmed'};
  const exact=matchDraft(dict,{part_type:'масляный фильтр',category_paths:[
    ['двигатель','фильтры'],['Двигатель','Фильтры']],...fields});
  assert.deepEqual(exact.type_anchor,{id:'type',name:'Масляный фильтр',revision:'5'});
  assert.deepEqual(exact.anchors,[dict.nodes[1]]);
  assert.deepEqual(exact.category_paths,[['Двигатель','Фильтры']]);
  assert.equal(exact.basis,fields.basis);
  assert.equal(exact.certainty,fields.certainty);
  const distinct=matchDraft(dict,{part_type:'Масляный  фильтр',category_paths:[['Двигатель','Новая']]});
  assert.equal(distinct.type_anchor,null);
  assert.deepEqual(distinct.anchors,[dict.nodes[0]]);
});

it('keeps old MCP classification clients working and accepts direct evidence fields',()=>{
  const input={part_id:'00000000-0000-4000-8000-000000000001',brand:'Example',number:'01',
    part_revision:'1',brand_revision:'1',snapshot:'a'.repeat(64),block:'classification',unknown:[],
    sources:[{...source,accessed_on:'2025-01-01'}]};
  const proposal={part_type:'Фильтр',category_paths:[['Двигатель','Фильтры']]};
  const parse=(extra:object)=>inputs.save_research_draft.parse({...input,classification:{...proposal,...extra}}).classification;
  assert.deepEqual(parse({}),proposal);
  const direct={basis:'Фильтр',source_url:url,certainty:'confirmed'};
  assert.deepEqual(parse(direct),{...proposal,...direct});
  assert.deepEqual(parse({basis:'',source_url:'',certainty:'uncertain'}),{...proposal,basis:'',source_url:'',certainty:'uncertain'});
  assert.throws(()=>parse({certainty:'guessed'}));
  assert.throws(()=>parse({basis:'x'.repeat(601)}));
});
