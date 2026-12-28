import type {Request,Response} from 'express';
import type pg from 'pg';
import {z} from 'zod';
import {createHash} from 'node:crypto';
import {rowFilterSchema,rowConditions,importChanges,presentChanges} from './row-filters.js';
import {parseFile,prepareRows,profileSchema,normalize,decimal,currencies,requiredPriceFields} from './parser.js';
type Actor={id:string;sessionId:string;permissions:string[];login:string;display_name:string;superAdmin:boolean};
type Action=(c:pg.PoolClient,req:Request,res:Response,a:Actor)=>Promise<unknown>;
type Route=(method:'get'|'post'|'put'|'delete',path:string,permission:string,action:Action,touchSession?:boolean)=>void;
type ImportProgress={stage:string; processed:number|null; total:number|null; updated_at:number};
type ReportProgress=(stage:string,processed?:number,total?:number)=>void;
type ImportAction=(c:pg.PoolClient,req:Request,res:Response,a:Actor,report:ReportProgress)=>Promise<unknown>;
type Fail=(status:number,message?:string)=>never;
type Audit=(c:pg.PoolClient,a:Actor,event:string,resource:string,id:string)=>Promise<void>;
const uuid=z.uuid();
const text=(max=4000)=>z.string().max(max).default('');
const status=z.enum(['active','disabled']).default('active');
const url=text(2000).refine(v=>{if(!v)return true;try{const u=new URL(v);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{return false;}},'Ссылка должна быть HTTP(S), без учётных данных, query и fragment.');
const capability = z.enum(['unknown','supported','unsupported']).default('unknown');
const capabilities = z.strictObject({
 price_download: capability, price_check: capability, stock_check: capability,
 order_create: capability, order_status: capability,
});
const integrationSchema = z.strictObject({
 api_url: url.refine(Boolean, 'Укажите основную ссылку API.'),
 documentation_url: url,
 auth_method: z.enum(['unknown','none','api_key','basic','oauth2','other']).default('unknown'),
 capabilities: capabilities.prefault({}),
 notes: text(),
});
const supplierSchema = z.strictObject({
 name: z.string().trim().min(1).max(200), status, contacts: text(), website: url, notes: text(),
});
const warehouseSchema = z.strictObject({
 name: z.string().trim().min(1).max(200), external_code: z.string().trim().max(100).nullable().default(null),
 status, location: text(500),
 delivery_days_min: z.number().int().min(0).max(3650).nullable().default(null),
 delivery_days_max: z.number().int().min(0).max(3650).nullable().default(null),
 delivery_cost: z.string().max(30).nullable().default(null),
 delivery_currency: z.union([z.enum(currencies),z.literal('')]).nullable().default(null),
 delivery_notes: text(2000),
}).superRefine((v,c) => {
 if (v.delivery_days_min !== null && v.delivery_days_max !== null && v.delivery_days_max < v.delivery_days_min)
  c.addIssue({code:'custom',message:'Неверный диапазон доставки.'});
 if (v.delivery_cost?.trim() && !v.delivery_currency)
  c.addIssue({code:'custom',message:'Нужна валюта доставки.'});
});
const sourceSchema = z.strictObject({
 name: z.string().trim().min(1).max(200), status, warehouse_id: uuid.nullable().default(null),
 stock_semantics: z.enum(['reported','upper_bound']).default('reported'), stock_note: text(2000),
});
const stateColumns = `state.warehouse_code,state.warehouse_name,state.blocked_by,
 CASE WHEN state.blocked_by IS NULL THEN 'active' ELSE 'disabled' END AS effective_status`;
const runColumns='id,source_id,filename,status,created_by,created_at,published_at,validated_at,supplier_data_at,sheets,config,source_revision,update_mode,total_rows,new_rows,updated_rows,rejected_rows,error,reset_missing_stock,zeroed_stock_rows';
const pageNumber=(value:unknown)=>z.coerce.number().int().min(1).max(100000).default(1).parse(value);
export function registerSuppliers(route:Route,fail:Fail,audit:Audit){
 let importing=false;
 // Live reports are scoped to the initiating session and live only for the HTTP request.
 // The response and persisted import record remain authoritative for transaction success.
 const operations=new Map<string,ImportProgress>();
 route('get','/api/supplier-import-operations/:id','suppliers.import',async(_c,req,_res,a)=>{
  const key=`${a.sessionId}:${uuid.parse(req.params.id)}`;
  return {progress:operations.get(key)??null};
 },false); // Do not lock the session row held by the importing transaction.
 function importRoute(path:string,action:ImportAction,exclusive=true){
  route('post',path,'suppliers.import',async(c,req,res,a)=>{
   if(exclusive && importing)fail(429,'Обрабатывается другой файл. Повторите позже.');
   const operation=req.get('X-Import-Operation');
   const key=operation===undefined?null:`${a.sessionId}:${uuid.parse(operation)}`;
   if(key && operations.has(key))fail(409,'Операция уже выполняется.');
   const progress:ImportProgress={stage:'starting',processed:null,total:null,updated_at:Date.now()};
   if(key){
    operations.set(key,progress);
    const clear=()=>{if(operations.get(key)===progress)operations.delete(key);};
    res.once('finish',clear);res.once('close',clear);
   }
   const report:ReportProgress=(stage,processed,total)=>{
    Object.assign(progress,{stage,processed:processed??null,total:total??null,updated_at:Date.now()});
   };
   if(exclusive)importing=true;
   try{
    const response=await action(c,req,res,a,report);
    report('committing');
    return response;
   }finally{if(exclusive)importing=false;}
  });
 }
 async function supplier(c:pg.PoolClient,id:string){const s=(await c.query('SELECT * FROM supply.suppliers WHERE id=$1',[uuid.parse(id)])).rows[0];if(!s)fail(404);return s;}
 async function source(c:pg.PoolClient,id:string,lock=false){const s=(await c.query(`SELECT * FROM supply.sources WHERE id=$1 ${lock?'FOR UPDATE':''}`,[uuid.parse(id)])).rows[0];if(!s)fail(404);return s;}
 async function editable(c: pg.PoolClient, s: { id: string; supplier_id: string; warehouse_id: string | null }) {
  // Source writes hold its row lock. Shared parent locks order them against disabling a parent.
  await c.query('SELECT id FROM supply.suppliers WHERE id=$1 FOR SHARE', [s.supplier_id]);
  if (s.warehouse_id) await c.query('SELECT id FROM supply.warehouses WHERE id=$1 FOR SHARE', [s.warehouse_id]);
  const state = (await c.query('SELECT blocked_by FROM supply.source_state WHERE id=$1', [s.id])).rows[0];
  const reasons: Record<string,string> = {supplier:'Поставщик отключён.',warehouse:'Склад отключён.',source:'Прайс отключён.'};
  if (state.blocked_by) fail(409, reasons[state.blocked_by]);
 }
 async function integration(c: pg.PoolClient, supplierId: string) {
  return (await c.query('SELECT * FROM supply.supplier_integrations WHERE supplier_id=$1', [supplierId])).rows[0] ?? null;
 }
 async function run(c:pg.PoolClient,id:string){const r=(await c.query(`SELECT ${runColumns},file_id FROM supply.imports WHERE id=$1`,[uuid.parse(id)])).rows[0];if(!r)fail(404);return r;}
 async function result(c:pg.PoolClient,id:string){return (await c.query(`SELECT ${runColumns} FROM supply.imports WHERE id=$1`,[id])).rows[0];}
 async function defaultProfile(c: pg.PoolClient, sourceId: string, lastImportId: string | null) {
  const previous = lastImportId && (await c.query('SELECT config FROM supply.imports WHERE id=$1 AND source_id=$2', [lastImportId, sourceId])).rows[0]?.config;
  const latest = previous ?? (await c.query('SELECT config FROM supply.profiles WHERE source_id=$1 ORDER BY updated_at DESC,name LIMIT 1', [sourceId])).rows[0]?.config;
  const parsed = profileSchema.safeParse(latest);
  return parsed.success ? { ...parsed.data, supplier_data_at: null } : null;
 }
 route('get','/api/suppliers','suppliers.read',async c=>({suppliers:(await c.query('SELECT * FROM supply.suppliers ORDER BY name,id')).rows}));
 route('post','/api/suppliers','suppliers.manage',async (c,req,_res,actor) => {
  const d = supplierSchema.parse(req.body);
  const {id} = (await c.query(`INSERT INTO supply.suppliers(name,status,contacts,website,notes)
   VALUES($1,$2,$3,$4,$5) RETURNING id`, [d.name,d.status,d.contacts,d.website,d.notes])).rows[0];
  await audit(c,actor,'supply.supplier.created','supplier',id);
  return {id};
 });
 route('put','/api/suppliers/:id','suppliers.manage',async (c,req,_res,actor) => {
  const id = uuid.parse(req.params.id), d = supplierSchema.parse(req.body);
  const result = await c.query(`UPDATE supply.suppliers SET name=$2,status=$3,contacts=$4,website=$5,notes=$6,
   updated_at=clock_timestamp() WHERE id=$1`, [id,d.name,d.status,d.contacts,d.website,d.notes]);
  if (!result.rowCount) fail(404);
  await audit(c,actor,'supply.supplier.updated','supplier',id);
  return {id};
 });
 route('get','/api/suppliers/:id','suppliers.read',async (c,req) => {
  const s = await supplier(c,uuid.parse(req.params.id));
  const warehouses = (await c.query('SELECT * FROM supply.warehouses WHERE supplier_id=$1 ORDER BY name,id',[s.id])).rows;
  const sources = (await c.query(`SELECT s.*,${stateColumns} FROM supply.sources s
   JOIN supply.source_state state ON state.id=s.id WHERE s.supplier_id=$1 ORDER BY s.name,s.id`,[s.id])).rows;
  return {supplier:s,warehouses,sources,integration:await integration(c,s.id)};
 });
 route('get','/api/suppliers/:id/integration','suppliers.read',async (c,req) => {
  const {id} = await supplier(c,uuid.parse(req.params.id));
  return {integration:await integration(c,id)};
 });
 route('put','/api/suppliers/:id/integration','suppliers.manage',async (c,req,_res,actor) => {
  const {id} = await supplier(c,uuid.parse(req.params.id));
  const d = integrationSchema.parse(req.body);
  await c.query(`INSERT INTO supply.supplier_integrations(supplier_id,api_url,documentation_url,auth_method,capabilities,notes)
   VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(supplier_id) DO UPDATE SET api_url=EXCLUDED.api_url,
   documentation_url=EXCLUDED.documentation_url,auth_method=EXCLUDED.auth_method,
   capabilities=EXCLUDED.capabilities,notes=EXCLUDED.notes,updated_at=clock_timestamp()`,
   [id,d.api_url,d.documentation_url,d.auth_method,d.capabilities,d.notes]);
  await audit(c,actor,'supply.integration.saved','supplier',id);
  return {integration:await integration(c,id)};
 });
 route('delete','/api/suppliers/:id/integration','suppliers.manage',async (c,req,_res,actor) => {
  const {id} = await supplier(c,uuid.parse(req.params.id));
  await c.query('DELETE FROM supply.supplier_integrations WHERE supplier_id=$1',[id]);
  await audit(c,actor,'supply.integration.removed','supplier',id);
  return {integration:null};
 });
 for (const existing of [false,true]) {
  route(existing?'put':'post',`/api/suppliers/:id/warehouses${existing?'/:warehouseId':''}`,'suppliers.manage',async (c,req,_res,actor) => {
   const {id:supplierId} = await supplier(c,uuid.parse(req.params.id));
   const d = warehouseSchema.parse(req.body);
   let cost: string | null;
   try { cost = decimal(d.delivery_cost ?? '', '.'); } catch { fail(400,'Некорректная стоимость доставки.'); }
   const values = [supplierId,d.name,d.external_code||null,d.status,d.location,d.delivery_days_min,
    d.delivery_days_max,cost,d.delivery_currency||null,d.delivery_notes];
   const row = existing
    ? (await c.query(`UPDATE supply.warehouses SET name=$2,external_code=$3,status=$4,location=$5,
       delivery_days_min=$6,delivery_days_max=$7,delivery_cost=$8,delivery_currency=$9,delivery_notes=$10
       WHERE supplier_id=$1 AND id=$11 RETURNING id,code`,[...values,uuid.parse(req.params.warehouseId)])).rows[0]
    : (await c.query(`INSERT INTO supply.warehouses(supplier_id,name,external_code,status,location,delivery_days_min,
       delivery_days_max,delivery_cost,delivery_currency,delivery_notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id,code`,values)).rows[0];
   if (!row) fail(404);
   await audit(c,actor,'supply.warehouse.saved','warehouse',row.id);
   return row;
  });
 }
 for (const existing of [false,true]) {
  route(existing?'put':'post',existing?'/api/supplier-sources/:id':'/api/suppliers/:id/sources','suppliers.manage',async (c,req,_res,actor) => {
   const d = sourceSchema.parse(req.body);
   const old = existing ? await source(c,uuid.parse(req.params.id),true) : null;
   const supplierId = old?.supplier_id ?? uuid.parse(req.params.id);
   await supplier(c,supplierId);
   if (d.warehouse_id && !(await c.query('SELECT 1 FROM supply.warehouses WHERE id=$1 AND supplier_id=$2',[d.warehouse_id,supplierId])).rowCount)
    fail(400,'Склад другого поставщика недоступен.');
   if (old && old.warehouse_id !== d.warehouse_id &&
     (await c.query('SELECT 1 FROM supply.draft_rows WHERE source_id=$1 LIMIT 1',[old.id])).rowCount)
    fail(409,'У прайса уже сохранены позиции. Для другого склада создайте отдельный прайс.');
   const values = [supplierId,d.name,d.status,d.warehouse_id,d.stock_semantics,d.stock_note];
   const {id} = (old
    ? await c.query(`UPDATE supply.sources SET name=$2,status=$3,warehouse_id=$4,stock_semantics=$5,stock_note=$6,
       archived_at=NULL,revision=revision+1 WHERE supplier_id=$1 AND id=$7 RETURNING id`,[...values,old.id])
    : await c.query(`INSERT INTO supply.sources(supplier_id,name,status,warehouse_id,stock_semantics,stock_note,identity_mode,update_mode)
       VALUES($1,$2,$3,$4,$5,$6,'composite','merge') RETURNING id`,values)).rows[0];
   await audit(c,actor,'supply.source.saved','source',id);
   return {id};
  });
 }
 route('delete','/api/supplier-sources/:id','suppliers.manage',async (c,req,_res,actor) => {
  const {id} = await source(c,uuid.parse(req.params.id),true);
  const files = (await c.query('SELECT DISTINCT file_id FROM supply.imports WHERE source_id=$1',[id])).rows.map(row => row.file_id);
  await c.query('DELETE FROM supply.sources WHERE id=$1',[id]);
  await c.query(`DELETE FROM supply.files f WHERE id=ANY($1::uuid[])
   AND NOT EXISTS(SELECT 1 FROM supply.imports i WHERE i.file_id=f.id)`,[files]);
  await audit(c,actor,'supply.source.deleted','source',id);
  return {id};
 });
 route('get','/api/supplier-sources/:id','suppliers.read',async (c,req) => {
  const id = uuid.parse(req.params.id);
  const s = (await c.query(`SELECT s.*,${stateColumns} FROM supply.sources s
   JOIN supply.source_state state ON state.id=s.id WHERE s.id=$1`,[id])).rows[0];
  if (!s) fail(404);
  return {source:s, default_profile:await defaultProfile(c,id,s.last_import_id), profiles:(await c.query('SELECT * FROM supply.profiles WHERE source_id=$1 ORDER BY updated_at DESC,name',[id])).rows,
   imports:(await c.query(`SELECT ${runColumns} FROM supply.imports WHERE source_id=$1 ORDER BY created_at DESC,id LIMIT 20`,[id])).rows};
 });
 route('get','/api/supplier-sources/:id/imports','suppliers.read',async(c,req)=>{const s=await source(c,uuid.parse(req.params.id)),page=pageNumber(req.query.page);return {imports:(await c.query(`SELECT ${runColumns} FROM supply.imports WHERE source_id=$1 ORDER BY created_at DESC,id LIMIT 20 OFFSET $2`,[s.id,(page-1)*20])).rows,total:Number((await c.query('SELECT count(*) FROM supply.imports WHERE source_id=$1',[s.id])).rows[0].count),page,page_size:20};});
 importRoute('/api/supplier-sources/:id/imports/upload',async(c,req,_res,a,report)=>{
  const s=await source(c,uuid.parse(req.params.id),true);await editable(c,s);
  const filename=z.string().min(1).max(200).regex(/^[^\x00-\x1f/\\]+\.(csv|xls|xlsx)$/i).parse(req.query.filename);
  if(!Buffer.isBuffer(req.body)||req.body.length<1)fail(400,'Файл пуст.');
  report('storing_file');
  const file=(await c.query('INSERT INTO supply.files(content,sha256) VALUES($1,$2) RETURNING id',[req.body,createHash('sha256').update(req.body).digest('hex')])).rows[0];
  const id=(await c.query('INSERT INTO supply.imports(source_id,file_id,filename,created_by,source_revision,update_mode) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[s.id,file.id,filename,a.id,s.revision,s.update_mode])).rows[0].id;
  const storedProfile = await defaultProfile(c,s.id,s.last_import_id);
  const uploadConfig = profileSchema.parse({
   profile_name:'Новый формат', sheet:'Sheet1', header_row:1, mapping:{}, ...storedProfile,
   encoding:req.query.encoding ?? storedProfile?.encoding ?? 'utf8',
   delimiter:req.query.delimiter ?? storedProfile?.delimiter ?? '', supplier_data_at:null,
  });
  report('reading_file');
  let parsed;try{parsed=await parseFile(req.body,filename,uploadConfig,true);}catch(e){parsed={error:e instanceof Error?e.message:'Не удалось прочитать файл.',sheets:[]};}
  report('saving_preview');
  await c.query("UPDATE supply.imports SET sheets=$2,status=$3,error=$4,config=$5 WHERE id=$1",[id,JSON.stringify(parsed.sheets??[]),parsed.error?'invalid':'uploaded',parsed.error??null,uploadConfig]);
  await c.query('UPDATE supply.sources SET last_attempt_at=clock_timestamp() WHERE id=$1',[s.id]);await audit(c,a,'supply.import.uploaded','import',id);return result(c,id);
 });
 route('get','/api/supplier-imports/:id','suppliers.read',async(c,req)=>{const r=await run(c,uuid.parse(req.params.id));return {run:await result(c,r.id),errors:(await c.query('SELECT row_number,error,raw_fields FROM supply.import_rows WHERE run_id=$1 AND error IS NOT NULL ORDER BY row_number LIMIT 100',[r.id])).rows,preview:(await c.query('SELECT row_number,raw_fields,data,error FROM supply.import_rows WHERE run_id=$1 ORDER BY row_number LIMIT 20',[r.id])).rows};});
 route('get','/api/supplier-imports/:id/file','suppliers.read',async (c,req,res) => {
  const file = (await c.query(`SELECT i.filename,f.content FROM supply.imports i
   JOIN supply.files f ON f.id=i.file_id WHERE i.id=$1`,[uuid.parse(req.params.id)])).rows[0];
  if (!file) fail(404);
  res.set({'Content-Type':'application/octet-stream',
   'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`});
  return {download:file.content};
 });
 route('post','/api/supplier-imports/:id/recheck','suppliers.import',async (c,req,_res,actor) => {
  z.strictObject({}).parse(req.body);
  const initial = await run(c,uuid.parse(req.params.id));
  const s = await source(c,initial.source_id,true);
  await editable(c,s);
  const original = await run(c,initial.id);
  if (!original.sheets.length) fail(409,'Этот файл не удалось прочитать. Загрузите новый файл.');
  const {id} = (await c.query(`INSERT INTO supply.imports(source_id,file_id,filename,created_by,source_revision,update_mode,
   sheets,config,supplier_data_at) VALUES($1,$2,$3,$4,$5,'merge',$6,$7,$8) RETURNING id`,
   [s.id,original.file_id,original.filename,actor.id,s.revision,JSON.stringify(original.sheets),original.config,original.supplier_data_at])).rows[0];
  await c.query('UPDATE supply.sources SET last_attempt_at=clock_timestamp() WHERE id=$1',[s.id]);
  await audit(c,actor,'supply.import.recheck','import',id);
  return result(c,id);
 });
 importRoute('/api/supplier-imports/:id/validate',async(c,req,_res,a,report)=>{
  const initial=await run(c,uuid.parse(req.params.id));const s=await source(c,initial.source_id,true);await editable(c,s);const r=await run(c,initial.id);
  if(!['uploaded','invalid','ready'].includes(r.status))fail(409,'Этот запуск уже завершён. Загрузите файл заново.');
  if(r.source_revision!==s.revision){await c.query("UPDATE supply.imports SET status='superseded',error='После загрузки настройки или позиции прайса изменились. Повторите проверку файла.' WHERE id=$1",[r.id]);return result(c,r.id);}
  const p=profileSchema.parse(req.body);
  if(p.supplier_data_at&&new Date(p.supplier_data_at).getTime()>Date.now())fail(400,'Дата данных не может быть в будущем.');
  if (p.mapping.supplier_id !== undefined || p.mapping.warehouse !== undefined)
   fail(400,'Склад задаётся в настройках прайса. Для позиции используются бренд и артикул.');
  if (requiredPriceFields.some(field => p.mapping[field] === undefined))
   fail(400,'Сопоставьте бренд, артикул, название и закупочную цену.');
  if ((p.default_currency && !currencies.some(currency => currency === p.default_currency)) ||
      (p.mapping.currency === undefined && !p.default_currency))
   fail(400,'Выберите колонку валюты или укажите общую валюту USD, EUR или UAH.');
  // Alternate formats may move columns but must keep the same identity components.
  const previous=s.last_import_id?(await c.query('SELECT config FROM supply.imports WHERE id=$1',[s.last_import_id])).rows[0]?.config:null;
  if (previous && (s.identity_mode !== 'composite' || previous.mapping.warehouse !== undefined))
   fail(409,'У этого прайса прежний формат ключа. Создайте отдельный прайс с текущими правилами.');
  if (previous && (previous.mapping.packaging !== undefined) !== (p.mapping.packaging !== undefined))
   fail(409,'Сохраните сопоставление упаковки таким же, как при предыдущей загрузке.');
  report('reading_file');
  const f=(await c.query('SELECT content FROM supply.files WHERE id=$1',[r.file_id])).rows[0];let parsed;
  try{parsed=await parseFile(f.content,r.filename,p);}catch(e){parsed={error:e instanceof Error?e.message:'Не удалось прочитать файл.',sheets:[],rows:[]};}
  report('checking_rows');
  const prepared = prepareRows(parsed.rows ?? [], p, 'composite', s.warehouse_id, true);
  const rejected = prepared.filter(row => row.error !== null).length;
  let error = parsed.error ?? null;
  if (!error && prepared.length > 150_000) error = 'Превышен лимит 150000 строк.';
  if (!error && prepared.length === 0) error = 'Нет строк данных.';
  if (!error && prepared.length === rejected) error = 'Нет корректных строк для сохранения. Причины указаны в списке отклонённых строк.';
  report('staging_rows',0,prepared.length);
  await c.query('DELETE FROM supply.import_rows WHERE run_id=$1',[r.id]);
  for(let i=0;i<prepared.length;i+=500){
   await c.query(`INSERT INTO supply.import_rows(run_id,row_number,raw_fields,identity,data,error,article_search) SELECT $1,x.row_number,x.raw_fields,x.identity,x.data,x.error,x.article_search FROM jsonb_to_recordset($2::jsonb) AS x(row_number integer,raw_fields jsonb,identity text,data jsonb,error text,article_search text)`,[r.id,JSON.stringify(prepared.slice(i,i+500))]);
   report('staging_rows',Math.min(i+500,prepared.length),prepared.length);
  }
  report('comparing_rows');
  const counts=(await c.query(`SELECT count(*) FILTER(WHERE d.id IS NULL)::int AS new_rows,count(*) FILTER(WHERE d.id IS NOT NULL)::int AS updated_rows FROM supply.import_rows r LEFT JOIN supply.draft_rows d ON d.source_id=$2 AND d.identity=r.identity WHERE r.run_id=$1 AND r.error IS NULL`,[r.id,s.id])).rows[0];
  await c.query('UPDATE supply.imports SET status=$2,config=$3,sheets=$10,validated_at=clock_timestamp(),supplier_data_at=$4,total_rows=$5,new_rows=$6,updated_rows=$7,rejected_rows=$8,error=$9 WHERE id=$1',[r.id,error?'invalid':'ready',p,p.supplier_data_at,prepared.length,counts.new_rows,counts.updated_rows,rejected,error,JSON.stringify(parsed.sheets??[])]);
  if (!error) await c.query('INSERT INTO supply.profiles(source_id,name,config) VALUES($1,$2,$3) ON CONFLICT(source_id,name) DO UPDATE SET config=EXCLUDED.config,updated_at=clock_timestamp()',[s.id,p.profile_name,{...p,supplier_data_at:null}]);
  await audit(c,a,'supply.import.validated','import',r.id);return result(c,r.id);
 });
 importRoute('/api/supplier-imports/:id/apply',async(c,req,_res,a,report)=>{
  const initial=await run(c,uuid.parse(req.params.id));const s=await source(c,initial.source_id,true);await editable(c,s);const r=await run(c,initial.id);
  if(r.status!=='ready')fail(409,'Сначала успешно проверьте файл.');
  const d = z.strictObject({expected_rows:z.number().int().min(1), reset_missing_stock:z.boolean().default(true)}).parse(req.body);
  if(r.source_revision!==s.revision){await c.query("UPDATE supply.imports SET status='superseded',error='Прайс изменился после проверки. Проверьте файл повторно.' WHERE id=$1",[r.id]);return result(c,r.id);}
  if(d.expected_rows!==r.total_rows)fail(409,'Число строк не совпало с проверенным.');
  const olderFile = await c.query(`SELECT 1 FROM supply.imports previous JOIN supply.files last_file ON last_file.id=previous.file_id
   JOIN supply.files current_file ON current_file.id=$2 WHERE previous.id=$1 AND current_file.created_at<last_file.created_at`,
   [s.last_import_id,r.file_id]);
  if (olderFile.rowCount) fail(409,'Этот файл старше последнего сохранённого файла. Загрузите актуальный прайс.');
  // Snapshot only nonaccepted rows; accepted rows capture their previous quantity in ON CONFLICT.
  // The source lock and enclosing transaction keep comparison, values and reset policy consistent.
  report('comparing_stock');
  await c.query(`UPDATE supply.draft_rows draft SET previous_stock=draft.stock,
   import_change=CASE WHEN EXISTS (SELECT 1 FROM supply.import_rows incoming
    WHERE incoming.run_id=$2 AND incoming.identity=draft.identity) THEN 'rejected' ELSE 'missing' END
   WHERE draft.source_id=$1 AND NOT EXISTS (SELECT 1 FROM supply.import_rows incoming
    WHERE incoming.run_id=$2 AND incoming.identity=draft.identity AND incoming.error IS NULL)`,[s.id,r.id]);
  report('saving_positions');
  await c.query(`INSERT INTO supply.draft_rows AS draft(source_id,identity,raw_fields,data,brand,category,article_search,purchase_price,rrp,stock,currency,last_import_id,import_change)
   SELECT $2,identity,raw_fields,data,NULLIF(data->>'brand',''),NULLIF(data->>'category',''),article_search,(data->>'purchase_price')::numeric,(data->>'rrp')::numeric,(data->>'stock')::numeric,data->>'currency',$1,'new' FROM supply.import_rows WHERE run_id=$1 AND error IS NULL
   ON CONFLICT(source_id,identity) DO UPDATE SET previous_stock=draft.stock,
    import_change=CASE WHEN draft.stock IS NULL OR EXCLUDED.stock IS NULL THEN 'unknown'
     WHEN EXCLUDED.stock>draft.stock THEN 'increased' WHEN EXCLUDED.stock<draft.stock THEN 'decreased' ELSE 'unchanged' END,
    raw_fields=EXCLUDED.raw_fields,data=EXCLUDED.data,brand=EXCLUDED.brand,category=EXCLUDED.category,article_search=EXCLUDED.article_search,purchase_price=EXCLUDED.purchase_price,rrp=EXCLUDED.rrp,stock=EXCLUDED.stock,currency=EXCLUDED.currency,active=true,last_seen_at=clock_timestamp(),last_import_id=EXCLUDED.last_import_id`,[r.id,s.id]);
  const resetMissingStock = Boolean(s.last_import_id && d.reset_missing_stock);
  let zeroedStockRows = 0;
  if (resetMissingStock) {
   report('resetting_stock');
   // A single transaction replaces present quantities and resets only rows without a valid replacement.
   // Preserve the original fields, the last observation and the catalog link for absent rows.
   const zeroed = await c.query(`UPDATE supply.draft_rows AS draft
    SET stock=0, data=jsonb_set(draft.data,'{stock}','"0"'::jsonb,true)
    WHERE draft.source_id=$1 AND draft.stock IS DISTINCT FROM 0
    AND NOT EXISTS (SELECT 1 FROM supply.import_rows AS incoming
                    WHERE incoming.run_id=$2 AND incoming.identity=draft.identity AND incoming.error IS NULL)`, [s.id,r.id]);
   zeroedStockRows = zeroed.rowCount ?? 0;
  }
  report('updating_history');
  await c.query("UPDATE supply.imports SET status='published',published_at=clock_timestamp(),reset_missing_stock=$2,zeroed_stock_rows=$3 WHERE id=$1",[r.id,resetMissingStock,zeroedStockRows]);
  await c.query('UPDATE supply.sources SET revision=revision+1,last_success_at=clock_timestamp(),last_import_id=$2,supplier_data_at=$3 WHERE id=$1',[s.id,r.id,r.supplier_data_at]);
  await audit(c,a,'supply.import.published','import',r.id);return result(c,r.id);
 },false);
 route('get','/api/supplier-sources/:id/rows','suppliers.read',async(c,req,_res,actor)=>{
  // Keep the rows, their comparison summary and last-import metadata from the same applied file.
  const s = (await c.query('SELECT * FROM supply.sources WHERE id=$1 FOR SHARE',[uuid.parse(req.params.id)])).rows[0];
  if (!s) fail(404);
  const q = rowFilterSchema.safeExtend({page:z.string().optional()}).parse(req.query);
  const canReadCatalog=actor.permissions.includes('catalog.read');
  if(q.link_state!=='all'&&!canReadCatalog)fail(403);
  const page=pageNumber(q.page), {values:params,where,baseWhere,stopWordsWhere}=rowConditions(s.id,q);
  const state=(await c.query('SELECT * FROM supply.source_state WHERE id=$1',[s.id])).rows[0];
  const matching=stopWordsWhere?`count(*) FILTER(WHERE ${stopWordsWhere})`:'count(*)';
  const counts=(await c.query(`SELECT count(*) AS before_stop_words,${matching} AS total FROM supply.draft_rows d WHERE ${baseWhere}`,params)).rows[0];
  const total=Number(counts.total),stopWordsExcluded=Number(counts.before_stop_words)-total;
  const rows=(await c.query(`SELECT d.* FROM supply.draft_rows d WHERE ${where} ORDER BY d.id LIMIT 50 OFFSET $${params.length+1}`,[...params,(page-1)*50])).rows;
  if(canReadCatalog&&rows.length){
   const links=(await c.query(`WITH selected AS (
     SELECT l.* FROM supply.part_links l WHERE l.draft_row_id=ANY($1::uuid[])
    ), counts AS (
     SELECT l.part_id,count(DISTINCT d.source_id) FILTER(WHERE d.source_id<>$2)::int AS other_sources_count
     FROM supply.part_links l JOIN supply.draft_rows d ON d.id=l.draft_row_id
     WHERE l.part_id IN(SELECT part_id FROM selected) GROUP BY l.part_id
    ) SELECT l.draft_row_id,l.part_id,p.name AS part_name,b.name AS part_brand_name,n.number AS part_number,
      COALESCE(counts.other_sources_count,0) AS other_sources_count
     FROM selected l JOIN catalog.parts p ON p.id=l.part_id JOIN catalog.brands b ON b.id=p.brand_id
     JOIN catalog.part_numbers n ON n.id=p.primary_number_id LEFT JOIN counts ON counts.part_id=l.part_id`,[rows.map(row=>row.id),s.id])).rows;
   const byId=new Map(links.map(link=>[link.draft_row_id,link]));
   for(const row of rows)Object.assign(row,byId.get(row.id)??{part_id:null,other_sources_count:0});
  }
  const grouped = (await c.query(`SELECT import_change,count(*)::int AS count,
    count(*) FILTER(WHERE stock=0 AND import_change=ANY($2::text[]))::int AS zero
    FROM supply.draft_rows WHERE source_id=$1 GROUP BY import_change`,[s.id,presentChanges])).rows;
  const changeSummary = Object.fromEntries(importChanges.map(change=>[change,0])) as Record<string,number>;
  changeSummary.zero = 0;
  for (const group of grouped) {
   changeSummary[group.import_change] = group.count;
   changeSummary.zero += group.zero;
  }
  return {rows,total,stop_words_excluded:stopWordsExcluded,page,page_size:50,source_id:s.id,supplier_id:s.supplier_id,warehouse_id:s.warehouse_id,warehouse_code:state?.warehouse_code??null,eligible:state?.blocked_by===null,
   last_import_id:s.last_import_id,last_success_at:s.last_success_at,change_summary:changeSummary,
   brands:(await c.query('SELECT DISTINCT brand FROM supply.draft_rows WHERE source_id=$1 AND brand IS NOT NULL ORDER BY brand LIMIT 1000',[s.id])).rows.map(r=>r.brand),categories:(await c.query('SELECT DISTINCT category FROM supply.draft_rows WHERE source_id=$1 AND category IS NOT NULL ORDER BY category LIMIT 1000',[s.id])).rows.map(r=>r.category)};
 });
}
