import { it } from 'node:test';
import assert from 'node:assert/strict';
import { assessSchemeRows,describeScheme, type SchemeRow, type ConfirmedScheme, type KnownPosition } from '../src/media/scheme-review.js';

function draft(id:string,patch:Partial<SchemeRow>={}):SchemeRow {
  return {id,part_id:'part-'+id,brand:'Test',number:id,revision:'1',kind:'diagram',
    caption:'Diagram',note:'',decision:'pending',rights:'unknown',has_file:true,position_id:null,stale:false,
    source_id:'src-'+id,url:'https://example.org/parts/'+id,source_revision:'1',current_revision:'1',
    source_hidden:false,source_name:'EPC',page_brand:'Test',page_number:id,page_origin:'catalog',
    page_findings:'Direct evidence',page_identity:'exact',
    run_id:'run-'+id,run_current:true,run_dismissed:false,metadata_matches:true,
    group_name:'Cooling',group_key:'cooling',title:'Radiator mounting',code:'01A',configuration:'Engine X',callout:'03A',
    ...patch};
}
const diagram:ConfirmedScheme={id:'diagram',group_name:'Cooling',group_key:'cooling',
  title:'Radiator mounting',origin:'https://example.org',code:'01A',configuration:'Engine X'};
const position:KnownPosition={id:'position',diagram_id:diagram.id,callout:'03A',part_id:'other',brand:'Test',number:'007'};

it('uses the exact persisted diagram key and preserves callouts as strings',()=>{
  const rows=[draft('a'),draft('b',{callout:'3A'}),draft('c',{configuration:'Engine Y'}),
    draft('d',{url:'https://different.example.org/parts/d'}),draft('e',{title:'radiator mounting'})];
  const result=assessSchemeRows(rows,[diagram],[position,position],rows.length);
  assert.equal(result.groups.length,4);
  const matched=result.groups.find(group=>group.diagram_id===diagram.id)!;
  assert.equal(matched.positions.length,2);
  const first=matched.positions.find(pos=>pos.callout==='03A')!;
  assert.deepEqual(first.item_ids,['a']);
  assert.deepEqual(first.confirmed_parts,[{part_id:'other',brand:'Test',number:'007'}]);
  assert.deepEqual(matched.positions.find(pos=>pos.callout==='3A')!.confirmed_parts,[]);
  assert.deepEqual(result.items[0]!.match,{diagram_id:diagram.id,position_id:position.id});
  assert.deepEqual(result.items[1]!.match,{diagram_id:diagram.id,position_id:null});
  assert.equal(result.items[2]!.match,null);
  assert.equal(result.items[3]!.match,null);
  assert.equal(result.items[4]!.match,null);
});

it('uses only the exact source page when code or configuration is missing',()=>{
  const rows=[draft('a',{code:''}),draft('b',{code:''}),
    draft('c',{code:'',url:'https://example.org/parts/a'}),draft('d',{configuration:''}),
    draft('e',{configuration:'',url:'https://example.org/parts/a'}),
    draft('f',{url:null}),draft('g',{url:null})];
  const oldPage={...diagram,id:'page',origin:rows[0]!.url!,code:''};
  const result=assessSchemeRows(rows,[diagram,oldPage],[],rows.length);
  assert.equal(result.groups.length,6);
  assert.deepEqual(result.groups.find(group=>group.diagram_id==='page')!.item_ids,['a','c']);
  assert.equal(result.items.find(item=>item.id==='b')!.match,null);
  assert.equal(result.items.find(item=>item.id==='d')!.match,null);
  assert.equal(result.items.find(item=>item.id==='f')!.scheme.origin,'upload:f');
  assert.equal(result.items.find(item=>item.id==='g')!.scheme.origin,'upload:g');
  assert.equal(describeScheme(rows[0]!).full_key,false);
});

it('does not present stale, rejected, hidden or edited proposals as position candidates',()=>{
  const rows=[draft('a'),draft('stale',{stale:true}),draft('rejected',{decision:'rejected'}),
    draft('reference',{decision:'reference'}),draft('hidden',{source_hidden:true}),
    draft('dismissed',{run_dismissed:true}),draft('edited',{metadata_matches:false,revision:'2'}),
    draft('legacy',{page_identity:'missing'}),draft('bad_article',{page_identity:'mismatch'}),
    draft('no_file',{has_file:false}),draft('partial',{callout:''}),
    draft('manual',{run_id:null,run_current:false,metadata_matches:false,page_identity:'missing'}),
    draft('confirmed',{decision:'exact',position_id:position.id,revision:'4',source_hidden:true})];
  const result=assessSchemeRows(rows,[diagram],[position],rows.length);
  const statuses=Object.fromEntries(result.items.map(item=>[item.id,item.status]));
  assert.deepEqual(statuses,{a:'candidate',stale:'protected',rejected:'protected',reference:'protected',hidden:'protected',
    dismissed:'protected',edited:'review',legacy:'review',bad_article:'review',no_file:'candidate',
    partial:'review',manual:'review',confirmed:'confirmed'});
  assert.equal(result.summary.confirmed,1);
  assert.equal(result.summary.candidates,2);
  assert.deepEqual(result.items.find(i=>i.id==='no_file')!.reasons,['no_file']);
  assert.equal(result.summary.without_file,1);
  assert.equal(result.summary.complete,rows.length-1);
  assert.deepEqual(result.groups[0]!.item_ids,['a','edited','legacy','no_file','manual','confirmed']);
  assert.equal(result.items[0]!.decision,'pending');
  assert.equal(result.items[0]!.rights,'unknown');
  assert.equal(rows[0]!.position_id,null);
});

it('includes authoritative positions outside the selected parts and detects inconsistent associations',()=>{
  const rows=[draft('existing',{decision:'exact',position_id:'other-position'}),
    draft('valid',{decision:'exact',position_id:position.id})];
  const positions=[position,{...position,id:'neighbor',callout:'07',number:'999',part_id:'neighbor'},
    {...position,id:'unassigned',callout:'08',part_id:null,number:null,brand:null}];
  const result=assessSchemeRows(rows,[diagram],positions,rows.length);
  assert.ok(result.items[0]!.reasons.includes('position_changed'));
  assert.equal(result.items[0]!.status,'review');
  assert.equal(result.items[1]!.status,'confirmed');
  assert.deepEqual(result.groups[0]!.positions.find(pos=>pos.callout==='07')!.confirmed_parts,
    [{part_id:'neighbor',brand:'Test',number:'999'}]);
  assert.ok(!result.groups[0]!.positions.some(pos=>pos.callout==='08'));
});
