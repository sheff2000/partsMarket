import { it } from 'node:test';
import assert from 'node:assert/strict';
import { engineName, legacyTitleSupports, requiresEngineEvidence } from '../src/taxonomy/evidence.js';

it('accepts a distinct engine radiator on its own page without inferring another cooling function',()=>{
  for(const title of ['Engine radiator AB-0001','Radiator, engine cooling','Радиатор охлаждения двигателя','Радіатор охолодження двигуна'])
    assert.equal(legacyTitleSupports(engineName,title),true,title);
  for(const title of ['Cooling radiator','Inverter radiator','Engine radiator bracket','Intercooler / engine radiator','Радиатор охлаждения двигателя аналог'])
    assert.equal(legacyTitleSupports(engineName,title),false,title);
  assert.equal(requiresEngineEvidence('Радиатор охлаждения',engineName),true);
  assert.equal(requiresEngineEvidence('Радиатор системы охлаждения',engineName),true);
  assert.equal(requiresEngineEvidence(engineName,engineName),false);
});

it('distinguishes the part itself from a neighbouring component and supports explicit titles',()=>{
  assert.equal(legacyTitleSupports('Крыло переднее','Right front fender'),true);
  assert.equal(legacyTitleSupports('Крыло переднее','Front fender bracket'),false);
  assert.equal(legacyTitleSupports('Радиатор охлаждения инвертора','Inverter cooling radiator'),true);
  assert.equal(legacyTitleSupports('Усилитель бампера переднего','Front bumper reinforcement bar'),true);
  assert.equal(legacyTitleSupports('Усилитель бампера переднего','Front bumper reinforcement bracket'),false);
  assert.equal(legacyTitleSupports('Скоба (тест)','Скоба (тест)'),true);
});
