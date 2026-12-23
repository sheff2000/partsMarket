import assert from 'node:assert/strict';
import { it } from 'node:test';
import { evidenceOfRole, mentionsNumber, relationCopy } from '../src/relations/evidence.js';

it('keeps zeros, variants and boundaries when reading the related article',()=>{
  assert.equal(mentionsNumber('Supersedes AB-001.', 'AB-001'),true);
  assert.equal(mentionsNumber('AB-01', 'AB-001'),false);
  assert.equal(mentionsNumber('AB-001-2', 'AB-001'),false);
  assert.equal(mentionsNumber('X/AB-001', 'AB-001'),false);
  assert.equal(mentionsNumber('Number: AB-001,', 'AB-001'),true);
});

it('requires the source findings to anchor a relation and sends unresolved restrictions to review',()=>{
  const input={kind:'original',reason:'OEM number AB-001',findings:'OEM number AB-001',
    target_number:'AB-001',source_origin:'catalog',sameBrand:false,guidance:{certainty:'confirmed',basis_kind:'oe_cross'}};
  assert.equal(evidenceOfRole(input),true);
  assert.equal(evidenceOfRole({...input,findings:'Catalog page'}),false);
  assert.equal(evidenceOfRole({...input,reason:'AB-001 не является оригиналом'}),false);
  assert.equal(evidenceOfRole({...input,guidance:{},reason:'Cross reference AB-001',findings:'Cross reference AB-001'}),false);
  assert.equal(evidenceOfRole({...input,guidance:{},reason:'Cross reference AB-001',findings:'Catalog: OE AB-001.'}),true);
  assert.equal(evidenceOfRole({...input,guidance:{},reason:'Оригинальный номер AB-001'}),true);
  assert.equal(relationCopy('original','Только с 2020 года'),null);
  assert.equal(relationCopy('pair','Сверить сторону установки')?.uk.includes('сторону'),true);
  const cooling=relationCopy('original','Сопоставление по каталогу. Сверить двигатель, контур охлаждения, патрубки и номер снятой детали.');
  assert.ok(cooling?.uk.includes('патрубки'));
  assert.equal(relationCopy('original','Сопоставление по каталогу. Проверить VIN и исполнение системы охлаждения. Только гибрид.'),null);
  assert.equal(relationCopy('hardware',''),null);
});
