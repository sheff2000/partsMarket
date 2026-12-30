import assert from 'node:assert/strict';
import { it } from 'node:test';
import { splitLegacyScope, supportsScope } from '../src/relations/scope.js';
import { evidenceOfRole, mentionsNumber, relationCopy, validateManagerRelationCopy } from '../src/relations/evidence.js';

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

it('requires directional source evidence for both manufacturer replacement roles',()=>{
  const input={kind:'replaces',reason:'OEM manufacturer replacement',findings:'NEW-456 supersedes OLD-123.',
    owner_number:'NEW-456',target_number:'OLD-123',source_origin:'manufacturer',sameBrand:true,
    guidance:{certainty:'confirmed',basis_kind:'manufacturer_replacement'}};
  assert.equal(evidenceOfRole(input),true);
  assert.equal(evidenceOfRole({...input,kind:'replaced_by'}),false);
  assert.equal(evidenceOfRole({...input,kind:'replaced_by',owner_number:'OLD-123',target_number:'NEW-456'}),true);
  for(const findings of [
    'OLD-123 is superseded by NEW-456.',
    'Артикул NEW-456 заменяет артикул OLD-123.',
    'Артикул OLD-123 замінено на NEW-456.',
    'Replaces: OLD-123.',
    'Previous part number: OLD-123.',
  ]) {
    assert.equal(evidenceOfRole({...input,findings}),true,findings);
    assert.equal(evidenceOfRole({...input,kind:'replaced_by',findings}),false,findings);
  }
  assert.equal(evidenceOfRole({...input,kind:'replaced_by',findings:'Replaced by: OLD-123.'}),true);
  assert.equal(evidenceOfRole({...input,page_number:'NEW-ALIAS',findings:'NEW-ALIAS replaces OLD-123.'}),true);
  for(const findings of [
    'NEW-456 and OLD-123 appear in a catalogue.',
    'NEW-456 supersedes OLD-1234.',
    'NEW-456-2 supersedes OLD-123.',
    'OTHER-111 supersedes OLD-123. NEW-456 is listed.',
    'OTHER-111:\nReplaces: OLD-123.',
    'NEW-456 supersedes OLD-123?',
    'NEW-456 supersedes OLD-123. OLD-123 replaces NEW-456.',
    'OLD-123 supersedes NEW-456.',
    'NEW-456 does not supersede OLD-123.',
  ]) assert.equal(evidenceOfRole({...input,findings}),false,findings);
  assert.equal(evidenceOfRole({...input,reason:'This part is replaced by OLD-123.'}),false);
  assert.equal(evidenceOfRole({...input,guidance:{},reason:'Производитель заменяет артикул OLD-123 текущим артикулом.'}),true);
  assert.equal(evidenceOfRole({...input,guidance:{},reason:'Производитель заменяет артикул OLD-123 текущим артикулом.',
    findings:'OLD-123 supersedes NEW-456.'}),false);
  assert.equal(evidenceOfRole({...input,owner_number:'NOT-456',findings:'NOT-456 supersedes OLD-123.'}),true);
});

it('rejects conflicting replacement labels inside otherwise directional evidence',()=>{
  const input={kind:'replaces',reason:'OEM manufacturer replacement',findings:'NEW-456 supersedes OLD-123.',
    owner_number:'NEW-456',target_number:'OLD-123',source_origin:'manufacturer',sameBrand:true,
    guidance:{certainty:'confirmed',basis_kind:'manufacturer_replacement'}};
  for(const label of [
    'Replaced by: OLD-123.',
    'New part number: OLD-123.',
    'Новый номер: OLD-123.',
    'Новий номер: OLD-123.',
  ]) {
    assert.equal(evidenceOfRole({...input,findings:input.findings+'\n'+label}),false,label);
    assert.equal(evidenceOfRole({...input,findings:input.findings+' '+label}),false,label);
    assert.equal(evidenceOfRole({...input,findings:input.findings+'\n- '+label}),false,label);
    assert.equal(evidenceOfRole({...input,findings:input.findings+'\nCorrection: '+label}),false,label);
    assert.equal(evidenceOfRole({...input,reason:'Replaces: OLD-123. '+label}),false,label);
  }
  assert.equal(evidenceOfRole({...input,kind:'replaced_by',findings:
    'OLD-123 supersedes NEW-456. Previous number: OLD-123.'}),false);
  assert.equal(evidenceOfRole({...input,findings:'NEW-456 supersedes OLD-123. Replaced by: OLD-1234.'}),true);
  assert.equal(evidenceOfRole({...input,findings:'Other catalogue entry. Replaces: OLD-123.'}),false);
  assert.equal(evidenceOfRole({...input,findings:'Other catalogue entry:\n- Replaces: OLD-123.'}),false);
  for(const preface of ['The claim is incorrect: ','Erroneous statement: ','Wrong: '])
    assert.equal(evidenceOfRole({...input,findings:preface+input.findings}),false,preface);
  assert.equal(evidenceOfRole({...input,owner_number:'WRONG-456',findings:'WRONG-456 supersedes OLD-123.'}),true);
});


it('separates verified catalogue configuration from applicability restrictions in both languages',()=>{
  const evidence={ownerBrand:'HONDA',reason:'FR-V 2009 SE-S 17SJD501, позиция 20 и позиция 19.',
    findings:'Каталог: Европа, FR-V 2009 SE-S, 17SJD501, две позиции на одной схеме.'};
  const parsed=splitLegacyScope('FR-V 2009 SE-S 17SJD501 Europe',evidence);
  assert.deepEqual(parsed,{scope:{model:'FR-V',year:'2009',configuration:'SE-S',market:'Europe',catalog_code:'17SJD501'},conditions:''});
  const copy=relationCopy('same_assembly',parsed!.conditions,parsed!.scope,evidence)!;
  assert.match(copy.ru,/Схема узла.*FR-V.*2009.*SE-S.*Европа.*17SJD501.*VIN/u);
  assert.match(copy.uk,/Схема вузла.*FR-V.*2009.*SE-S.*Європа.*17SJD501.*VIN/u);
  assert.doesNotMatch(copy.ru,/только|все исполнения/iu);
  const exact={ownerBrand:'HONDA',reason:'Honda Civic 2017 5 Door LX KL CVT',
    findings:'2017 Honda Civic 5 Door LX KL CVT, обе позиции схемы'};
  const row=splitLegacyScope('2017 Honda Civic 5 Door LX KL CVT',exact)!;
  assert.match(relationCopy('same_assembly',row.conditions,row.scope,exact)!.uk,/5 дверей LX KL CVT/);
  const fit={ownerBrand:'HONDA',reason:'2008 Honda Fit 5 Door BASE KA 5MT',findings:'2008 Honda Fit 5 Door BASE KA 5MT'};
  assert.ok(splitLegacyScope(fit.reason,fit));
  const clarity={ownerBrand:'HONDA',reason:'2019 Honda Clarity Electric 4 Door TRNG (CLARITY ELC) KA 1AT',
    findings:'2019 Honda Clarity Electric 4 Door TRNG (CLARITY ELC) KA 1AT'};
  const configuration=splitLegacyScope(clarity.reason,clarity)!;
  assert.match(relationCopy('pair',configuration.conditions,configuration.scope,clarity)!.uk,/4 двері TRNG \(CLARITY ELC\)/);
  const odyssey={ownerBrand:'HONDA',reason:'2026 Honda Odyssey 5 Door Sport-L 10AT',findings:'2026 Honda Odyssey 5 Door Sport-L 10AT'};
  assert.ok(splitLegacyScope(odyssey.reason,odyssey));
  const suspension={ownerBrand:'HONDA',reason:'Civic 2009',findings:'В задней подвеске Civic 2009, позиции 2 и 3.'};
  const mixed=splitLegacyScope('Civic 2009, задняя подвеска. Сверить место сборки.',suspension)!;
  assert.equal(mixed.conditions,'Сверить место сборки.');
  assert.match(relationCopy('same_assembly',mixed.conditions,mixed.scope,suspension)!.uk,/задня підвіска.*місце складання/);
  const color={ownerBrand:'MAZDA',reason:'CX-9 2018, справа чёрный молдинг, слева парный номер.',
    findings:'CX-9 2018, справа чёрный молдинг и отдельная левая позиция.'};
  const trim=splitLegacyScope('CX-9 2018, чёрная отделка',color)!;
  assert.equal(trim.conditions,'чёрная отделка');
  assert.match(relationCopy('pair',trim.conditions,trim.scope,color)!.uk,/CX-9.*2018.*чорне оздоблення.*VIN/u);
  const displacement={ownerBrand:'HONDA',reason:'Honda CR-V (1.5L), 2019.',findings:'Honda CR-V (1.5L) 2019'};
  assert.ok(splitLegacyScope('CR-V 1.5 2019',displacement));
  assert.equal(splitLegacyScope('CR-V 2007 RV-I 17SWA701 Europe',{...evidence,
    reason:'CR-V 2007 RV-I, Европа',findings:'CR-V 2007 RV-I, Европа'}),null);
  assert.equal(splitLegacyScope('CX-9, General/China',{...color,reason:'CX-9 2018',findings:'CX-9 2018'}),null);
  assert.equal(splitLegacyScope('CX-9 только без датчика',color),null);
  assert.equal(supportsScope({...parsed!.scope,configuration:'ONLY A'},evidence),false);
  const wrongScope={...parsed!.scope,market:'',catalog_code:'17SJD502'};
  for(const findings of ['FR-V 2009 SE-S 17SJD501; FR-V 2010 SE-S 17SJD502',
    'FR-V 2009 SE-S 17SJD501, FR-V 2010 SE-S 17SJD502',
    '2009 FR-V SE-S 17SJD501, 2010 FR-V SE-S 17SJD502']) {
    const exact={ownerBrand:'HONDA',reason:findings,findings};
    assert.equal(supportsScope(wrongScope,exact),false,findings);
    assert.equal(supportsScope({...wrongScope,year:'2010'},exact),true,findings);
  }
});

it('rejects a manual formulation that drops scope codes, actual checks or known restriction polarity',()=>{
  const scope={model:'Honda CR-V',year:'2021',configuration:'5 Door EXL KL CVT',market:'Europe',catalog_code:'17SWA701'};
  const ru='Honda CR-V 2021 · 5 дверей EXL KL CVT · Европа · 17SWA701. Только с двигателем 1.6. Сверить диаметр.';
  const uk='Honda CR-V 2021 · 5 дверей EXL KL CVT · Європа · 17SWA701. Тільки з двигуном 1.6. Звірити діаметр.';
  const raw='Только с двигателем 1.6. Сверить диаметр.';
  assert.equal(validateManagerRelationCopy('pair',raw,{ru,uk},scope),true);
  assert.equal(validateManagerRelationCopy('pair',raw,{ru,uk:uk.replace('CVT','')},scope),false);
  assert.equal(validateManagerRelationCopy('pair',raw,{ru,uk:uk.replace('Європа','')},scope),false);
  assert.equal(validateManagerRelationCopy('pair',raw,{ru,uk:uk.replace('діаметр','номер')},scope),false);
  assert.equal(validateManagerRelationCopy('pair',raw,{ru,uk:uk.replace('Тільки','Не тільки')},scope),false);
  assert.equal(validateManagerRelationCopy('pair','Чёрная отделка',{ru:'Чёрная отделка',uk:'Звірити номер'},null),false);
});
