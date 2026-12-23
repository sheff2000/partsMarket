import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderTypeTemplate, templateFormatError, type LocalizedCopy } from '../src/content/template-copy.js';
import { radiatorTemplate, wingTemplate } from './type-template-fixture.js';

test('renders approved structured bilingual type templates with buyer checks',()=>{
  for(const template of [radiatorTemplate,wingTemplate]) {
    assert.equal(templateFormatError(template,true),null);
    const copy=renderTypeTemplate(template);
    for(const language of ['ru','uk'] as const) {
      const version:LocalizedCopy=copy[language];
      assert.ok(version.name && version.short_description.length>0);
      assert.equal(version.description.split('\n\n').length,template[language].features?3:2);
      assert.ok(!version.description.includes(version.short_description));
      assert.match(version.description,/VIN\./);
      assert.doesNotMatch(version.description,/https?:|www\.|<[^>]+>\s*|\[[^\]]+\]\(/i);
    }
    assert.notEqual(copy.ru.description,copy.uk.description);
  }
  assert.match(renderTypeTemplate(wingTemplate).ru.description,/сторону установки/);
  assert.match(renderTypeTemplate(wingTemplate).uk.description,/бік встановлення/);
});

test('templates may omit additional checks but require aligned complete approved languages',()=>{
  const minimal=structuredClone(radiatorTemplate);
  minimal.ru.checks=minimal.uk.checks='';
  assert.equal(templateFormatError(minimal,true),null);
  assert.match(renderTypeTemplate(minimal).ru.description,/Перед заказом\nСверьте полный артикул/);
  assert.match(renderTypeTemplate(minimal).uk.description,/Перед замовленням\nЗвірте повний артикул/);
  const asymmetric=structuredClone(minimal);
  asymmetric.ru.features='Дополнительное указание.';
  assert.equal(templateFormatError(asymmetric,false),null);
  assert.ok(templateFormatError(asymmetric,true));
  const unsafe=structuredClone(minimal);
  unsafe.uk.purpose='https://example.org';
  assert.ok(templateFormatError(unsafe,false));
  assert.ok(templateFormatError(unsafe,true));
});
