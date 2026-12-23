import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assessFitment, spellingCheck, type Evidence } from '../src/fitment/assessment.js';

const base:Evidence={id:'1',part_id:'a',source_id:'s1',make_key:'name:example',model_key:'name:delta',
  display_make:'Example',display_model:'Delta',model_year:2023,matched_vehicle:null,
  verdict:'fits',decision:'pending',details:{engine:'2.0',drive:'AWD'},note:'',reference_reason:null,
  protected:false,stale:false,conflict:false,page:'exact'};
const group=(...rows:Partial<Evidence>[])=>assessFitment(rows.map(r=>({...base,...r})),spellingCheck([]));

it('counts one annual link, independent evidence per configuration and no negative inference',()=>{
  const result=group({}, {id:'2',source_id:'s2',details:{drive:'AWD',engine:'2.0'}},
    {id:'3',source_id:'s3',details:{engine:'1.5'}},{id:'4',model_year:2024},{id:'5',part_id:'b'});
  assert.equal(result.length,3);
  assert.equal(result[0]!.outcome,'ready');
  assert.deepEqual(result[0]!.conditions,[
    {details:base.details,claims:['1','2'],sources:['s1','s2']},
    {details:{engine:'1.5'},claims:['3'],sources:['s3']}]);
  assert.deepEqual(result[1]!.conditions.map(b=>b.details),[base.details]);
  assert.equal(group({details:{}})[0]!.outcome,'ready');
});

it('keeps missing years and reference-only leads outside actionable annual pairs',()=>{
  assert.deepEqual(group({reference_reason:'missing_year',model_year:null},
    {model_year:2021,verdict:'uncertain',reference_reason:'unconfirmed'}),[]);
  assert.equal(group({verdict:'excluded'})[0]!.outcome,'no_positive');
  assert.equal(group({note:'Только с опцией'})[0]!.outcome,'check_notes');
});

it('requires one quality source for each set and never overrides another decision or exclusion',()=>{
  for(const flag of [{protected:true},{decision:'rejected'},{decision:'confirmed'},{stale:true},
    {conflict:true},{verdict:'excluded',note:'Отдельная заметка'},{verdict:'uncertain'},
    {details:{equipment:'https://internal.invalid'}},{page:'mismatch'}] as const)
    assert.equal(group({},flag)[0]!.outcome,'review',JSON.stringify(flag));
  for(const page of ['weak','missing'] as const) {
    assert.equal(group({page})[0]!.outcome,'review');
    assert.equal(group({},{page})[0]!.outcome,'ready');
    assert.equal(group({},{page,details:{engine:'2.5'}})[0]!.outcome,'review');
  }
});

it('flags proposed lookalikes on either side without merging models, makes or numeric indices',()=>{
  const suspect=spellingCheck([{scope:'name:example',key:'delta'},{scope:'name:example',key:'deltta'},
    {scope:'name:example',key:'cx5'},{scope:'name:example',key:'cx50'},{scope:'',key:'example'}]);
  assert.equal(suspect(base),true);
  assert.equal(suspect({...base,model_key:'name:deltta'}),true);
  assert.equal(suspect({...base,make_key:'name:another'}),false);
  assert.equal(suspect({...base,make_key:'id:a',model_key:'id:b'}),false);
  assert.equal(suspect({...base,model_key:'name:cx5',display_model:'CX-5'}),false);
  assert.equal(suspect({...base,model_key:'name:cx50',display_model:'CX-50'}),false);
  for(const display_model of ['Example Delta','Delta Hybrid','Delta / Gamma','Delta 2023','Delta 1.5 Turbo'])
    assert.equal(suspect({...base,model_key:'name:other',display_model}),true);
});
