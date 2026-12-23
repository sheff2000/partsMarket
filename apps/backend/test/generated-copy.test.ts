import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyForType, type LocalizedCopy } from '../src/content/generated.js';

test('generates both language versions for a closed set of known part types',()=>{
  const names=['Радиатор охлаждения двигателя','Радиатор охлаждения инвертора','Усилитель бампера переднего',
    'Крыло переднее','Облицовка бампера','Накладка переднего бампера'];
  for(const type of names) {
    const copy=copyForType(type);
    assert.ok(copy,type);
    for(const language of ['ru','uk'] as const) {
      const version:LocalizedCopy=copy[language];
      assert.ok(version.name && version.short_description.length>0);
      assert.ok([2,3].includes(version.description.split('\n\n').length));
      assert.ok(!version.description.includes(version.short_description));
      assert.match(version.description,/VIN\./);
      assert.doesNotMatch(version.description,/https?:|www\.|<[^>]+>\s*|\[[^\]]+\]\(/i);
      assert.doesNotMatch(version.description,/\b20\d{2}\b|\b\d+\s*(?:мм|см|л)\b/u);
    }
    assert.notEqual(copy.ru.description,copy.uk.description);
  }
  assert.equal(copyForType('Радиатор охлаждения неизвестного контура'),null);
  assert.equal(copyForType('__proto__'),null);
});

test('distinguishes cooling circuits and keeps specific buyer checks',()=>{
  const engine=copyForType('Радиатор охлаждения двигателя')!;
  const inverter=copyForType('Радиатор охлаждения инвертора')!;
  assert.match(engine.ru.description,/двигателя/);
  assert.doesNotMatch(engine.ru.description,/инвертор/);
  assert.match(inverter.ru.description,/инвертора/);
  assert.doesNotMatch(inverter.ru.description,/двигателя/);
  assert.match(copyForType('Крыло переднее')!.ru.description,/сторону установки/);
  assert.match(copyForType('Крыло переднее')!.uk.description,/бік встановлення/);
});
