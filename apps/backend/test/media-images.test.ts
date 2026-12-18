import assert from 'node:assert/strict';
import {it} from 'node:test';
import {imageLinks,publicAddress,loadPublic} from '../src/media/remote.js';

it('restricts external image retrieval to public addresses and ordinary web ports',async()=>{
  for(const address of ['0.0.0.0','127.0.0.1','10.0.2.4','172.16.1.1','192.168.1.1','169.254.169.254',
    '100.64.0.1','::1','fe80::1','fc00::1','::ffff:127.0.0.1','2001:db8::1']) assert.equal(publicAddress(address),false,address);
  assert.equal(publicAddress('8.8.8.8'),true);
  for(const link of ['http://127.1/','http://[::1]/','file:///test','https://example.org:9443','https://x:y@example.org'])
    await assert.rejects(loadPublic(link,AbortSignal.timeout(1000)),/address/);
});

it('ranks full part numbers, handles responsive and deferred photos and excludes logos',()=>{
  const links=imageLinks('<img src="/header_logo.png"><img src="sm.png" data-src="../A-01-B.jpg?a=3&amp;b=1">'+
    '<meta property="og:image" content="//cdn.example/cover.png"><source srcset="view.jpg 800w, view2.jpg 1200w">'+
    '<img src="data:image/svg+xml,xxx">','https://example.org/path/part','A01B');
  assert.equal(links[0],'https://example.org/A-01-B.jpg?a=3&b=1');
  assert.ok(links.includes('https://cdn.example/cover.png') && links.includes('https://example.org/path/view2.jpg'));
  assert.equal(links.length,5);
});

import {proposal} from '../src/enrichment/location.js';
it('suppresses uncertain, mismatched and out-of-range diagram locations',()=>{
  const row={width:500,height:400,callout:'A01'};
  const result={found:true,label:'A01',reason:'',certainty:'medium' as const,left:10,right:500,top:70,bottom:600};
  assert.ok(proposal(result,row).region);
  for(const change of [{found:false},{label:'A1'},{certainty:'low' as const},{left:-1},{right:1001},{top:700},{bottom:71}])
    assert.equal(proposal({...result,...change},row).region,null);
});
