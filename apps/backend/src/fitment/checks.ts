export const checkCodes=[
  'engine','transmission','body','trim','market','drive','production','assembly',
  'equipment','cooling','position','quantity','dimensions','kit','oe','oil_cooler',
] as const;
export type CheckCode=typeof checkCodes[number];

type Text={ru:string;uk:string};
const checks:Record<CheckCode,Text>={
  engine:{ru:'двигатель',uk:'двигун'},
  transmission:{ru:'коробку передач',uk:'коробку передач'},
  body:{ru:'тип кузова',uk:'тип кузова'},
  trim:{ru:'комплектацию',uk:'комплектацію'},
  market:{ru:'рынок поставки автомобиля',uk:'ринок постачання автомобіля'},
  drive:{ru:'тип привода',uk:'тип приводу'},
  production:{ru:'дату выпуска',uk:'дату випуску'},
  assembly:{ru:'место сборки',uk:'місце складання'},
  equipment:{ru:'оснащение',uk:'оснащення'},
  cooling:{ru:'систему охлаждения',uk:'систему охолодження'},
  position:{ru:'место установки',uk:'місце встановлення'},
  quantity:{ru:'необходимое количество деталей',uk:'потрібну кількість деталей'},
  dimensions:{ru:'размеры детали',uk:'розміри деталі'},
  kit:{ru:'состав комплекта',uk:'склад комплекту'},
  oil_cooler:{ru:'наличие встроенного масляного радиатора',uk:'наявність вбудованого оливного радіатора'},
  oe:{ru:'оригинальный номер детали',uk:'оригінальний номер деталі'},
};

export function checkReminder(codes:CheckCode[]):Text|null {
  const selected=checkCodes.filter(code=>codes.includes(code));
  if(!selected.length) return null;
  function list(language:keyof Text) {
    const words=selected.map(code=>checks[code][language]);
    const last=words.pop()!;
    return words.length?words.join(', ')+(language==='ru'?' и ':' і ')+last:last;
  }
  return {ru:'Сверьте '+list('ru')+'.',uk:'Звірте '+list('uk')+'.'};
}

export const restrictedCodes=[
  'no_manual','no_automatic','hatchback_or_japan_sedan','left_hand_drive','tow_hook',
  'hatchback_only_evidence','manual_only_evidence','auto_only_evidence','japan_mexico',
  'one_fan_motor','two_fan_motors','without_ac','transmission_cooling','tow_package','tow_package_platinum','left_side','hybrid_difference',
] as const;
export type RestrictedCode=typeof restrictedCodes[number];
export const researchRestrictions=[
  '','no_manual','no_automatic','manual_only_evidence','auto_only_evidence',
] as const satisfies readonly (''|RestrictedCode)[];

// Use these statements only for explicit restrictions on this exact part.
const restrictions:Record<RestrictedCode,Text>={
  no_manual:{
    ru:'Не подходит для автомобилей с механической коробкой передач.',
    uk:'Не підходить для автомобілів з механічною коробкою передач.',
  },
  no_automatic:{
    ru:'Не подходит для автомобилей с автоматической коробкой передач.',
    uk:'Не підходить для автомобілів з автоматичною коробкою передач.',
  },
  hatchback_or_japan_sedan:{
    ru:'Указаны хэтчбек и седан японской сборки. Для седанов другой сборки совместимость не подтверждена.',
    uk:'Указано хетчбек і седан японського складання. Для седанів іншого складання сумісність не підтверджено.',
  },
  left_hand_drive:{
    ru:'Указана версия с левым рулём.',
    uk:'Указано версію з лівим кермом.',
  },
  tow_hook:{
    ru:'Для версии с буксировочным крюком.',
    uk:'Для версії з буксирувальним гаком.',
  },
  hatchback_only_evidence:{
    ru:'Указан хэтчбек. Для седана совместимость не подтверждена.',
    uk:'Указано хетчбек. Для седана сумісність не підтверджено.',
  },
  manual_only_evidence:{
    ru:'Указана механическая коробка передач. Для АКПП совместимость не подтверждена.',
    uk:'Указано механічну коробку передач. Для АКПП сумісність не підтверджено.',
  },
  auto_only_evidence:{
    ru:'Указана автоматическая коробка передач. Для МКПП совместимость не подтверждена.',
    uk:'Указано автоматичну коробку передач. Для МКПП сумісність не підтверджено.',
  },
  japan_mexico:{
    ru:'Указаны автомобили японской и мексиканской сборки.',
    uk:'Указано автомобілі японського й мексиканського складання.',
  },
  one_fan_motor:{
    ru:'Указан один электродвигатель вентилятора.',
    uk:'Указано один електродвигун вентилятора.',
  },
  two_fan_motors:{
    ru:'Для версии с двумя электродвигателями вентилятора.',
    uk:'Для версії з двома електродвигунами вентилятора.',
  },
  without_ac:{
    ru:'Уточните совместимость для версии без кондиционера.',
    uk:'Уточніть сумісність для версії без кондиціонера.',
  },
  transmission_cooling:{
    ru:'Указан радиатор с охлаждением коробки передач.',
    uk:'Указано радіатор з охолодженням коробки передач.',
  },
  tow_package:{
    ru:'Проверьте комплектацию и наличие буксировочного пакета.',
    uk:'Перевірте комплектацію та наявність буксирувального пакета.',
  },
  tow_package_platinum:{
    ru:'Проверьте наличие буксировочного пакета и комплектацию Platinum.',
    uk:'Перевірте наявність буксирувального пакета й комплектацію Platinum.',
  },
  left_side:{
    ru:'Левая сторона по ходу движения.',
    uk:'Ліва сторона за напрямком руху.',
  },
  hybrid_difference:{
    ru:'Сверьте различия между обычной и гибридной версиями.',
    uk:'Звірте відмінності між звичайною та гібридною версіями.',
  },
};

export function restrictionText(code:RestrictedCode):Text {
  if(!Object.hasOwn(restrictions,code)) throw new RangeError('Неизвестное ограничение применяемости.');
  return {...restrictions[code]};
}
