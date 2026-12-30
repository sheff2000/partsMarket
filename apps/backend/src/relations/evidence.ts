import { explicitConditionCopy, retainsConditionTokens, scopeCopy, supportsScope,
  type RelationScope, type ScopeEvidence } from './scope.js';
export type { RelationScope } from './scope.js';

export const supportedKinds=['original','replaced_by','replaces','alternative','pair','same_assembly'] as const;
export type SupportedKind=typeof supportedKinds[number];
export const supported=(kind:string):kind is SupportedKind=>supportedKinds.includes(kind as SupportedKind);
const basisKinds:Record<SupportedKind,string>={
  original:'oe_cross',replaced_by:'manufacturer_replacement',replaces:'manufacturer_replacement',
  alternative:'catalog_alternative',pair:'paired',same_assembly:'same_scheme',
};

// The article is a strict code. Do not ignore zeros, internal spaces or
// punctuation when deciding if a page mentions this exact number.
function numberPattern(number:string) {
  const escape=number.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return '(?<![\\p{L}\\p{N}])(?<![\\p{L}\\p{N}][-./])'+escape+
    '(?![\\p{L}\\p{N}]|[-./][\\p{L}\\p{N}])';
}
export function mentionsNumber(text:string,number:string) {
  return !!number.trim() && new RegExp(numberPattern(number),'iu').test(text);
}
function originalAnchor(findings:string,number:string) {
  const label='(?:\\b(?:OE|OEM)\\b(?:\\s+(?:number|no\\.?|номер))?|оригинальный номер|оригінальний номер)';
  return !!number.trim() && new RegExp(label+'\\s*[:#№]?\\s*'+numberPattern(number),'iu').test(findings);
}

type ReplacementKind='replaced_by'|'replaces';
const explicit:Record<Exclude<SupportedKind,ReplacementKind>,RegExp>={
  original:/\b(?:OE|OEM|original equipment|original part)\b|оригинальн|оригінальн/iu,
  alternative:/аналог|взаимозаменяем|альтернатив|\b(?:alternative|interchange|cross reference)\b/iu,
  pair:/парн\p{L}*\s+(?:деталь|сторон|номер|крыл|панел)|противоположн\p{L}*\s+(?:сторон|крыл|детал)|\b(?:opposite side|paired part)\b/iu,
  same_assembly:/схем|одн\p{L}*\s+узл|позици|\b(?:same assembly|same diagram|diagram)\b/iu,
};
const ambiguous=/не (?:установ|подтверж|определ|ясно|совпада|является|подходит|заменяет|относится|аналог)|неизвест|предполож|под вопросом|противореч|расхожд|\b(?:unconfirmed|uncertain|not confirmed|conflict|possibly|not original|not compatible|not a replacement|not paired)\b/iu;

const replaces='(?:supersedes|replaces|заменяет|заменил[аи]?|замінює|замінив(?:ла)?|заміняє)';
const replacedBy='(?:(?:(?:is|was)\\s+)?(?:superseded by|replaced by)|замен[её]н(?:а|о|ы)?\\s+на|замінен(?:ий|а|е|о)\\s+на|замінився\\s+на)';
const articleLabel='(?:(?:part(?: number)?|number|артикул|номер)\\s*[:#№]?\\s+)?';
const replacementUncertainty=/\?|\b(?:may|might|could|if|not|never|incorrect|erroneous|wrong)\b|возможн|может замен|може замін|не (?:замен|замін)/iu;

// A replacement is an ordered pair, from the old number to the new one.
// A complete pair may appear in either grammatical direction. A standalone
// catalogue label can identify the other number on the exact owner's page.
function hasReplacement(kind:ReplacementKind,text:string,ownerNumbers:string[],target:string,contradiction=false) {
  const active=kind==='replaces';
  const other=numberPattern(target);
  for(const owner of ownerNumbers) {
    const current=numberPattern(owner);
    const newer=active?current:other,older=active?other:current;
    if(new RegExp(newer+'\\s+'+replaces+'\\s+'+articleLabel+older,'iu').test(text)
      || new RegExp(older+'\\s+'+replacedBy+'\\s+'+articleLabel+newer,'iu').test(text)) return true;
  }
  const label=active
    ? '(?:'+replaces+'|(?:previous|old) (?:part )?number|прежний номер|предыдущий номер|старый номер|попередній номер|старий номер)'
    : '(?:'+replacedBy+'|new (?:part )?number|новый номер|новий номер)';
  const subject='(?:(?:this|current)\\s+(?:part|number)\\s+)?';
  // A label surrounded by other assertions is insufficient positive evidence,
  // but an opposite label at a sentence/line boundary still warrants review.
  const start=contradiction?'(?:^|[.!?;:\\r\\n])\\s*(?:[-–—•*]\\s+)?':'^';
  const end=contradiction?'':'\\s*\\.?\\s*$';
  return new RegExp(start+'\\s*'+subject+label+'\\s*[:#№]?\\s*'+articleLabel+other+end,'iu').test(text);
}

function uncertainReplacement(text:string,numbers:string[]) {
  const prose=numbers.reduce((value,number)=>value.replace(new RegExp(numberPattern(number),'giu'),' '),text);
  return replacementUncertainty.test(prose);
}

export function evidenceOfRole(input:{
  kind:string;reason:string;findings:string;target_number:string;source_origin:string;
  sameBrand:boolean;guidance:unknown;owner_number?:string;page_number?:string;
}) {
  if(!supported(input.kind)||!input.reason.trim()||ambiguous.test(input.reason)||ambiguous.test(input.findings)) return false;
  const kind=input.kind;
  if(!['manufacturer','catalog','dealer'].includes(input.source_origin)) return false;
  if(kind==='replaced_by' || kind==='replaces') {
    const owners=[...new Set([input.owner_number,input.page_number].filter((n):n is string=>!!n?.trim()))];
    const target=input.target_number;
    const opposite=kind==='replaces'?'replaced_by':'replaces';
    if(!input.sameBrand || !owners.length || !target.trim() ||
      [input.findings,input.reason].some(text=>uncertainReplacement(text,[...owners,target]) || hasReplacement(opposite,text,owners,target,true)) ||
      !hasReplacement(kind,input.findings,owners,target)) return false;
  }
  const data=input.guidance;
  if(data && typeof data==='object' && Object.keys(data).length) {
    const guidance=data as {certainty?:string;basis_kind?:string};
    return guidance.certainty==='confirmed' && guidance.basis_kind===basisKinds[kind]
      && mentionsNumber(input.findings,input.target_number);
  }
  // Old observations were not required to name their evidence type. Accept
  // only if the saved page explicitly mentions the exact related article
  // and the reason identifies the role. No new web search is performed.
  if(kind==='replaced_by' || kind==='replaces') return true;
  return mentionsNumber(input.findings,input.target_number) &&
    (explicit[kind].test(input.reason) || (kind==='original' && originalAnchor(input.findings,input.target_number)));
}

type Copy={ru:string;uk:string};
const buyer:Record<SupportedKind,Copy>={
  original:{ru:'Сверьте оригинальный номер и совместимость по VIN.',uk:'Звірте оригінальний номер і сумісність за VIN.'},
  replaced_by:{ru:'Сверьте направление замены и применимость по VIN.',uk:'Звірте напрямок заміни та застосовність за VIN.'},
  replaces:{ru:'Сверьте направление замены и применимость по VIN.',uk:'Звірте напрямок заміни та застосовність за VIN.'},
  alternative:{ru:'Перед заказом уточните совместимость и оригинальный номер.',uk:'Перед замовленням уточніть сумісність та оригінальний номер.'},
  pair:{ru:'Сверьте сторону установки и исполнение.',uk:'Звірте сторону встановлення та виконання.'},
  same_assembly:{ru:'Сверьте схему и позицию. Комплектность уточняйте отдельно.',uk:'Звірте схему та позицію. Комплектність уточнюйте окремо.'},
};

// Legacy notes often contain only neutral instructions to verify a part
// number. Restriction-bearing prose, measurements, codes and negative
// statements must remain with the source for review by an editor.
const neutralWords=new Set(`
  сверить сверьте сверять сверяется сверка сверки проверка проверку проверки проверяется проверить проверьте
  проверитьcя уточнить уточняйте уточнение уточнения уточняется необходима необходим требуется требуют
  требует обязательна обязательно следует перед при заказом заказе выборе подборе подбор подбора
  по с и или на для в номеру номера номер номером номеров оригинала оригинальный оригинального оригинальному
  каталожный каталожного каталожному каталожным каталожное каталогу каталога каталогах каталоге
  соответствие соответствия сопоставление сопоставления сопоставлению кросс кросса кроссу
  соответствию соответствие совместимость совместимости применяемость применяемости применимость применимости
  vin oe oem артикулу артикула артикул артикулом артикулы модели модель исполнения исполнение
  детали деталь деталью запчасти конкретного конкретной автомобиля авто
  сторона стороны сторону установка установки расположение расположения
  схема схеме схемы схему позиция позиции позицию узел узле
  замены замена направления направление уточнять отдельно перед покупкой
`.trim().split(/\s+/u));

// Closed translations of additional checks. Each entry preserves the
// complete instruction, including the specific components to compare.
const checks=new Map<string,Copy>([
  ['сверить двигатель, контур охлаждения, патрубки и номер снятой детали',{
    ru:'Сверьте двигатель, контур охлаждения, патрубки и номер снятой детали.',
    uk:'Звірте двигун, контур охолодження, патрубки та номер знятої деталі.'}],
  ['проверить vin и исполнение системы охлаждения',{
    ru:'Проверьте VIN и исполнение системы охлаждения.',
    uk:'Перевірте VIN і виконання системи охолодження.'}],
  ['сопоставить комплектацию и конструкцию по vin',{
    ru:'Сверьте комплектацию и конструкцию по VIN.',
    uk:'Звірте комплектацію та конструкцію за VIN.'}],
  ['сверить комплектацию, рынок и номер по vin',{
    ru:'Сверьте комплектацию, рынок и номер по VIN.',
    uk:'Звірте комплектацію, ринок і номер за VIN.'}],
  ['проверить по vin, рынку поставки и комплектации автомобиля',{
    ru:'Проверьте VIN, рынок поставки и комплектацию автомобиля.',
    uk:'Перевірте VIN, ринок постачання та комплектацію автомобіля.'}],
  ['сверить год и исполнение по vin',{
    ru:'Сверьте год и исполнение по VIN.',
    uk:'Звірте рік і виконання за VIN.'}],
  ['сверить по vin и схеме конкретного автомобиля',{
    ru:'Сверьте VIN и схему конкретного автомобиля.',
    uk:'Звірте VIN і схему конкретного автомобіля.'}],
  ['проверить по vin и схеме',{
    ru:'Проверьте VIN и схему.',
    uk:'Перевірте VIN і схему.'}],
  ['проверить совместимость по vin',{
    ru:'Проверьте совместимость по VIN.',
    uk:'Перевірте сумісність за VIN.'}],
  ['сверить диаметр',{
    ru:'Сверьте диаметр.',uk:'Звірте діаметр.'}],
  ['сверить диаметр штанги',{
    ru:'Сверьте диаметр штанги.',uk:'Звірте діаметр штанги.'}],
  ['проверить резьбу и узел',{
    ru:'Проверьте резьбу и узел.',uk:'Перевірте різьбу та вузол.'}],
  ['сравнить отделку и комплектность',{
    ru:'Сравните отделку и комплектность.',uk:'Порівняйте оздоблення та комплектність.'}],
  ['сверить дату выпуска',{
    ru:'Сверьте дату выпуска.',uk:'Звірте дату випуску.'}],
  ['сверить место сборки',{
    ru:'Сверьте место сборки.',uk:'Звірте місце складання.'}],
  ['подтвердить исполнение решётки',{
    ru:'Уточните исполнение решётки.',uk:'Уточніть виконання решітки.'}],
  ['подтвердить замену по vin',{
    ru:'Подтвердите замену по VIN.',uk:'Підтвердьте заміну за VIN.'}],
  ['сверить vin и исполнение коробки передач',{
    ru:'Сверьте VIN и исполнение коробки передач.',uk:'Звірте VIN і виконання коробки передач.'}],
]);
const internalPrefixes=new Set(['сопоставление по каталогу','кросс по каталогу']);

function translatedChecks(conditions:string):Copy|null {
  const sentences=conditions.trim().toLowerCase().split(/[.!?]+/u)
    .map(sentence=>sentence.trim().replace(/\s+/gu,' ')).filter(Boolean)
    .filter(sentence=>!internalPrefixes.has(sentence));
  const copies=sentences.map(sentence=>checks.get(sentence));
  if(!copies.length || copies.some(copy=>!copy)) return null;
  return {ru:copies.map(copy=>copy!.ru).join(' '),uk:copies.map(copy=>copy!.uk).join(' ')};
}

function conditionsCopy(kind:string,conditions:string,evidence?:ScopeEvidence):Copy|null {
  if(!supported(kind)) return null;
  if(!conditions.trim()) return buyer[kind];
  const explicit=explicitConditionCopy(conditions,evidence);
  if(explicit) return {ru:explicit.ru+' '+buyer[kind].ru,uk:explicit.uk+' '+buyer[kind].uk};
  if(/[\d<>{}\[\]@]|https?:|www\./iu.test(conditions)) return null;
  const translated=translatedChecks(conditions);
  if(translated) return translated;
  const words=conditions.toLowerCase().match(/[\p{L}]+/gu)??[];
  if(!words.length || words.some(word=>!neutralWords.has(word))) return null;
  const text=words.join(' ');
  // Specific side/scheme/assembly checks belong to their own roles. Other
  // kinds must keep such extra conditions for manual translation.
  if(!['pair','same_assembly'].includes(kind) && /сторон|схем|позици|узл|установк|расположен/iu.test(text)) return null;
  if(!['replaces','replaced_by'].includes(kind) && /направлен|замен/iu.test(text)) return null;
  return buyer[kind];
}

// Scope is displayed as the source's catalogue context. It does not claim
// that the relation is valid only in this configuration or in every other one.
export function relationCopy(kind:string,conditions:string,scope?:RelationScope|null,evidence?:ScopeEvidence):Copy|null {
  if(!supported(kind)) return null;
  const verification=conditionsCopy(kind,conditions,evidence);
  if(!verification) return null;
  if(!scope) return verification;
  if(!evidence || !supportsScope(scope,evidence)) return null;
  const caption=scopeCopy(scope);
  if(!caption) return null;
  const context:Record<SupportedKind,Copy>={
    same_assembly:{ru:'Схема узла',uk:'Схема вузла'},
    pair:{ru:'Парная деталь в каталожном исполнении',uk:'Парна деталь у каталожному виконанні'},
    replaces:{ru:'Контекст замены по каталогу',uk:'Контекст заміни за каталогом'},
    replaced_by:{ru:'Контекст замены по каталогу',uk:'Контекст заміни за каталогом'},
    original:{ru:'Сопоставление оригинального номера в каталоге',uk:'Зіставлення оригінального номера в каталозі'},
    alternative:{ru:'Контекст альтернативы по каталогу',uk:'Контекст альтернативи за каталогом'},
  };
  const prefix=context[kind];
  const vin=kind==='pair'||kind==='same_assembly'?{ru:' Сверьте применимость по VIN.',uk:' Звірте застосовність за VIN.'}:{ru:'',uk:''};
  return {ru:prefix.ru+': '+caption.ru+'. '+verification.ru+vin.ru,uk:prefix.uk+': '+caption.uk+'. '+verification.uk+vin.uk};
}

export function validateManagerRelationCopy(kind:string,rawConditions:string,copy:Copy,scope:RelationScope|null) {
  return supported(kind) && retainsConditionTokens(rawConditions,scope,copy);
}
