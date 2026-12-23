import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assessSpecifications, type Snapshot } from '../src/specifications/assessment.js';

const parameter={id:'height',name:'Высота',kind:'number',unit:'мм',options:[],common:true,
  recommended:false,related:false,identification:false,examples:[]};
const url='https://catalog.example/item';
const claim={parameter:'Высота',value:'42',unit:'мм',source_urls:[url],basis:'Таблица'};
const current={parameter_id:parameter.id,state:'known',value:'42',reviewed:false,stale:false,
  revision:'1',run_id:'first',urls:[url]};
const source={url,revision:'1',decision:'pending',stale:false,identity:'exact' as const};
const run:Snapshot={part_id:'part',part_revision:'1',brand_revision:'1',run_id:'first',batch_id:null,
  origin:'codex_mcp',status:'completed',dismissed:false,seen:false,stale:false,
  attributes:[claim],sources:[source],current:[current],prior_rejections:[]};
const assess=(changes:Partial<Snapshot>)=>assessSpecifications({...run,...changes},[parameter]).items[0]!;

it('counts one parameter across pages and separates legacy evidence from a mismatch',()=>{
  const other=url+'2';
  const pair={attributes:[claim,{...claim,source_urls:[other]}],
    sources:[source,{...source,url:other}],current:[{...current,urls:[other,url]}]};
  const result=assessSpecifications({...run,...pair},[parameter]);
  assert.equal(result.items.length,1);
  assert.equal(result.items[0]!.outcome,'exact');
  assert.equal(result.items[0]!.evidence.length,2);
  const legacy={...source,identity:'missing' as const};
  assert.equal(assess({sources:[legacy]}).outcome,'review');
  assert.equal(assess({origin:'api',sources:[legacy]}).outcome,'legacy');
  assert.equal(assess({origin:'api',sources:[{...source,identity:'mismatch'}]}).outcome,'review');
  assert.equal(assess({...pair,sources:[source]}).outcome,'review');
});

it('protects manual decisions even when the value and original run are unchanged',()=>{
  for(const change of [{current:[{...current,revision:'2'}]},{current:[{...current,run_id:null}]},
    {current:[{...current,state:'unknown',value:null}]},{current:[{...current,reviewed:true}]},
    {prior_rejections:[' высота ']},{dismissed:true},{seen:true},{sources:[{...source,decision:'rejected'}]}]) {
    assert.equal(assess(change).outcome,'protected');
    assert.equal(assess(change).would_enter_storefront,false);
  }
});

it('keeps incomplete evidence, changed versions, conditions and disagreements out of both scenarios',()=>{
  const cases:[Partial<Snapshot>,string][]=[
    [{stale:true},'identity_changed'],[{current:[{...current,stale:true}]},'stale_value'],
    [{sources:[{...source,stale:true}]},'stale_source'],[{sources:[]},'missing_source'],
    [{current:[{...current,urls:[]}]},'different_sources'],[{run_id:'again'},'different_run'],
    [{attributes:[claim,{...claim,condition:'EU'}]},'conditional'],
    [{attributes:[claim,{...claim,value:'43'}]},'conflict'],[{attributes:[{...claim,value:'42 В'}]},'format'],
    [{attributes:[{...claim,unit:'см'}]},'unit'],[{attributes:[{...claim,parameter:'Профиль'}]},'unknown_parameter'],
    [{attributes:[{...claim,value:'42.00'}]},'storefront_conflict'],
  ];
  for(const [changes,reason] of cases) {
    const result=assess(changes);
    assert.equal(result.outcome,'review',reason);
    assert.ok(result.reasons.includes(reason),reason);
    assert.equal(result.would_enter_storefront,false);
  }
  for(const status of ['running','failed']) assert.equal(assessSpecifications({...run,status},[parameter]).items.length,0);
  assert.equal(assessSpecifications({...run,attributes:[null]},[parameter]).status,'invalid');
});
