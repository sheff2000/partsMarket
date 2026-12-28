export type RelationScope={
  model:string;year:string;configuration:string;market:string;catalog_code:string;
};
export type ScopeEvidence={ownerBrand:string;reason:string;findings:string};
export type ScopeCopy={ru:string;uk:string};

const emptyScope=():RelationScope=>({model:'',year:'',configuration:'',market:'',catalog_code:''});
const key=(value:string)=>value.trim().replace(/\s+/gu,' ').toLowerCase().replaceAll('ё','е');
const normalize=(value:string)=>key(value).replace(/[–—]/g,'-');
const tokens=(value:string):string[]=>normalize(value).match(/[\p{L}\p{N}]+(?:[.\-][\p{L}\p{N}]+)*/gu)??[];
const unsafe=/[<>{}\[\]@;!?]|https?:|www\.|\b(?:only|except|without|not|requires?|must|unless|exclude[ds]?|fits|fitment|quantity|warning)\b|(?:только|кроме|исключен|не подходит|не примен|обязател|требуется|лишь|без\s|тільки|окрім|потрібно)/iu;

const contextWords=new Map<string,ScopeCopy>([
  ['door',{ru:'дверей',uk:'дверей'}],['doors',{ru:'дверей',uk:'дверей'}],
  ['diesel',{ru:'дизель',uk:'дизель'}],['дизель',{ru:'дизель',uk:'дизель'}],
  ['седан',{ru:'седан',uk:'седан'}],['универсал',{ru:'универсал',uk:'універсал'}],
  ['задняя подвеска',{ru:'задняя подвеска',uk:'задня підвіска'}],
  ['передняя подвеска',{ru:'передняя подвеска',uk:'передня підвіска'}],
]);
const official=new Set('hybrid electric sedan wagon hatchback touring sport comfort executive elegance base typ esh typesh leather navigation sensing sense engine shadow phantom side red limited nippon injector general clarity sport-l'.split(' '));
const markets=new Map<string,ScopeCopy>([
  ['europe',{ru:'Европа',uk:'Європа'}],['европа',{ru:'Европа',uk:'Європа'}],
  ['європа',{ru:'Европа',uk:'Європа'}],['china',{ru:'Китай',uk:'Китай'}],['китай',{ru:'Китай',uk:'Китай'}],
  ['general/china',{ru:'General/China',uk:'General/China'}],
  ['ecuador',{ru:'Эквадор',uk:'Еквадор'}],['эквадор',{ru:'Эквадор',uk:'Еквадор'}],
  ['south africa',{ru:'Южная Африка',uk:'Південна Африка'}],['южная африка',{ru:'Южная Африка',uk:'Південна Африка'}],
  ['gb / ie',{ru:'GB / IE',uk:'GB / IE'}],['us',{ru:'US',uk:'US'}],['usa',{ru:'США',uk:'США'}],
  ['сша',{ru:'США',uk:'США'}],['japan',{ru:'Япония',uk:'Японія'}],['япония',{ru:'Япония',uk:'Японія'}],
]);
const marketWords=[...markets.keys()].sort((a,b)=>b.length-a.length);

// Legacy scope candidates start with a recognizable model, optionally with
// year/brand inverted in the saved catalogue caption. Unknown text remains a
// restriction for review. Future MCP/API fields supply scope separately.
const legacyModel=/^(?:(?<leading>(?:19|20)\d{2})\s+)?(?<model>(?:Honda\s+)?(?:Accord|Civic|CR-V|FR-V|Pilot|Prelude|Odyssey|Fit|Legend|Insight|Clarity|Stream|CRF\s+\d{2,4}\s+[A-Z]|VT\d{2,4}[A-Z0-9]+)(?:\s+(?:Hybrid|Electric))?|(?:Mazda\s+)?(?:CX-\d{1,2}|MX-5(?:\s+Miata)?|BT-50|323|626)|Mazda\s+[236])(?=$|[\s,])/iu;
const modelShape=/^[A-Za-z0-9][A-Za-z0-9 .-]{0,80}$/u;
const yearShape=/^(?:19|20)\d{2}(?:[-–](?:19|20)\d{2})?$/u;
const catalogueShape=/^[A-Za-z0-9][A-Za-z0-9/-]{1,30}$/u;
const configShape=/^[A-Za-zА-Яа-яЁё0-9 .,()/\-]+$/u;

function configurationCopy(value:string):ScopeCopy|null {
  if(!value) return {ru:'',uk:''};
  if(!configShape.test(value) || unsafe.test(value)) return null;
  const phrase=contextWords.get(key(value));
  if(phrase) return phrase;
  const manual=key(value).replace(/\b6 speed manual\b/gu,'');
  if(!manual.trim()) return {ru:'6-ступенчатая МКПП',uk:'6-ступенева МКПП'};
  // OEM trims and codes are kept verbatim. Arbitrary capitalized prose is
  // not a trim code: allow short literal codes, alphanumeric codes, and a
  // closed list of official/common configurations.
  const words=value.match(/[A-Za-zА-Яа-яЁё0-9]+(?:[.\-][A-Za-zА-Яа-яЁё0-9]+)*/gu)??[];
  const allowed=words.every(word=>/^\d+(?:[.,]\d+)?$/u.test(word)
    || /^\d{1,2}\.\d{4}$/u.test(word)
    || /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/u.test(word) && (word.length<=4 || /\d/u.test(word))
    || /^[A-Z0-9]+(?:\.[A-Z0-9]+)+$/u.test(word) && /\d/u.test(word)
    || official.has(key(word)) || contextWords.has(key(word)));
  if(!allowed) {
    if(/\b6 speed manual\b/iu.test(value)) {
      const remaining=value.replace(/\b6 speed manual\b/iu,'').trim();
      const copy=configurationCopy(remaining);
      if(copy) return {ru:copy.ru+' 6-ступенчатая МКПП',uk:copy.uk+' 6-ступенева МКПП'};
    }
    return null;
  }
  const translate=(lang:'ru'|'uk')=>value.replace(/(\d+)\s+Doors?\b/giu,(_,count:string)=>{
    const n=Number(count),few=n%10>=2 && n%10<=4 && !(n%100>=12 && n%100<=14);
    const label=lang==='uk'?few?'двері':'дверей':n===1?'дверь':few?'двери':'дверей';
    return count+' '+label;
  }).replace(/[A-Za-zА-Яа-яЁё]+/gu,word=>contextWords.get(key(word))?.[lang]??word);
  return {ru:translate('ru'),uk:translate('uk')};
}

function marketCopy(value:string):ScopeCopy|null {
  if(!value) return {ru:'',uk:''};
  return markets.get(key(value))??(/^[A-Z]{2,3}(?:\s*\/\s*[A-Z]{2,3})?$/u.test(value)?
    {ru:value,uk:value}:null);
}

export function scopeCopy(scope:RelationScope):ScopeCopy|null {
  const {model,year,configuration,market,catalog_code}=scope;
  if(!modelShape.test(model) || unsafe.test(model) || year && !yearShape.test(year) ||
    catalog_code && (!catalogueShape.test(catalog_code)||unsafe.test(catalog_code))) return null;
  const config=configurationCopy(configuration),region=marketCopy(market);
  if(!config || !region) return null;
  const format=(lang:'ru'|'uk')=>[model,year,config[lang],region[lang],catalog_code].filter(Boolean).join(' · ');
  return {ru:format('ru'),uk:format('uk')};
}

const aliases:Record<string,string[]>={
  europe:['европа','европе','европы','європа'],европа:['europe','европе','европы','європа'],
  європа:['europe','европа','европе'],
  china:['китай','китая'],китай:['china','китая'],ecuador:['эквадор','эквадора','еквадор'],
  эквадор:['ecuador','эквадора','еквадор'],south:['южная','южной'],africa:['африка','африке'],
  южная:['south','южной','південна'],африка:['africa','африке'],південна:['south','южная','южной'],еквадор:['ecuador','эквадор'],diesel:['дизель','дизельная','дизельный','дизельное'],
  дизель:['diesel','дизельная','дизельный','дизельное'],door:['doors','дверей','двери','двері'],doors:['door','дверей','двери','двері'],
  manual:['мкпп','механическая','механической','механічна'],speed:['ступенчатая','ступенчатой','ступеней','ступенева'],
  hybrid:['гибрид','гибридный','гібрид','гібридний'],electric:['электрический','електричний'],
  usa:['сша','us'],сша:['usa','us'],japan:['япония','японии'],япония:['japan','японии'],
  black:['черная','черный','черное','черной','черным','чорна','чорне','чорний'],
  texture:['фактурная','фактурный','фактурной','фактурне'],фактурная:['texture','фактурный','фактурной','фактурне'],
  черная:['black','черный','черное','черной','черным','чорна','чорне','чорний'],
  задняя:['задней','задняя','задня','задній'],передняя:['передней','передняя','передня','передній'],
  подвеска:['подвеске','подвески','підвіска','підвісці','підвіски'],
};
function present(word:string,words:Set<string>) {
  return words.has(word) || (aliases[word]??[]).some(x=>words.has(x)) ||
    /^\d{1,2}\.\d{1,2}$/u.test(word) && (words.has(word+'l') || words.has(word+'л'));
}

// Require the catalogue context in one nearby passage from the saved own
// result. The owner brand can stand in only for the brand token, not for any
// model, year, engine, market or configuration.
export function supportsScope(scope:RelationScope,evidence:ScopeEvidence) {
  if(!scopeCopy(scope)) return false;
  const model=tokens(scope.model);
  const brand=tokens(evidence.ownerBrand);
  const anchor=model.filter(w=>!brand.includes(w));
  const required=[...anchor,...tokens(scope.year),...tokens(scope.configuration),...tokens(scope.market),...tokens(scope.catalog_code)];
  if(!anchor.length || !required.length) return false;
  return [evidence.findings,evidence.reason].some(text=>{
    // Separate catalogue captions must never contribute individual tokens
    // to a fabricated combination. A sentence/semicolon closes one context.
    const passages=text.split(/[;!\n]+|(?<!\d)\.(?=\s+[A-ZА-ЯЁ])/u);
    return passages.some(passage=>{
      const words=tokens(passage);
      const starts=words.flatMap((word,index)=>{
        if(!present(anchor[0]!,new Set([word]))) return [];
        // Distinguish a full model mention from a repeated trim/code word
        // (e.g. Clarity Electric ... (CLARITY ELC)).
        const nearby=new Set(words.slice(index+1,index+anchor.length+2));
        if(anchor.slice(1).some(token=>!present(token,nearby))) return [];
        // A one-digit model such as Mazda 3 is not an arbitrary diagram
        // position. Require the adjacent manufacturer token in this case.
        if(/^\d$/u.test(anchor[0]!) && model.length>1 && !brand.includes(words[index-1]??'')) return [];
        return [index];
      });
      const modelStart=(index:number)=>brand.includes(words[index-1]??'')?index-1:index;
      return starts.some((index,i)=>{
        const previous=starts[i-1],next=starts[i+1];
        let from=Math.max(0,index-12),to=Math.min(words.length,index+30);
        if(previous!==undefined && previous>=from) {
          from=modelStart(index);
          // A leading year immediately before a repeated model can belong
          // to this new caption, unless the caption already supplies its
          // year after the model. Exclude prior free-standing scope tokens.
          const leading=words[from-1]??'';
          const following=words.slice(index+1,Math.min(next??words.length,index+12));
          if(yearShape.test(leading) && !following.some(word=>yearShape.test(word))) from--;
        }
        if(next!==undefined && next<to) {
          to=modelStart(next);
          const leading=words[to-1]??'';
          const afterNext=words.slice(next+1,Math.min(starts[i+2]??words.length,next+12));
          if(yearShape.test(leading) && !afterNext.some(word=>yearShape.test(word))) to--;
        }
        const context=new Set(words.slice(from,to));
        return required.every(token=>present(token,context));
      });
    });
  });
}

function marketSuffix(value:string) {
  const normalized=key(value);
  for(const market of marketWords) {
    if(normalized===market) return {rest:'',market:value};
    if(normalized.endsWith(' '+market)) return {rest:value.slice(0,-market.length).trim(),market:value.slice(-market.length)};
  }
  return {rest:value,market:''};
}

export function legacyScopeCandidate(raw:string) {
  return legacyModel.test(raw.trim());
}
export function splitLegacyScope(raw:string,evidence:ScopeEvidence):{scope:RelationScope;conditions:string}|null {
  if(!raw.trim() || raw.length>300) return null;
  const parts=raw.trim().split(/,\s*|\.\s+/u).map(v=>v.trim()).filter(Boolean);
  const first=parts.shift()??'';
  const model=legacyModel.exec(first);
  if(!model?.groups?.model) return null;
  const scope=emptyScope();
  scope.model=model.groups.model;
  scope.year=model.groups.leading??'';
  let remaining=first.slice(model[0].length).trim();
  if(!scope.year) {
    const year=/(?<![.\d])(?:19|20)\d{2}(?![.\d])/u.exec(remaining);
    if(year) {
      scope.year=year[0];
      remaining=(remaining.slice(0,year.index)+remaining.slice(year.index+year[0].length)).trim().replace(/\s+/gu,' ');
    }
  }
  const market=marketSuffix(remaining);
  remaining=market.rest;
  scope.market=market.market;
  // A catalogue identifier is not a model year or engine dimension.
  const code=/(?:^|\s)([1-9]\d[A-Z][A-Z0-9]{4,}|[A-Z]{2,3}\d[A-Z0-9]{1,4})$/u.exec(remaining);
  if(code?.[1] && !/^(?:\d+AT|\d+MT)$/u.test(code[1])) {
    scope.catalog_code=code[1];
    remaining=remaining.slice(0,code.index).trim();
  }
  scope.configuration=remaining;
  // Region and well-defined catalogue descriptors after a comma can be
  // context. Colour/trim restrictions and arbitrary clauses stay separate.
  const conditions:string[]=[];
  for(const part of parts) {
    if(!scope.market && markets.has(key(part))) scope.market=part;
    else if(!conditions.length && /^(?:Nippon Injector|(?:задняя|передняя) подвеска)$/iu.test(part))
      scope.configuration=[scope.configuration,part].filter(Boolean).join(' ');
    else conditions.push(part);
  }
  return supportsScope(scope,evidence)?{scope,conditions:conditions.join('. ')}:null;
}

export function explicitConditionCopy(value:string,evidence?:ScopeEvidence):ScopeCopy|null {
  const label=key(value).replace(/[.]$/u,'');
  const choices:Record<string,{copy:ScopeCopy;anchors:string[]}>={
    'черная отделка':{copy:{ru:'Указанное исполнение — чёрная отделка.',uk:'Зазначене виконання — чорне оздоблення.'},anchors:['черная']},
    'black texture':{copy:{ru:'Указанное исполнение — чёрная фактурная отделка.',uk:'Зазначене виконання — чорне фактурне оздоблення.'},anchors:['black','texture']},
    'machine gray':{copy:{ru:'Указанное исполнение — Machine Gray.',uk:'Зазначене виконання — Machine Gray.'},anchors:['machine','gray']},
    'дизель':{copy:{ru:'Указано дизельное исполнение.',uk:'Зазначено дизельне виконання.'},anchors:['дизель']},
  };
  const item=choices[label];
  if(!item || !evidence) return null;
  const words=new Set(tokens(evidence.reason+' '+evidence.findings));
  return item.anchors.every(word=>present(word,words))?item.copy:null;
}

// A manager explicitly verifies and translates restrictions that cannot be
// normalized by the server. Both languages must retain exact code/number
// tokens, model and scope; do not accept links or markup in the public copy.
export function retainsConditionTokens(raw:string,scope:RelationScope|null,copy:ScopeCopy) {
  const codeWords=(raw.match(/[A-Za-z0-9]+(?:[.\-/][A-Za-z0-9]+)*/gu)??[])
    .filter(word=>/\d/u.test(word)||/^[A-Z][A-Z0-9]{1,9}$/u.test(word));
  const scopeWords=scope?tokens([scope.model,scope.year,scope.configuration,scope.market,scope.catalog_code].join(' ')):[];
  const meanings:{raw:RegExp;translated:RegExp}[]=[
    {raw:/черн|чёрн|black/iu,translated:/черн|чёрн|чорн|black/iu},
    {raw:/фактур|texture/iu,translated:/фактур|texture/iu},
    {raw:/machine gray/iu,translated:/machine gray/iu},
    {raw:/диаметр|\bdiameter\b/iu,translated:/диаметр|діаметр|\bdiameter\b/iu},
    {raw:/двигател|\bengine\b/iu,translated:/двигател|двигун|\bengine\b/iu},
    {raw:/резьб|\bthread\b/iu,translated:/резьб|різьб|\bthread\b/iu},
    {raw:/штанг|\bbar\b/iu,translated:/штанг|\bbar\b/iu},
    {raw:/комплектност|\bcompleteness\b/iu,translated:/комплектност|комплектніст|комплектност|\bcompleteness\b/iu},
    {raw:/исполнен|\bconfiguration\b/iu,translated:/исполнен|виконан|\bconfiguration\b/iu},
    {raw:/отделк|\btrim\b/iu,translated:/отделк|оздоблен|\btrim\b/iu},
    {raw:/выпуск|\bproduction\b/iu,translated:/выпуск|випуск|\bproduction\b/iu},
    {raw:/сборк|\bassembly\b/iu,translated:/сборк|складан|вузол|\bassembly\b/iu},
    {raw:/реш[её]тк|\bgrille\b/iu,translated:/реш[её]тк|решітк|\bgrille\b/iu},
    {raw:/коробк передач|\btransmission\b/iu,translated:/коробк передач|\btransmission\b/iu},
    {raw:/свер|провер|уточн|подтверд|\b(?:check|verify|confirm)\b/iu,
      translated:/свер|звір|провер|перевір|уточн|подтверд|підтверд|\b(?:check|verify|confirm)\b/iu},

    {raw:/лев[аоеый]|слева|\bleft\b/iu,translated:/лев[аоеый]|слева|лів|зліва|\bleft\b/iu},
    {raw:/прав[аоеый]|справа|\bright\b/iu,translated:/прав[аоеый]|справа|\bright\b/iu},
    {raw:/только|лишь|\bonly\b/iu,translated:/только|лишь|тільки|лише|\bonly\b/iu},
    {raw:/кроме|исключ|\bexcept\b|exclud/iu,translated:/кроме|исключ|крім|окрім|виключ|\bexcept\b|exclud/iu},
    {raw:/(?:^|\s)без\s|\bwithout\b/iu,translated:/(?:^|\s)без\s|\bwithout\b/iu},
    {raw:/(?:^|\s)не\s|\bnot\b/iu,translated:/(?:^|\s)не\s|\bnot\b/iu},
    {raw:/\b(?:before|prior)\b|(?:^|\s)до\s/iu,translated:/\b(?:before|prior)\b|(?:^|\s)до\s/iu},
    {raw:/\b(?:after)\b|(?:^|\s)после\s/iu,translated:/\bafter\b|(?:^|\s)(?:после|після)\s/iu},
  ];
  const required=[...new Set([...codeWords.map(normalize),...scopeWords])];
  return [copy.ru,copy.uk].every(text=>{
    if(!text.trim() || text.length>1500 || /[<>{}\[\]@]|https?:|www\./iu.test(text)) return false;
    const words=new Set(tokens(text).flatMap(word=>[word,...word.split('-')]));
    if(/только|лишь|\bonly\b/iu.test(raw) && /(?:не\s+(?:только|лишь|тільки|лише)|\bnot only\b)/iu.test(text)) return false;
    return required.every(word=>present(word,words)) &&
      meanings.every(rule=>!rule.raw.test(raw)||rule.translated.test(text));
  });
}
