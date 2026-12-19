import assert from 'node:assert/strict';
import {it} from 'node:test';
import {canonicalAttributes,searchVocabulary} from '../src/specifications/vocabulary.js';

it('standardizes labels and equivalent values without copying evidence or merging different meanings',()=>{
  const field={id:'private',name:'Цвет',kind:'text',unit:'',options:[],common:true,identification:false,
    recommended:false,related:true,examples:['Чёрный матовый']};
  const fields=[field,{...field,name:'Сторона',kind:'choice',options:['Левая','Правая'],examples:[]},
    {...field,name:'Масса нетто',kind:'number',unit:'кг',examples:[]}];
  const row=(parameter:string,value:string,unit='')=>({parameter,value,unit,source_urls:['https://example.org/a']});
  assert.deepEqual(canonicalAttributes(fields,[row('Цвет детали','черный  матовый'),row('Цвет','Чёрный'),
    row('Сторона установки','Left'),row('Вес нетто','01,20','kg'),row('Вес нетто','1200','г'),row('Вес','4','кг')]),
    [row('Цвет','Чёрный матовый'),row('Цвет','Чёрный'),row('Сторона','Левая'),row('Масса нетто','1.2','кг'),
      row('Масса нетто','1200','г'),row('Вес','4','кг')]);
  const context=searchVocabulary(Array(500).fill(field));
  assert.ok(context.partial && JSON.stringify(context).length<14100);
  assert.ok(!JSON.stringify(context).includes('private'));
  assert.deepEqual(context.fields[0]?.examples,field.examples);
});
