import { z } from 'zod';
import { copySafe, copyFormatError } from './copy-quality.js';
import { sameIdentifiers } from '../preview/translations.js';

const paragraph=(limit:number)=>z.string().trim().max(limit)
  .refine(value=>!value.includes('\0')).transform(value=>value.replace(/\s+/gu,' '));
export const templateLanguage=z.strictObject({
  name:paragraph(200),
  short_description:paragraph(400),
  purpose:paragraph(600),
  features:paragraph(600),
  checks:paragraph(400),
});
export const templatePayload=z.strictObject({ru:templateLanguage,uk:templateLanguage});
export type TemplatePayload=z.infer<typeof templatePayload>;
export const typeRevision=z.string().regex(/^[1-9]\d{0,18}$/);
export const templateRevision=z.union([z.literal('0'),typeRevision]);
export const typeTemplateDraft=templatePayload.extend({type_revision:typeRevision,revision:templateRevision});

export type LocalizedCopy={name:string;short_description:string;description:string};
export type GeneratedCopy={ru:LocalizedCopy;uk:LocalizedCopy};

export function renderTypeTemplate(template:TemplatePayload):GeneratedCopy {
  const language=(key:'ru'|'uk'):LocalizedCopy=>{
    const item=template[key];
    const uk=key==='uk';
    const vin=uk?'Звірте повний артикул і застосовність до вашого автомобіля за VIN.'
      :'Сверьте полный артикул и применимость к вашему автомобилю по VIN.';
    const sections=[(uk?'Призначення':'Назначение')+'\n'+item.purpose];
    if(item.features) sections.push((uk?'Особливості':'Особенности')+'\n'+item.features);
    sections.push((uk?'Перед замовленням':'Перед заказом')+'\n'+[item.checks,vin].filter(Boolean).join(' '));
    return {name:item.name,short_description:item.short_description,description:sections.join('\n\n')};
  };
  return {ru:language('ru'),uk:language('uk')};
}

export function templateFormatError(template:TemplatePayload,approve:boolean):string|null {
  const copy=renderTypeTemplate(template);
  if(Object.values(copy).some(value=>!copySafe({...value,aliases:[]}))) return copyFormatError;
  if(!approve) return null;
  if(Object.values(template).some(value=>!value.name || !value.short_description || !value.purpose))
    return 'Для утверждения заполните название, краткое описание и назначение на русском и украинском.';
  const fields=['name','short_description','purpose','features','checks'] as const;
  if(fields.some(field=>Boolean(template.ru[field])!==Boolean(template.uk[field]) ||
      !sameIdentifiers(template.ru[field],template.uk[field])))
    return 'Сверьте обе версии: разделы, числа и технические обозначения должны соответствовать друг другу.';
  return null;
}
