import { claimFields } from './claims.js';

type Text={ru:string;uk:string};
const pair=(ru:string,uk=ru):Text=>({ru,uk});
const join=(parts:Text[],sep:string)=>pair(parts.map(p=>p.ru).join(sep),parts.map(p=>p.uk).join(sep));
const labels={
  engine:pair('Двигатель','Двигун'),modification:pair('Модификация','Модифікація'),
  trim:pair('Комплектация','Комплектація'),body:pair('Кузов'),generation:pair('Поколение','Покоління'),
  transmission:pair('Коробка передач'),drive:pair('Привод','Привід'),
  equipment:pair('Оснащение','Оснащення'),market:pair('Рынок','Ринок'),
};
type Field=keyof typeof labels;
const fields=Object.keys(labels) as Field[];

// Only mapped terms and technical designations can reach the buyer.
// An unrecognised qualifier blocks the entire configuration in both languages.
function terms(...entries:[string,string,string?][]) {
  const result=new Map<string,Text>();
  for(const [aliases,ru,uk=ru] of entries)
    for(const word of [ru,uk,...aliases.split('|')]) result.set(word.toLowerCase(),pair(ru,uk));
  return result;
}
const motors=terms(['hybrid','гибрид','гібрид'],['turbo','турбо'],['gasoline|petrol','бензин'],
  ['diesel','дизель'],['electric','электрический','електричний']);
const dictionary={
  market:terms(['US|USA|U.S.A.|U.S.','США'],['Canada','Канада'],['CN|China','Китай'],
    ['KR|Korea','Корея'],['South Korea','Южная Корея','Південна Корея'],['JP|Japan','Япония','Японія'],
    ['EU','ЕС','ЄС'],['Europe','Европа','Європа'],['North America','Северная Америка','Північна Америка'],
    ['MX|Mexico','Мексика'],['UA|Ukraine','Украина','Україна']),
  body:terms(['sedan','седан'],['hatchback|хетчбек','хэтчбек','хетчбек'],['coupe','купе'],
    ['wagon|estate','универсал','універсал'],['pickup','пикап','пікап'],['minivan','минивэн','мінівен'],
    ['crossover','кроссовер','кросовер'],['convertible','кабриолет','кабріолет'],
    ['made in Japan','сборка в Японии','складання в Японії'],['made in USA','сборка в США','складання у США']),
  drive:terms(['front-wheel drive','передний','передній'],['rear-wheel drive','задний','задній'],
    ['all-wheel drive','полный','повний']),
  transmission:terms(['автомат|automatic','автоматическая','автоматична'],
    ['механика|manual','механическая','механічна'],['CVT','CVT'],['вариатор','вариатор','варіатор'],
    ['АКПП','АКПП'],['МКПП','МКПП']),
  equipment:terms(['without headlights','без фар'],['with ABS','с ABS','з ABS'],['without ABS','без ABS']),
  modification:motors,engine:motors,
};

// Preserve codes, zeros and separators. Free prose and arbitrary uppercase
// words are not identifiers. Never assume that a bare number means litres.
const code=/^(?=[A-Z0-9-]{2,12}$)(?=.*[0-9])(?=.*[A-Z])[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const reserved=/^(?:VIN|API|URL|WWW|ID|OEM|EPC|MCP|HTTP|HTTPS|WEB|SKU|OE|PDF|DOC|REF|NOTE|SRC|DB|BATCH|RUN|ALL|ANY|NOT|NO|OR|AND|FOR|BY|TO|BUT|EXC|SEE|TBD|UNK|NIL|YES|IF|FIT|USE|NON|WO|NA)$/i;
const engineCode=/^(?:[A-Z]{2,3}|[A-Z]{1,2}-[A-Z]|DOHC|SOHC|CTDi|PHEV|MHEV|dCi|FLEXFUEL|VTEC|CRDi|T-GDI|TFSI|VVT-i|VVT-iE|i-VTEC|D-4D|4x4)$/;
const trim=/^(?:[A-Z]{1,3}(?:-[A-Z]{1,3})?|A-SPEC|TECH|Hybrid|Pure|Luxe|Sensory|Titanium|High|Sport|Base|Limited|Touring|Premium|Platinum|Luxury|Advance|Technology|Special|Edition|Plus|Custom|Select|Signature|Standard|Executive|Elite|Black|Grand|Off-Road|Trail|Performance|Comfort|Style)$/;
function token(field:Field,s:string):Text|null {
  const mapped=field==='trim'||field==='generation'?undefined:dictionary[field].get(s.toLowerCase());
  if(mapped) return mapped;
  // DB is also a suffix of this engine designation.
  if(field==='engine' && s.split(' ').includes('G6DB'))
    return s.split(' ').every(word=>word==='G6DB'||/^\d[.,]\d$/.test(word))?pair(s):null;
  // Check each word and code prefix, including prefixes attached to numbers.
  if(s.split(/[^A-Za-z]+/).some(word=>reserved.test(word))) return null;
  switch(field) {
    case 'market': return /^(MEX|LAM|USDM|JDM|EDM|GCC|UK)$/.test(s)?pair(s):null;
    case 'body': {
      const doors=/^([2-5]) (?:двери|дверей|двері|doors)$/i.exec(s);
      if(doors) return doors[1]==='5'?pair('5 дверей'):pair(doors[1]+' двери',doors[1]+' двері');
      return /^(SUV|MPV|CUV)$/.test(s)||code.test(s)?pair(s):null;
    }
    case 'drive': return /^(?:AWD|FWD|RWD|2WD|4WD|4[xXх×][24])$/.test(s)?pair(s):null;
    case 'transmission': return /^(?:\d{0,2}(?:MT|AT|DCT|CVT)|DSG|eCVT|e-CVT)$/.test(s)||code.test(s)?pair(s):null;
    case 'equipment': return /^(?:ABS|ESP|ACC|LED|HID)$/.test(s)||code.test(s)?pair(s):null;
    case 'generation':
      if(/^[A-Z]{2}[0-9]{2}#$/.test(s)) return pair(s);
      return s.split(' ').every(part=>code.test(part)||/^(?:[IVX]{1,5}|[A-Z]{2,3}|\d{1,2})$/.test(part))?pair(s):null;
    case 'engine':
    case 'modification':
    case 'trim':
      if(field==='trim' && s==='Rock Creek') return pair(s);
      break;
  }
  const words=(field==='trim'?s:s.replace(/^(\d{1,2}(?:[.,]\d{1,2})?) ?[Llл](?= |$)/u,'$1л')).split(' ');
  const result:Text[]=[];
  for(const word of words) {
    const term=field==='trim'?undefined:motors.get(word.toLowerCase());
    const volume=/^(\d{1,2}(?:[.,]\d{1,2})?)л$/.exec(word);
    if(term) result.push(result.length?pair('('+term.ru+')','('+term.uk+')'):term);
    else if(volume) result.push(pair(volume[1]+' л'));
    else if(code.test(word) || /^\d{1,2}[.,]\d{1,2}T?$/.test(word) ||
      (field==='engine' && /^(?:\d{1,2}|\d{1,2}[di]|\d[.,]\d[TDi]|T|D)$/.test(word)) ||
      (field==='engine'?engineCode:trim).test(word)) result.push(pair(word));
    else return null;
  }
  return join(result,' ');
}

function translate(field:Field,value:string):Text|null {
  if(field==='engine') {
    const kw=/^(.+?) ([1-9]\d{0,3} (?:kW|PS|cv|hp|hk))$/.exec(value);
    if(kw && !kw[1]!.includes('·') && !/(?:kW|PS|cv|hp|hk)$/.test(kw[1]!)) {
      const engine=translate(field,kw[1]!);
      return engine && join([engine,pair(kw[2]!)],', ');
    }
    value=value.replace(/(\d[.,]\d) и (?=\d[.,]\d )/gu,'$1, ');
  }
  // Preserve the original power units without assuming that hp and PS are interchangeable.
  const power=field==='engine' && /^([^·]+?)\s*·\s*([1-9]\d{0,3} (?:hp|hk|PS|cv) \/ [1-9]\d{0,3} kW)$/.exec(value);
  if(power) {
    const engine=translate(field,power[1]!);
    return engine && join([engine,pair(power[2]!)],', ');
  }
  if(/\b(?:N\s*[\/-]\s*A|W\s*\/\s*O)\b/i.test(value)) return null;
  const parts:Text[]=[];
  for(const item of value.split(/(\s*\/\s*|,\s+|,(?!\d))/)) {
    if(item.trim()==='/') parts.push(pair(' / '));
    else if(item.trim()===',') parts.push(pair(', '));
    else {
      const text=token(field,item.trim());
      if(!text) return null;
      parts.push(text);
    }
  }
  return join(parts,'');
}

// One positive configuration only. The caller supplies the vehicle and
// model year separately, and handles any exclusions or unresolved notes.
export function fitmentWording(details:Record<string,string>):Text|null {
  for(const key of Object.keys(details)) {
    if(!Object.hasOwn(labels,key) && key!=='production_from' && key!=='production_to') return null;
  }
  // Earlier observations sometimes filed the powertrain as a generation.
  if(details.generation==='Hybrid' && !details.modification) {
    details={...details,modification:details.generation};
    delete details.generation;
  }
  const result:Text[]=[];
  for(const field of fields) {
    if(!Object.hasOwn(details,field)) continue;
    const parsed=claimFields[field].safeParse(details[field]);
    if(!parsed.success) return null;
    if(!parsed.data) continue;
    const value=translate(field,parsed.data);
    if(!value) return null;
    result.push(join([labels[field],value],' — '));
  }
  const from=claimFields.production_from.safeParse(Object.hasOwn(details,'production_from')?details.production_from:'');
  const to=claimFields.production_to.safeParse(Object.hasOwn(details,'production_to')?details.production_to:'');
  if(!from.success || !to.success || (from.data && to.data && from.data>to.data.padEnd(10,'9'))) return null;
  if(from.data || to.data) {
    const start=from.data?' '+from.data:'',end=to.data?' по '+to.data:'';
    result.push(pair('Выпуск'+(start?' с'+start:'')+end,'Випуск'+(start?' з'+start:'')+end));
  }
  if(!result.length) return pair('Уточните совместимость для вашей комплектации.','Уточніть сумісність для вашої комплектації.');
  const text=join(result,' · ');
  return pair('Может подойти для отдельных версий. '+text.ru+'.','Може підійти для окремих версій. '+text.uk+'.');
}

// Only localized templates can accompany the validated vehicle terms.
// Keep explicit limitations even if the detailed version needs an editor.
export function buyerFitment(details:Record<string,string>,reminder:Text|null,hint:Text|null=null) {
  const wording=fitmentWording(details);
  const text=wording??pair(
    'Перед заказом проверьте версию автомобиля и уточните ограничения для вашей комплектации.',
    'Перед замовленням перевірте версію автомобіля й уточніть обмеження для вашої комплектації.');
  return {...join([text,...(hint?[hint]:[]),...(wording && reminder?[reminder]:[])],' '),needs_review:!wording};
}
