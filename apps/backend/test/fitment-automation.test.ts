import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fitmentWording } from '../src/fitment/wording.js';
import { assessFitment, spellingCheck, type Evidence } from '../src/fitment/assessment.js';

const base:Evidence={id:'1',part_id:'a',source_id:'s1',make_key:'name:example',model_key:'name:delta',
  display_make:'Example',display_model:'Delta',model_year:2023,matched_vehicle:null,
  verdict:'fits',decision:'pending',details:{engine:'2.0',drive:'AWD'},note:'',reference_reason:null,
  protected:false,stale:false,conflict:false,page:'exact'};
const group=(...rows:Partial<Evidence>[])=>assessFitment(rows.map(r=>({...base,...r})),spellingCheck([]));

it('counts one annual link, independent evidence per configuration and no negative inference',()=>{
  const result=group({}, {id:'2',source_id:'s2',details:{drive:'AWD',engine:'2.0'}},
    {id:'3',source_id:'s3',details:{engine:'1.5'}},{id:'4',model_year:2024},{id:'5',part_id:'b'});
  assert.equal(result.length,3);
  assert.equal(result[0]!.outcome,'ready');
  assert.deepEqual(result[0]!.conditions,[
    {details:base.details,wording:fitmentWording(base.details),claims:['1','2'],sources:['s1','s2']},
    {details:{engine:'1.5'},wording:fitmentWording({engine:'1.5'}),claims:['3'],sources:['s3']}]);
  assert.deepEqual(result[1]!.conditions.map(b=>b.details),[base.details]);
  assert.equal(group({details:{}})[0]!.outcome,'ready');
});

it('keeps missing years and reference-only leads outside actionable annual pairs',()=>{
  assert.deepEqual(group({reference_reason:'missing_year',model_year:null},
    {model_year:2021,verdict:'uncertain',reference_reason:'unconfirmed'}),[]);
  assert.equal(group({verdict:'excluded'})[0]!.outcome,'no_positive');
  assert.equal(group({note:'Только с опцией'})[0]!.outcome,'check_notes');
});

it('requires one quality source for each set and never overrides another decision or exclusion',()=>{
  for(const flag of [{protected:true},{decision:'rejected'},{decision:'confirmed'},{stale:true},
    {conflict:true},{verdict:'excluded',note:'Отдельная заметка'},{verdict:'uncertain'},
    {details:{equipment:'https://internal.invalid'}},{page:'mismatch'}] as const)
    assert.equal(group({},flag)[0]!.outcome,'review',JSON.stringify(flag));
  for(const page of ['weak','missing'] as const) {
    assert.equal(group({page})[0]!.outcome,'review');
    assert.equal(group({},{page})[0]!.outcome,'ready');
    assert.equal(group({},{page,details:{engine:'2.5'}})[0]!.outcome,'review');
  }
});

it('flags proposed lookalikes on either side without merging models, makes or numeric indices',()=>{
  const suspect=spellingCheck([{scope:'name:example',key:'delta'},{scope:'name:example',key:'deltta'},
    {scope:'name:example',key:'cx5'},{scope:'name:example',key:'cx50'},{scope:'',key:'example'}]);
  assert.equal(suspect(base),true);
  assert.equal(suspect({...base,model_key:'name:deltta'}),true);
  assert.equal(suspect({...base,make_key:'name:another'}),false);
  assert.equal(suspect({...base,make_key:'id:a',model_key:'id:b'}),false);
  assert.equal(suspect({...base,model_key:'name:cx5',display_model:'CX-5'}),false);
  assert.equal(suspect({...base,model_key:'name:cx50',display_model:'CX-50'}),false);
  for(const display_model of ['Example Delta','Delta Hybrid','Delta / Gamma','Delta 2023','Delta 1.5 Turbo'])
    assert.equal(suspect({...base,model_key:'name:other',display_model}),true);
});

it('recognizes complete reminders only for the specified vehicle, never erasing a trailing restriction',()=>{
  const a='Диапазон для Example Delta по каталогу. Сверить исполнение по VIN, двигателю и коробке передач.';
  const b='Сведения каталога о применяемости. Проверить год и исполнение по VIN.';
  const clean=group({note:a},{id:'2',note:b})[0]!;
  assert.equal(clean.outcome,'ready');
  assert.match(clean.reminder!.uk,/модельний рік.*двигун.*коробку/);
  assert.doesNotMatch(JSON.stringify(clean.conditions[0]!.wording),/каталог|VIN/i);
  assert.equal(group({note:a.replace('Delta','Another')})[0]!.outcome,'check_notes');
  assert.equal(group({note:a,make_key:'id:brand',model_key:'id:car',display_model:'Delta II',model:'Delta'})[0]!.outcome,'ready');
  for(const note of [a+' Только для Японии.',b+' Отдельные годы для версии Hybrid.',b+'\nПроверить комплектацию.'])
    assert.equal(group({note})[0]!.outcome,'check_notes');
  assert.equal(group({note:'Условие',run_id:'a'},{note:'Условие',run_id:'b'})[0]!.notes.length,2);
});

it('blocks discarded rows, restrictions in page evidence, and undated exclusions without assigning them years',()=>{
  assert.ok(group({incomplete:true})[0]!.reasons.includes('incomplete'));
  assert.ok(group({findings:'Только для версии с ABS'})[0]!.reasons.includes('findings'));
  assert.ok(group({findings:'Для АКПП'})[0]!.reasons.includes('findings'));
  assert.equal(group({findings:'Для АКПП',details:{transmission:'АКПП'}})[0]!.outcome,'ready');
  const undated={verdict:'excluded',model_year:null,reference_reason:'missing_year'} as const;
  assert.deepEqual(group({},undated).map(g=>g.reasons),[['undated_exclusion']]);
  assert.equal(group({},{...undated,decision:'rejected'})[0]!.outcome,'ready');
  assert.equal(group({},{...undated,part_id:'other'})[0]!.outcome,'ready');
});

it('respects the original key of a manager correction and flags cross-script lookalikes and trim suffixes',()=>{
  const edited={protected:true,original_year:2023,original_make:base.make_key,original_model:base.model_key,model_year:2024};
  assert.deepEqual(group({},edited).map(g=>g.reasons),[['protected'],['protected']]);
  const check=spellingCheck([{scope:'id:make',key:'cx5'},{scope:'id:make',key:'сх5'}]);
  assert.ok(check({...base,make_key:'id:make',model_key:'name:сх5',display_model:'СХ-5'}));
  assert.ok(check({...base,model_key:'name:civicex',display_model:'Civic EX'}));
  const pendingText=group({details:{equipment:'Проверить пакет по каталогу'}})[0]!;
  assert.equal(pendingText.outcome,'ready');
  assert.equal(pendingText.conditions[0]!.wording,null);
});

it('accepts structured reminders without clearing residual doubt or a contradictory source',()=>{
  const guidance={basis:'Страница с полным номером и перечнем моделей.',checks:['trim']};
  assert.equal(group({guidance})[0]!.outcome,'ready');
  assert.equal(group({guidance,note:'Кроме версий с АКПП'})[0]!.outcome,'check_notes');
  for(const basis of ['Только для версии GT','Не подходит','Год не подтверждён','Предположительно аналог'])
    assert.equal(group({guidance:{...guidance,basis}})[0]!.outcome,'review');
  assert.equal(group({guidance:{...guidance,checks:['other']}})[0]!.outcome,'review');
  assert.equal(group({guidance:{...guidance,restriction:'tow_hook'}})[0]!.outcome,'review');
});

it('guards gearbox exclusions across the entire annual pair and requires explicit corroboration',()=>{
  const guidance={basis:'Строка по артикулу. МКПП исключена.',restriction:'no_manual',checks:[]};
  assert.equal(group({guidance})[0]!.outcome,'ready');
  for(const basis of ['','Таблица.  Прямое совпадение.','МКПП не указана.','Не подтверждено, что МКПП исключена.',
    'МКПП исключена для седана.','МКПП исключена. Кроме версии GT.'])
    assert.equal(group({guidance:{...guidance,basis}})[0]!.outcome,'review',basis);
  assert.equal(group({guidance,findings:'Только для другой модели'})[0]!.outcome,'review');
  for(const transmission of ['МКПП','6MT','АКПП / МКПП'])
    assert.equal(group({guidance},{id:'2',details:{transmission}})[0]!.outcome,'review');
  const other={basis:'Подтверждена МКПП, по АКПП нет данных.',restriction:'manual_only_evidence',checks:[]};
  assert.equal(group({guidance:other})[0]!.outcome,'ready');
  assert.equal(group({guidance},{id:'2',guidance:other})[0]!.outcome,'review');
  assert.equal(group({guidance},{id:'2',guidance:other,model_year:2024})[0]!.outcome,'ready');
});

it('requires direct model years in the rationale and a matching original period for every derived row',()=>{
  const annual=(year_basis:string,basis:string,from=2021,to=2024,year=2023)=>group({
    model_year:year,source_year_from:from,source_year_to:to,guidance:{year_basis,basis,checks:[]},
  })[0]!.outcome;
  assert.equal(annual('listed','Из таблицы 2023.',2023,2023),'ready');
  assert.equal(annual('range','Применяемость 2021 – 2024.'),'ready');
  assert.equal(annual('range','2021-2024',2021,2024,2025),'review');
  assert.equal(group({source_year_from:2021,source_year_to:2024,findings:'Таблица недавних покупок',
    guidance:{year_basis:'range',basis:'2021–2024',checks:[]}})[0]!.outcome,'review');
  for(const reason of ['2021, 2024','2021–2024, пропуск 2022','2021-03 – 2024-05',
    'Заголовок 2021–2024','Список покупок 2021–2024','2021–2023','Выпускается с 2021 года'])
    assert.equal(annual('range',reason),'review',reason);
  for(const reason of ['2023-09','03/2023','2023–','Соседняя модель 2022 и 2023','2022'])
    assert.equal(annual('listed',reason,2023,2023),'review',reason);
  for(const kind of ['production','open','indirect','listed'])
    assert.equal(annual(kind,'2021–2024'),'review',kind);
});

it('keeps complete registered article numbers separate from explicit model years',()=>{
  const annual=(basis:string,article_numbers:string[]=[],from=2023,to=2023)=>group({
    article_numbers,model_year:2023,source_year_from:from,source_year_to:to,
    guidance:{year_basis:from===to?'listed':'range',basis,checks:[]},
  })[0]!.outcome;
  const honda='19010-5A2-A01';
  assert.equal(annual('Номер '+honda+', модельный год 2023.',[honda]),'ready');
  assert.equal(annual('Номер '+honda+', модельные годы 2021–2024.',[honda],2021,2024),'ready');
  const variant='19010-2020-A01';
  assert.equal(annual('Каталог '+variant.toLowerCase()+': 2023.',[honda,variant]),'ready');
  assert.equal(annual('Каталог 19010 – 2020 – A01: 2023.',[variant]),'ready');
  assert.equal(annual('Каталог '+variant+': 2023.',[honda]),'review');
  assert.equal(annual('Каталог '+variant+'-X: 2023.',[variant]),'review');
  assert.equal(annual('Прямое совпадение '+variant+'.',[variant]),'review');
  for(const basis of ['2023-09','03/2023','2023–','2022 и 2023','дата выпуска 2023'])
    assert.equal(annual(honda+'; '+basis,[honda]),'review',basis);
  assert.equal(annual(honda+'; 2023. Дата производства 2023-09.',[honda]),'review');
  assert.equal(annual('Номер 2023-09, модельный год 2023.',['2023-09']),'review');
});

it('distinguishes the car directory from an existing link to this part',()=>{
  assert.equal(group({matched_vehicle:'known',linked:false})[0]!.outcome,'ready');
  assert.deepEqual(group({matched_vehicle:'known',linked:true})[0]!.reasons,['protected']);
});

it('normalizes only documented versions and keeps a stable proposal identity',async()=>{
  const {baseVehicle}=await import('../src/fitment/model.js');
  const {proposalHash}=await import('../src/fitment/claims.js');
  const h={make:'Honda',model:'Accord Hybrid'};
  const normalized=baseVehicle(h,{trim:'Sport',modification:'Direct Drive Unit'})!;
  assert.equal(normalized.model,'Accord');
  assert.equal(normalized.details.engine,'Hybrid');
  assert.equal(normalized.details.modification,'Direct Drive Unit');
  assert.equal(proposalHash('fits',normalized.details,''),proposalHash('fits',
    {engine:'Hybrid',trim:'Sport',modification:'Direct Drive Unit'},''));
  assert.equal(baseVehicle({make:'Honda',model:'Accord Tourer'}, {})!.model,'Accord Tourer');
  assert.equal(baseVehicle({make:'Other',model:'Accord Hybrid'}, {})!.model,'Accord Hybrid');
  assert.equal(baseVehicle({make:'Audi',model:'Q7 4M'},{generation:'4L'}),null);
  assert.deepEqual(baseVehicle({make:'Subaru',model:'Impreza GK'},{}),{model:'Impreza',details:{generation:'GK'}});
});
