import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createHash } from 'node:crypto';
export const currencies = ['USD', 'EUR', 'UAH'] as const;
export const requiredPriceFields = ['brand', 'article', 'name', 'purchase_price'] as const;
export const fields = ['supplier_id','brand','article','article_with_separators','name','purchase_price','rrp','stock','currency','category','warehouse','packaging'] as const;
export const profileSchema = z.strictObject({
 profile_name:z.string().trim().min(1).max(100),sheet:z.string().min(1).max(200),header_row:z.number().int().min(1).max(100),
 mapping:z.partialRecord(z.enum(fields),z.number().int().min(0).max(127)),
 default_currency:z.string().regex(/^([A-Z]{3})?$/).default(''),decimal_separator:z.enum(['.',',']).default('.'),
 encoding:z.enum(['utf8','windows-1251']).default('utf8'),delimiter:z.enum(['',',',';','\t']).default(''),
 supplier_data_at:z.iso.datetime({offset:true}).nullable().default(null)
}).superRefine((v,c)=>{if(new Set(Object.values(v.mapping)).size!==Object.keys(v.mapping).length)c.addIssue({code:'custom',message:'Колонка сопоставлена несколько раз.'});});
export type Profile = z.infer<typeof profileSchema>;
export type ParsedRow = {row_number:number;raw_fields:string[];types:string[];formatted:string[];formula_columns:number[]};
export type Parsed = {error?:string;sheets:unknown[];rows:ParsedRow[]};
let parsing = false;
export async function parseFile(content:Buffer, filename:string, config?:Profile, preview = !config):Promise<Parsed> {
 if(parsing) throw new Error('Парсер занят. Повторите позже.');
 parsing=true;
 try {
  return await new Promise((resolve,reject)=>{
   const worker=fork(fileURLToPath(new URL('./parser-worker.mjs',import.meta.url)),[],{execArgv:['--max-old-space-size=512'],stdio:['ignore','ignore','ignore','ipc'],env:{}});
   const timer=setTimeout(()=>{worker.kill('SIGKILL');reject(new Error('Превышено время чтения файла (60 секунд).'));},60000);
   worker.once('message',(result:Parsed)=>{clearTimeout(timer);resolve(result);});
   worker.once('error',()=>{clearTimeout(timer);reject(new Error('Не удалось запустить обработку файла.'));});
   worker.once('exit',(code)=>{clearTimeout(timer);if(code!==0)reject(new Error('Превышен лимит памяти или файл повреждён.'));});
   worker.send({base64:content.toString('base64'),extension:filename.split('.').pop()?.toLowerCase(),config,preview});
  });
 } finally {parsing=false;}
}
// Only case/edge whitespace normalization, never remove zeros, punctuation or confusable letters.
export const normalize = (v:string) => v.normalize('NFC').trim().toUpperCase();
export function decimal(value:string,separator:'.'|','):string|null {
 if(!value.trim())return null;
 const v=value.trim();
 const pattern=separator==='.' ? /^\d{1,14}(?:\.\d{1,6})?$/ : /^\d{1,14}(?:,\d{1,6})?$/;
 if(!pattern.test(v))throw Error('Ожидается неотрицательное число (до 6 знаков после разделителя, без группировки).');
 const [whole,fraction='']=v.replace(',','.').split('.');
 return `${whole!.replace(/^0+(?=\d)/,'')}${fraction?'.'+fraction:''}`;
}
export function prepareRows(rows:ParsedRow[],profile:Profile,identityMode:string,warehouseId:string|null, strictPrice = false) {
 const output=rows.map(row=>{
  const data:Record<string,string|null>=Object.fromEntries(fields.map(f=>[f,null]));
  const errors:string[]=[];
  for(const field of fields){const i=profile.mapping[field];if(i!==undefined){
   if(i>=row.raw_fields.length)errors.push(`Нет колонки: ${field}.`);
   data[field]=row.raw_fields[i] === '' ? null : row.raw_fields[i] ?? null;
   if(row.formula_columns.includes(i)) errors.push(`Формула/ошибка в колонке ${field}; нужен буквальный результат.`);
   if(['article','article_with_separators','supplier_id','brand','warehouse','packaging'].includes(field)&&row.types[i]==='n') {
    // A formatted numeric identifier is preserved including a leading-zero mask; unsafe long numbers are rejected.
    data[field]=row.formatted[i] ?? row.raw_fields[i] ?? null;
    if(!Number.isSafeInteger(Number(row.raw_fields[i])))errors.push(`Небезопасный числовой идентификатор ${field}; передайте текстом.`);
   }
  }}
  for(const f of ['purchase_price','rrp','stock'])try{data[f]=decimal(data[f]??'', row.types[profile.mapping[f as 'purchase_price' | 'rrp' | 'stock'] ?? -1] === 'n' ? '.' : profile.decimal_separator);}catch{errors.push(`Некорректное число: ${f}.`);}
  data.currency=(data.currency?.trim()||profile.default_currency)||null;
  if(data.currency&&!/^[A-Z]{3}$/.test(data.currency))errors.push('Валюта: требуется явный трёхбуквенный код.');
  if((data.purchase_price!==null||data.rrp!==null)&&!data.currency)errors.push('У цены должна быть валюта.');
  if (strictPrice) {
   for (const field of ['name', 'purchase_price'] as const) {
    if (!data[field]?.trim()) errors.push(field === 'name' ? 'Не указано название.' : 'Не указана закупочная цена.');
   }
   if (!currencies.some(currency => currency === data.currency)) errors.push('Укажите валюту USD, EUR или UAH.');
  }
  // article_with_separators is optional source data, never an identity or search key.
  const keyFields=identityMode==='supplier_id'?['supplier_id']:['brand','article'];
  for(const f of keyFields)if(!data[f]?.trim())errors.push(`Для идентичности обязательно поле ${f}.`);
  // Include both source's fixed warehouse and row-level warehouse/packaging context.
  const identity=createHash('sha256').update(JSON.stringify([identityMode,warehouseId,...keyFields.map(f=>f==='supplier_id'?(data[f]??'').normalize('NFC').trim():normalize(data[f]??'')),normalize(data.warehouse??''),normalize(data.packaging??'')])).digest('hex');
  return {row_number:row.row_number,raw_fields:row.raw_fields,data,identity,article_search:data.article==null?null:normalize(data.article),error:errors.join(' ')||null};
 });
 const counts = new Map<string, number>();
 for (const row of output) {
  if (!row.error) counts.set(row.identity, (counts.get(row.identity) ?? 0) + 1);
 }
 for (const row of output) {
  if (!row.error && (counts.get(row.identity) ?? 0) > 1) row.error = 'Неоднозначный повтор ключа в файле.';
 }
 return output;
}
