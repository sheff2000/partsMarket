// A legacy Codex result has the page identity and an observation, but no
// dedicated claim describing the function. Accept a clear product title
// from that exact page. These phrases describe the part itself.
const engineRadiator=/\b(?:engine (?:cooling )?radiator|radiator[, ]+engine cooling|motorkühl(?:ung|er)|radiador (?:de )?(?:refrigeración del )?motor|chłodnica silnika)\b|радиатор\s+(?:системы\s+)?охлаждения\s+двигателя|радіатор\s+(?:системи\s+)?охолодження\s+двигуна/iu;
const otherRadiator=/\b(?:inverter|intercooler|condenser|oil cooler|transmission cooler|charge air cooler)\b|инвертор|інвертор|интеркулер|інтеркулер|конденсор|радиатор кондиционера|радіатор кондиціонера|радиатор (?:масла|акпп)|наддув/iu;
const frontWing=/\b(?:front\s+(?:(?:left|right|lh|rh)\s+)?(?:fender|wing)|(?:fender|wing)[, ]+(?:(?:left|right|lh|rh)\s+)?front|panel[, ]*\(?(?:left|right)\)?[, ]*fender[, ]*front)\b|(?:передн\p{L}*\s+(?:(?:лев\p{L}*|прав\p{L}*)\s+)?крыл\p{L}*|крыл\p{L}*\s+(?:(?:лев\p{L}*|прав\p{L}*)\s+)?передн\p{L}*)/iu;
const inverterRadiator=/\b(?:inverter (?:cooling )?radiator|radiator[, ]+(?:for )?inverter|inverter cooler)\b|радиатор\s+(?:охлаждения\s+)?инвертора|радіатор\s+(?:охолодження\s+)?інвертора/iu;
const chargeRadiator=/\b(?:charge air cooler|intercooler)\b|радиатор\s+охлаждения\s+наддувочного\s+воздуха|радіатор\s+охолодження\s+наддувного\s+повітря|интеркулер|інтеркулер/iu;
const frontReinforcement=/\b(?:front\s+bumper\s+(?:reinforcement|impact bar|reinforcement bar)|(?:reinforcement|reinforcement bar|bar)[, ]+front\s+bumper)\b|усилител\p{L}*\s+(?:переднего\s+бампера|бампера\s+переднего)|підсилювач\p{L}*\s+(?:переднього\s+бампера|бампера\s+переднього)/iu;
const neighbouring=/\b(?:bracket|support|retainer|liner|shield|mount|trim|bolt|screw|clip|cap|cover|hose|pipe|fan)\b|кронштейн|опора|креплен|держател|подкрыл|накладк|болт|винт|шланг|патрубок|вентилятор|крышк/iu;
const negation=/\b(?:not|except|possible|similar|alternative)\b|не (?:подходит|является|подтвержден)|аналог|возможн[оа]|предполож/iu;

export const engineName='Радиатор охлаждения двигателя';
export function requiresEngineEvidence(proposed:string,canonical:string) {
  return canonical===engineName && ['радиатор охлаждения','радиатор системы охлаждения'].includes(proposed.toLowerCase());
}

export function legacyTitleSupports(type:string,title:string) {
  if(!title || negation.test(title)) return false;
  if(type===engineName) return engineRadiator.test(title) && !otherRadiator.test(title) && !neighbouring.test(title);
  if(type==='Радиатор охлаждения инвертора') return inverterRadiator.test(title) && !neighbouring.test(title);
  if(type==='Радиатор охлаждения наддувочного воздуха') return chargeRadiator.test(title) && !neighbouring.test(title);
  if(type==='Усилитель бампера переднего') return frontReinforcement.test(title) && !neighbouring.test(title);
  if(type==='Крыло переднее') return frontWing.test(title) && !neighbouring.test(title);
  // Exact canonical wording is conservative for other types. No stemming
  // or fuzzy search is allowed to decide whether the part has this function.
  const escaped=type.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('(?<![\\p{L}\\p{N}])'+escaped+'(?![\\p{L}\\p{N}])','iu').test(title);
}
