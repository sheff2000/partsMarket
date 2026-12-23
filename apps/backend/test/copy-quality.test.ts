import assert from 'node:assert/strict';
import { it } from 'node:test';
import { copySafe, copyTranslationSafe } from '../src/content/copy-quality.js';
import { searchPart } from '../src/enrichment/search.js';

const russian={name:'Фильтр AB-001.01',aliases:['Фильтр 001'],short_description:'Размер 2.5 мм, давление <12 бар.',
  description:'Установлен в контуре охлаждения.\n\nСверьте VIN перед заказом.'};
const ukrainian={name:'Фільтр AB-001.01',aliases:['Фільтр'],short_description:'Розмір 2.5 мм, тиск <12 бар.',
  description:'Встановлений у контурі охолодження.\n\nЗвірте VIN перед замовленням.'};

it('allows structured descriptions, technical identifiers and numeric punctuation without source addresses',()=>{
  assert.equal(copySafe(russian),true);
  assert.equal(copySafe(ukrainian),true);
  const withEvidence={...russian,sources:[{url:'https://example.org/source/AB-001.01'}]};
  assert.equal(copySafe(withEvidence),true);
});

it('rejects external addresses and link markup in all public fields',()=>{
  assert.equal(copySafe({...russian,name:'См. www.example.com'}),false);
  assert.equal(copySafe({...russian,aliases:['example.ua']}),false);
  assert.equal(copySafe({...russian,short_description:'Каталог: h\u200bttps://example.org/page'}),false);
  for(const description of ['example.xyz','example.technology/manual','https://example.org','ftp://example.org',
    'https：／／example','ht\u200btps://example','[Сайт](example.org)','[Раздел](#section)',
    '<a href="https://example.org">Данные</a>','<strong>Описание</strong>',
    'Контакты: sale@example.org','авто.укр','## Описание','Строка\n\n## Описание','**Подбор**']) {
    assert.equal(copySafe({...russian,description}),false,description);
  }
});

it('preserves the technical identifiers and paragraphs of a translation',()=>{
  assert.equal(copyTranslationSafe(russian,ukrainian),true);
  assert.equal(copyTranslationSafe(russian,{...ukrainian,name:'Фільтр AB-1.01'}),false);
  assert.equal(copyTranslationSafe(russian,{...ukrainian,short_description:'Розмір 2.5 мм, тиск <15 бар.'}),false);
  assert.equal(copyTranslationSafe(russian,{...ukrainian,description:ukrainian.description.replace('\n\n',' ')}),false);
  assert.equal(copyTranslationSafe(russian,{...ukrainian,description:''}),false);
  assert.equal(copyTranslationSafe({...russian,description:''},{...ukrainian,description:''}),true);
});

function mockResult(output:object,web:boolean):typeof fetch {
  return async()=>Response.json({status:'completed',usage:{input_tokens:50,output_tokens:30},output:[
    ...(web?[{type:'web_search_call',status:'completed',action:{sources:[{url:'https://example.org/source'}]}}]:[]),
    {type:'message',content:[{type:'output_text',text:JSON.stringify(output)}]},
  ]});
}

it('keeps documented research identity and disallows links in the model copy',async()=>{
  const input={brand:'Example',number:'AB-001.01',block:'text' as const,model:'gpt-5.4-mini',prompt_version:14};
  const sources=[{url:'https://example.org/source',source_name:'Example',original_name:'Filter',findings:'AB-001.01 filter',
    brand:input.brand,number:input.number,origin:'catalog'}];
  const result={...russian,sources,uncertainty:''};
  const saved=await searchPart(input,'synthetic',mockResult(result,true));
  assert.ok('sources' in saved.result);
  assert.deepEqual(saved.result.sources,sources);
  await assert.rejects(searchPart(input,'synthetic',mockResult({...result,description:'Сайт example.org'},true)),/внешних ссылок/i);
});

it('checks the Russian text before dispatch and rejects changed values in the Ukrainian result',async()=>{
  const input={brand:'Example',number:'AB-001.01',block:'translation' as const,model:'gpt-5.4-mini',prompt_version:14};
  const response=mockResult(ukrainian,false);
  const valid=await searchPart(input,'synthetic',response,{original:russian});
  assert.deepEqual(valid.result,ukrainian);
  await assert.rejects(searchPart(input,'synthetic',mockResult({...ukrainian,name:'Фільтр AB-1.01'},false),{original:russian}),/Перевод должен сохранять/);
  const unreachable:typeof fetch=async()=>{assert.fail('An invalid source must not be sent to the provider.')};
  await assert.rejects(searchPart(input,'synthetic',unreachable,{original:{...russian,description:'https://example.org'}}),/внешних ссылок/i);
});
