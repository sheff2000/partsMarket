import { sameIdentifiers } from '../preview/translations.js';

export type EditorialCopy={name:string;aliases:string[];short_description:string;description:string};

// Keep this expression in sync with content.copy_safe in migration 0048.
// Domains use ordinary public suffixes; numeric dimensions and dotted
// numeric article variants remain valid plain text.
const suffix='com|org|net|info|biz|name|pro|edu|gov|mil|int|shop|store|online|site|xyz|parts|auto|tech|cloud|io|ai|co|me|tv|app|dev|eu|ua|ru|uk|de|jp|cn|pl|fr|it|es|us|ca|au|by|kz|su|nl|cz|se|kr|tr|tw|рф|укр|xn--[a-z0-9-]+';
const domain=String.raw`[a-z0-9а-яёіїєґ](?:[a-z0-9а-яёіїєґ-]*[a-z0-9а-яёіїєґ])?`;
const invalidCopy=new RegExp([
  String.raw`(?:https?|ftps?|mailto|tel)[ \t]*:|www[ \t]*[.]`,
  String.raw`(?:${domain}[.])+(?:${suffix})(?![a-z0-9а-яёіїєґ-])`,
  String.raw`(?:${domain}[.])+(?:[a-z]{2,24}|xn--[a-z0-9-]+)[/:?#]`,
  String.raw`[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,24}(?![a-z0-9-])`,
  String.raw`</?[a-z][a-z0-9:-]*(?:[ \t\r\n]+[^<>]*)?[ \t\r\n]*/?>|<!--|<!doctype|<!\[CDATA\[`,
  String.raw`\[[^\]\r\n]+\][ \t]*(?:\(|\[)`,
  String.raw`(^|[\r\n])[ \t]{0,3}#{1,6}[ \t]+|\*\*[^*\r\n]+\*\*|__[^_\r\n]+__`,
].join('|'),'iu');

export const copyFormatError='В названии, описаниях и синонимах допустим обычный текст без внешних ссылок, HTML и разметки Markdown. Ссылки сохраняйте в источниках.';
export const translationFormatError='Перевод должен сохранять исходные сведения, числа, обозначения и абзацы. Проверьте русскую и украинскую версии.';

export function copySafe(copy:EditorialCopy) {
  const fields=[copy.name,...copy.aliases,copy.short_description,copy.description];
  return !invalidCopy.test(fields.join('\n').normalize('NFKC').replace(/[\u200b\u200c\u200d\ufeff]/gu,''));
}

function paragraphs(value:string) {
  return value.trim().split(/\n(?:[ \t]*\r?\n)+/u).filter(Boolean).length;
}

// A translated claim keeps the original technical identifiers. Editorial
// aliases can use different wording and need not repeat untranslated aliases.
export function copyTranslationSafe(original:EditorialCopy,translated:EditorialCopy) {
  for(const field of ['name','short_description','description'] as const) {
    if(Boolean(original[field].trim())!==Boolean(translated[field].trim()) ||
      !sameIdentifiers(original[field],translated[field])) return false;
  }
  return paragraphs(original.description)===paragraphs(translated.description);
}
