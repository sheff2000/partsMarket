import assert from 'node:assert/strict';
import { it } from 'node:test';
import { checkCodes, checkReminder, restrictedCodes, restrictionText, type CheckCode, type RestrictedCode } from '../src/fitment/checks.js';

it('uses correct bilingual lists and stable field order without changing input',()=>{
  assert.equal(checkReminder([]),null);
  assert.deepEqual(checkReminder(['trim','trim']),{
    ru:'Сверьте комплектацию.',uk:'Звірте комплектацію.',
  });
  assert.deepEqual(checkReminder(['transmission','engine']),{
    ru:'Сверьте двигатель и коробку передач.',uk:'Звірте двигун і коробку передач.',
  });
  const codes:CheckCode[]=['assembly','engine','production','engine'];
  assert.deepEqual(checkReminder(codes),{
    ru:'Сверьте двигатель, дату выпуска и место сборки.',
    uk:'Звірте двигун, дату випуску і місце складання.',
  });
  assert.deepEqual(codes,['assembly','engine','production','engine']);
});

it('renders every requested check once and never echoes source text or a VIN reminder',()=>{
  const all=checkReminder([...checkCodes])!;
  assert.deepEqual(checkReminder([...checkCodes,...checkCodes].reverse()),all);
  for(const code of checkCodes) {
    const one=checkReminder([code])!;
    for(const lang of ['ru','uk'] as const) {
      const phrase=one[lang].replace(/^(?:Сверьте|Звірте) /,'').slice(0,-1);
      assert.equal(all[lang].split(phrase).length,2);
    }
  }
  assert.equal(checkReminder(['https://example.org' as CheckCode]),null);
  for(const item of [all,...restrictedCodes.map(restrictionText)])
    assert.doesNotMatch(item.ru+item.uk,/VIN|https?:|www\.|все комплектации|усі комплектації/i);
});

it('keeps explicit exclusions separate from unconfirmed alternatives in both languages',()=>{
  assert.deepEqual(restrictionText('no_manual'),{
    ru:'Не подходит для автомобилей с механической коробкой передач.',
    uk:'Не підходить для автомобілів з механічною коробкою передач.',
  });
  assert.deepEqual(restrictionText('no_automatic'),{
    ru:'Не подходит для автомобилей с автоматической коробкой передач.',
    uk:'Не підходить для автомобілів з автоматичною коробкою передач.',
  });
  const body=restrictionText('hatchback_or_japan_sedan');
  assert.match(body.ru,/хэтчбек и седан японской сборки.*другой сборки совместимость не подтверждена/);
  assert.match(body.uk,/хетчбек і седан японського складання.*іншого складання сумісність не підтверджено/);
  assert.doesNotMatch(body.ru+body.uk,/не подходит|не підходить/i);
});

it('does not infer an exclusion for the other steering or tow-hook configuration',()=>{
  assert.deepEqual(restrictionText('left_hand_drive'),{
    ru:'Указана версия с левым рулём.',uk:'Указано версію з лівим кермом.',
  });
  assert.deepEqual(restrictionText('tow_hook'),{
    ru:'Для версии с буксировочным крюком.',uk:'Для версії з буксирувальним гаком.',
  });
  assert.throws(()=>restrictionText('constructor' as RestrictedCode),RangeError);
});

it('describes incomplete evidence without excluding undocumented alternatives',()=>{
  for(const [code,other] of [['hatchback_only_evidence','седана'],['manual_only_evidence','АКПП'],
    ['auto_only_evidence','МКПП']] as const) {
    const text=restrictionText(code);
    assert.ok(text.ru.includes('Для '+other+' совместимость не подтверждена.'));
    assert.ok(text.uk.includes('Для '+other+' сумісність не підтверджено.'));
  }
  for(const code of restrictedCodes.filter(code=>code!=='no_manual' && code!=='no_automatic')) {
    const text=restrictionText(code);
    assert.doesNotMatch(text.ru+text.uk,/не подходит|не підходить|только|лише/i);
  }
});

it('keeps assembly, motor counts, cooling, towing and installation side distinct',()=>{
  for(const [code,ru,uk] of [
    ['japan_mexico','японской и мексиканской','японського й мексиканського'],
    ['one_fan_motor','один электродвигатель','один електродвигун'],
    ['two_fan_motors','двумя электродвигателями','двома електродвигунами'],
    ['without_ac','без кондиционера','без кондиціонера'],
    ['transmission_cooling','охлаждением коробки передач','охолодженням коробки передач'],
    ['tow_package','буксировочного пакета','буксирувального пакета'],
    ['left_side','Левая сторона','Ліва сторона'],
    ['hybrid_difference','обычной и гибридной','звичайною та гібридною'],
  ] as const) {
    const text=restrictionText(code);
    assert.ok(text.ru.includes(ru) && text.uk.includes(uk),code);
  }
});
