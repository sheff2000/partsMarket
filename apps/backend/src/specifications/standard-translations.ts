import { createHash } from 'node:crypto';
import type pg from 'pg';

// Fixed Russian/Ukrainian vocabulary for the original system fields. New
// definitions and arbitrary text still use the ordinary translation editor.
const names:Record<string,string>={
  'Сторона':'Сторона','Расположение':'Розташування','Материал':'Матеріал','Цвет':'Колір',
  'Исполнение':'Виконання','Длина':'Довжина','Ширина':'Ширина','Высота':'Висота',
  'Масса нетто':'Маса нетто','Комплектность':'Комплектність','Напряжение':'Напруга',
  'Мощность':'Потужність','Грунт':'Ґрунт','Наружный диаметр':'Зовнішній діаметр',
  'Производитель':'Виробник','Заводское название':'Заводська назва',
  'Другие названия детали':'Інші назви деталі','Происхождение детали':'Походження деталі',
  'Тип установки':'Тип встановлення',
};
const choices:Record<string,Record<string,string>>={
  'Сторона':{'Левая':'Ліва','Правая':'Права','Центр':'Центр'},
  'Расположение':{'Спереди':'Спереду','Сзади':'Ззаду'},
  'Происхождение детали':{'Оригинал':'Оригінал','Аналог':'Аналог'},
};
const yesNo:Record<string,string>={'Да':'Так','Нет':'Ні'};
const units:Record<string,string>={'В':'В','Вт':'Вт'};

export function editorialSpecification(name:string,kind:string,value:string,unit:string) {
  if(!Object.hasOwn(names,name))return null;
  if(kind==='number'&&/^-?\d{1,15}(?:[.,]\d{1,8})?$/.test(value)&&/^(?:мм|см|м|г|кг|л|мл|В|Вт|мм²|см²|м²|см³|м³)$/.test(unit))
    return {ru:name+' — '+value+' '+unit,uk:names[name]+' — '+value+' '+(units[unit]??unit)};
  const translated=choices[name]?.[value];
  return translated&&unit===''?{ru:name+' — '+value,uk:names[name]+' — '+translated}:null;
}

export async function ensureStandardSpecificationTranslations(c:pg.PoolClient,partId:string,actorId:string,parameterIds?:string[]) {
  const {rows}=await c.query<{name:string;kind:string;unit:string;value:string|null;identification:boolean}>(`SELECT f.name,f.kind,f.unit,v.value,f.identification
    FROM specs.checked_values v JOIN specs.active_parameters f ON f.id=v.parameter_id
    WHERE v.part_id=$1 AND v.reviewed_at IS NOT NULL AND NOT v.stale AND v.state='known'
      AND ($2::uuid[] IS NULL OR v.parameter_id=ANY($2))`,[partId,parameterIds??null]);
  const entries=new Map<string,{phrase_key:string;part_id:string|null;context:string;source:string;value:string}>();
  function add(part_id:string|null,context:string,source:string,value:string|undefined) {
    if(!value) return;
    const phrase_key=createHash('sha256').update(JSON.stringify([part_id,context,source])).digest('hex');
    entries.set(phrase_key,{phrase_key,part_id,context,source,value});
  }
  for(const row of rows) {
    if(!Object.hasOwn(names,row.name)) continue;
    add(null,'Параметр',row.name,names[row.name]);
    if(row.value) {
      const options=row.kind==='boolean'?yesNo:choices[row.name];
      const translated=options && Object.hasOwn(options,row.value)?options[row.value]:undefined;
      add(row.identification?partId:null,'Значение · '+row.name,row.value,translated);
    }
    if(Object.hasOwn(units,row.unit)) add(null,'Единица измерения',row.unit,units[row.unit]);
  }
  if(!entries.size) return 0;
  const result=await c.query(`INSERT INTO content.card_translations(phrase_key,part_id,context,source,value,updated_by)
    SELECT phrase_key,part_id,context,source,value,$2 FROM jsonb_to_recordset($1::jsonb)
      AS item(phrase_key text,part_id uuid,context text,source text,value text)
    ORDER BY phrase_key ON CONFLICT(phrase_key) DO NOTHING`,[JSON.stringify([...entries.values()]),actorId]);
  if(result.rowCount) await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'specs.standard_translations.created','success','catalog.parts',$2,$3)`,[actorId,partId,{count:result.rowCount}]);
  return result.rowCount??0;
}
