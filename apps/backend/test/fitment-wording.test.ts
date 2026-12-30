import assert from 'node:assert/strict';
import { it } from 'node:test';
import { buyerFitment, fitmentWording, publishedFitment } from '../src/fitment/wording.js';
import { reminder } from '../src/fitment/notes.js';

it('describes a possible fit without claiming every trim or inferring other engines',()=>{
  assert.deepEqual(fitmentWording({}),{
    ru:'Уточните совместимость для вашей комплектации.',
    uk:'Уточніть сумісність для вашої комплектації.',
  });
  assert.deepEqual(fitmentWording({drive:'AWD',engine:'2.0 Hybrid'}),{
    ru:'Может подойти для отдельных версий. Двигатель — 2.0 (гибрид) · Привод — AWD.',
    uk:'Може підійти для окремих версій. Двигун — 2.0 (гібрид) · Привід — AWD.',
  });
});

it('keeps codes, every qualifier, the market and exact production precision in a stable order',()=>{
  const details={generation:'X1 / X2',modification:'Hybrid',trim:'S, SL, SV',engine:'2.5L L4 бензин',
    transmission:'АКПП',drive:'4WD / AWD',equipment:'Без фар',body:'Седан, сборка в Японии',market:'США',
    production_from:'2020-09',production_to:'2023-06-30'};
  const text=fitmentWording(details)!;
  assert.deepEqual(fitmentWording(Object.fromEntries(Object.entries(details).reverse())),text);
  assert.match(text.ru,/Кузов — седан, сборка в Японии/);
  assert.match(text.uk,/Кузов — седан, складання в Японії/);
  assert.match(text.ru,/Модификация — гибрид/);
  assert.match(text.uk,/Модифікація — гібрид/);
  for(const s of [text.ru,text.uk]) for(const value of ['X1 / X2','S, SL, SV','2.5 л L4 (бензин)',
    'АКПП','4WD / AWD','без фар','США','2020-09 по 2023-06-30']) assert.ok(s.includes(value),value);
  assert.match(fitmentWording({production_from:'2024-02-29'})!.uk,/Випуск з 2024-02-29\.$/);
  assert.match(fitmentWording({production_to:'2024-02'})!.ru,/Выпуск по 2024-02\.$/);
});

it('allows conventional engine codes, localizes common terms and distinguishes Europe from the EU',()=>{
  for(const engine of ['2.0','2.0 V6','2.0 / 2.5','2.0 X-X 4X','PR25DD','04A-01','1.5T'])
    assert.ok(fitmentWording({engine})?.uk.includes(engine),engine);
  assert.match(fitmentWording({body:'Седан, 4 двери',market:'EU'})!.uk,/седан, 4 двері · Ринок — ЄС/);
  assert.match(fitmentWording({body:'Хэтчбек',market:'Europe'})!.uk,/хетчбек · Ринок — Європа/);
  assert.match(fitmentWording({drive:'all-wheel drive',market:'Корея'})!.uk,/Привід — повний/);
});

it('blocks entire configurations on invalid dates, unknown fields, unsafe text or untranslated restrictions',()=>{
  const cases:Record<string,string>[]=[{production_from:'2025-02-29'},{production_to:'2020-13'},
    {production_from:'2020-04',production_to:'2020-03'}, {note:'Заметка'},{position:'Левая'},
    {equipment:'Проверить по VIN'},{equipment:'по данным каталога'},{trim:'Sport, кроме XL'},
    {equipment:'https://example.org'},{modification:'<b>Hybrid</b>'},{body:'Sedan, USA only'},
    {engine:'2.0, 1.5 не подходит'},{drive:'AWD / ?'},{trim:'N/A'},{trim:'W/O ABS'}];
  for(const details of cases)
    assert.equal(fitmentWording({market:'US',...details}),null,JSON.stringify(details));
});

it('rejects short service words even inside lists, phrases and compact codes',()=>{
  for(const value of ['2.0 VIN','2.0 ALL','EX OR','ID 2.0','API123','VIN-123','EX, API','ABC / URL',
    '2.0 FOR ALL','2.0 NOT','W/O note','EX OR LX','123VIN','123456789ABCDEFGH'])
    for(const field of ['engine','trim','modification','equipment'])
      assert.equal(fitmentWording({[field]:value}),null,field+' '+value);
});

it('preserves complete power specifications and generation codes in both languages',()=>{
  for(const unit of ['hp','PS','hk','cv']) {
    const power='150 '+unit+' / 110 kW';
    const copy=fitmentWording({engine:'2.0 TDI · '+power,generation:'AA / BB'})!;
    for(const text of [copy.ru,copy.uk]) assert.ok(text.includes('2.0 TDI, '+power+' · '));
  }
  assert.equal(fitmentWording({engine:'2.0 · 150 hp / 110 kW except US'}),null);
});

it('adds a localized reminder to complete wording without repeating the card VIN instruction',()=>{
  const details={engine:'2.0 Hybrid'},text=fitmentWording(details)!;
  assert.deepEqual(buyerFitment(details,null),{...text,needs_review:false});
  const check=reminder(['engine_transmission'])!;
  assert.deepEqual(buyerFitment(details,check),{
    ru:text.ru+' Сверьте двигатель и коробку передач.',
    uk:text.uk+' Звірте двигун і коробку передач.',
    needs_review:false,
  });
  assert.deepEqual(buyerFitment({},null),{...fitmentWording({}),needs_review:false});
});

it('preserves validated conditions and reminders in incomplete wording while warning about review',()=>{
  const text=buyerFitment({engine:'2.0',equipment:'сверить по https://example.org'},reminder(['year_version']));
  assert.equal(text.needs_review,true);
  assert.match(text.ru,/Перед заказом.*уточните ограничения/);
  assert.match(text.uk,/Перед замовленням.*уточніть обмеження/);
  assert.match(text.ru,/Известна часть условий: Двигатель — 2\.0/);
  assert.match(text.uk,/Відома частина умов: Двигун — 2\.0/);
  assert.match(text.ru,/Сверьте модельный год и комплектацию\./);
  assert.match(text.uk,/Звірте модельний рік і комплектацію\./);
  assert.equal(text.known_conditions_rendered,true);
  assert.doesNotMatch(text.ru+text.uk,/VIN|https|сверить|Может подойти|Може підійти/);
  const unknown=buyerFitment({note:'Служебные данные'},null);
  assert.ok(unknown.needs_review);
  assert.match(unknown.ru,/Перед заказом.*уточните ограничения/);
  assert.match(unknown.uk,/Перед замовленням.*уточніть обмеження/);
  assert.doesNotMatch(unknown.ru+unknown.uk,/Служебные|Известна часть|Відома частина/);
});

it('keeps known whole conditions, never partial values or invalid production periods',()=>{
  const copy=buyerFitment({engine:'K20A',transmission:'МКПП',equipment:'Усиленное крепление'},null);
  assert.ok(copy.needs_review);
  assert.match(copy.ru,/Двигатель — K20A · Коробка передач — МКПП/);
  assert.match(copy.uk,/Двигун — K20A · Коробка передач — МКПП/);
  assert.doesNotMatch(copy.ru+copy.uk,/Усиленное крепление|Может подойти|Може підійти/);
  const unsafe=buyerFitment({engine:'2.0 / 1.5 не подходит',market:'JP',production_from:'2023-02',production_to:'2020-01'},null);
  assert.ok(unsafe.needs_review);
  assert.match(unsafe.ru,/Рынок — Япония/);
  assert.match(unsafe.uk,/Ринок — Японія/);
  assert.doesNotMatch(unsafe.ru+unsafe.uk,/2\.0|1\.5|2023-02|2020-01|не подходит/);
});

it('supplements older incomplete publications without changing full or already supplemented wording',()=>{
  const details={engine:'K20A',transmission:'МКПП',equipment:'Усиленное крепление'};
  const old={ru:'Старое предупреждение. Сверьте VIN.',uk:'Старе попередження. Звірте VIN.',needs_review:true};
  assert.deepEqual(publishedFitment(old,details),{
    ru:'Известна часть условий: Двигатель — K20A · Коробка передач — МКПП. '+old.ru,
    uk:'Відома частина умов: Двигун — K20A · Коробка передач — МКПП. '+old.uk,
  });
  assert.deepEqual(publishedFitment({...old,needs_review:false},details),{ru:old.ru,uk:old.uk});
  const current=buyerFitment(details,reminder(['year_version']));
  assert.equal(current.known_conditions_rendered,true);
  assert.deepEqual(publishedFitment(current,details),{ru:current.ru,uk:current.uk});
});

it('keeps version names, engine power and check templates when a code cannot be translated',()=>{
  const copy=fitmentWording({trim:'Pure, Luxe, Rock Creek, Premium Select',engine:'1.2 A12B1 53 kW',market:'MEX/LAM'})!;
  assert.match(copy.uk,/1.2 A12B1, 53 kW/);
  assert.match(copy.ru,/Pure, Luxe, Rock Creek, Premium Select/);
  assert.match(fitmentWording({engine:'2.0 и 2.5 бензин, 2.2 дизель'})!.uk,/2.0, 2.5 \(бензин\), 2.2 \(дизель\)/);
  assert.equal(fitmentWording({engine:'unknown 123 kW'}),null);
  assert.match(fitmentWording({engine:'3.3 G6DB 173 kW'})!.uk,/3.3 G6DB, 173 kW/);
  assert.equal(fitmentWording({engine:'DB 123 kW'}),null);
  const warning=buyerFitment({equipment:'неизвестный код'},null,{ru:'МКПП исключена.',uk:'МКПП виключена.'});
  assert.match(warning.uk,/МКПП виключена/);
  assert.equal(warning.needs_review,true);
});

it('renders a legacy Hybrid label as a modification and preserves power units and engine variants',()=>{
  const details={generation:'Hybrid',engine:'2.0'};
  const copy=fitmentWording(details)!;
  assert.match(copy.uk,/Модифікація — гібрид/);
  assert.doesNotMatch(copy.ru,/Поколение/);
  assert.equal(details.generation,'Hybrid');
  for(const engine of ['2.5 PHEV, 3.3 MHEV','2.5 4x4 165 PS','2.5 dCi 174 cv','2.7 FLEXFUEL · 185 hp / 136 kW'])
    assert.ok(fitmentWording({engine})?.ru.includes(engine.split(' ').at(-1)!));
});
