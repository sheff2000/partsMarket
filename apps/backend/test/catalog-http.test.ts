import { consolidateModels } from '../src/fitment/consolidate.js';
import { batchHints } from '../src/specifications/hints.js';
import { vocabulary, searchVocabulary } from '../src/specifications/vocabulary.js';
import { specificationReport } from '../src/specifications/report.js';
import { catalog as storefront, image as publicImage, query as storeQuery } from '../src/storefront/catalog.js';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { startBridge } from '../src/mcp/bridge.js';
import { card as mcpCard, list as mcpList } from '../src/mcp/read.js';
import { typeSocket } from '../src/mcp/contract.js';
import { contextFor, dictionary, recentPaths, draftValues, recordSources } from '../src/enrichment/drafts.js';
import { vehicleVocabulary } from '../src/fitment/vocabulary.js';
import { planFitment } from '../src/fitment/plan.js';
import { applyReviewedNotes } from '../src/fitment/actions.js';
import { fitmentReport } from '../src/fitment/report.js';
import { processFitmentJob } from '../src/fitment/worker.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import pg from 'pg';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { provisionRuntimeRole } from '../src/cli/provision-runtime.js';
import { createClient } from '../src/db/client.js';
import { applyMigrations } from '../src/db/migrations.js';
import { runtimeDatabaseConfig } from '../src/db/runtime.js';
import { hashPassword } from '../src/password.js';

type Json = Record<string, any>;
type Result = { status: number; data: Json; text: string; headers: Headers };
const database = `partsmarket_test_${randomUUID().replaceAll('-', '')}`;
const password = randomBytes(16).toString('hex');
let admin: pg.Client;
let db: pg.Client;
let pool: pg.Pool;
let server: Server;
let origin: string;
let created = false;
let connected = false;
let ownerId: string;
let passwordHash: string;
let owner: Browser;
const researchRequests: Json[] = [];
const claudeRequests: Json[] = [];
let researchKey = '', claudeKey = '';
const mockResearch = {
  anthropic: { read: async () => claudeKey, save: async (key:string)=>{claudeKey=key;} },
  credentials: { read: async () => researchKey, save: async (value: string) => { researchKey = value; } },
  request: async (url: string | URL | Request, init?: RequestInit) => {
    if (url === 'https://api.anthropic.com/v1/messages') {
      assert.equal(new Headers(init?.headers).get('x-api-key'),claudeKey);
      assert.equal(new Headers(init?.headers).get('authorization'),null);
      claudeRequests.push(JSON.parse(String(init?.body)));
      if(Array.isArray(claudeRequests.at(-1)?.messages[0].content))
        return Response.json({stop_reason:'end_turn',usage:{input_tokens:100,output_tokens:50},content:[{type:'text',text:JSON.stringify({
          found:true,label:'1A',certainty:'high',reason:'Метка без нуля',left:100,top:200,right:500,bottom:600})}]});
      const {brand,part_number}=JSON.parse(claudeRequests.at(-1)!.messages[0].content);
      const source={source_name:'Каталог',original_name:'Filter',findings:'Фильтр',url:'https://example.org/filter',
        brand,number:part_number,origin:'catalog'};
      const result={name:'Фильтр',aliases:[],short_description:'Описание',description:'',uncertainty:'',
        sources:[source,{...source,url:'https://invented.example/'}]};
      return Response.json({stop_reason:'end_turn',usage:{input_tokens:100,output_tokens:50},content:[
        {type:'web_search_tool_result',content:[{type:'web_search_result',url:source.url}]},
        {type:'text',text:JSON.stringify(result)}]});
    }
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + researchKey);
    const body = JSON.parse(String(init?.body));
    researchRequests.push(body);
    await delay(250);
    if(body.text.format.name==='part_localization') {
      const phrases=JSON.parse(body.input).map(({id,source}:Json)=>({id,text:source.replace('Только','Лише')})).reverse();
      return Response.json({status:'completed',usage:{input_tokens:100,output_tokens:50},
        output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({phrases})}]}]});
    }
    if(body.text.format.name==='part_locate') return Response.json({status:'completed',usage:{input_tokens:100,output_tokens:50},
      output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({
        found:true,label:'01A',certainty:'high',reason:'Видна линия',left:100,top:200,right:500,bottom:600})}]}]});
    const specs = body.text.format.name==='part_specifications';
    const pages = ['https://example.org/part','https://example.org/manual'];
    const material={kind:'diagram',source_url:pages[0]+'#position',caption:'Фильтр',view:'',group_name:'Масляная система',
      title:'Узел фильтра',code:'A1',configuration:'F1',callout:'03A',note:'Сверить на схеме'};
    const car={make:'Example',model:'Delta',generation:'II',modification:'Hybrid',year_from:'2021',year_to:'2023',
      basis:'Таблица по полному номеру и модельным годам',checks:['trim'],restriction:'',
      market:'EU',verdict:'fits',note:'Тест',production_from:'2020-09',production_to:'2023-06-30',engine:'ABC',body:'',
      trim:'',transmission:'',drive:'',equipment:'',source_url:pages[0]};
    const knownCar={...car,make:'hONda',model:'ACCORD',generation:'ii',market:'USA',trim:'EXL',year_from:'2025',year_to:'2025',
      production_from:'',production_to:'',engine:'2.0 hybrid',modification:''};
    const other={brand:'Related Brand',number:'NEW-01',name:'Фильтр',conditions:'Только EU',reason:'Таблица замен',
      kind:'replaced_by',quantity:'',source_url:pages[0]+'#position'};
    const result = body.text.format.name==='part_vehicle_copy' ? {
      ru:{description:'Модель',advice:'Сверьте VIN',seo_title:'Модель',seo_description:''},
      uk:{description:'Модель',advice:'Звірте VIN',seo_title:'Модель',seo_description:''},
      sources:[{url:pages[0],source_name:'EPC',original_name:'Car',findings:'Модель'}],uncertainty:'',
    } : body.text.format.name==='part_relations' ? {
      sources:[{url:pages[0],source_name:'EPC',original_name:'Filter',findings:'Замена номера'}],uncertainty:'',
      relations:[other,other,{...other,kind:'original',brand:'OE Test',number:'000-123',reason:'OE cross'},
        {...other,kind:'hardware',number:'BOLT-2',quantity:'2'},
        {...other,brand:JSON.parse(body.input).brand,number:'SELF-ALIAS'},
        {...other,number:'BAD',source_url:'https://invented.example/'},{...other,number:''}],
    } : body.text.format.name==='part_fitment' ? {
      sources:pages.map(url=>({url,source_name:'EPC',original_name:'Filter',findings:'Условия для Delta',
        brand:JSON.parse(body.input).brand,number:JSON.parse(body.input).part_number,origin:'catalog'})),uncertainty:'Сверить годы',
      vehicles:JSON.parse(body.input).part_number==='FIT-AUTO' ? [
        {...car,make:'Aster',model:'Roadstar',note:'',equipment:'С особым ограничением',year_to:'2021'},
        {...car,make:'Aster',model:'Roadstar',note:'',equipment:'С особым ограничением',year_to:'2021',source_url:pages[1]},
        {...car,make:'Aster',model:'Roadstar',note:'Только после изменения конструкции',year_from:'2023'},
      ] : JSON.parse(body.input).part_number==='FIT-REFERENCE' ? [
        {...car,make:'Hyundai',model:'Ioniq 5 N',year_from:'2025',year_to:'2026',trim:'',note:'Версия N'},
        {...car,make:'Hyundai',model:'Ioniq 5',year_from:'2025',year_to:'2026',verdict:'uncertain',source_url:pages[1]},
        {...car,make:'Hyundai',model:'Ioniq 5 N',year_from:'',year_to:'',production_from:'2024-04-19',production_to:'2025-04-03'},
        {...car,make:'Hyundai',model:'Ioniq 5 N',year_from:'2025',year_to:'',production_to:'',source_url:pages[1]},
      ] : JSON.parse(body.input).part_number==='FIT-LOOKUP' ? [
        knownCar,{...knownCar,market:'US',trim:'EX L'},
        {...knownCar,market:'Canada',trim:'S, SL, SV',modification:'2.5 S, SL, SV',engine:'2.5L L4 бензин'},
        {...knownCar,market:'',trim:'',generation:''},
        {...knownCar,market:'',trim:'Sport',generation:'',verdict:'uncertain'},
        {...knownCar,year_from:'2026',year_to:'2026'},
        {...knownCar,make:'unrelated',model:'OTHER',generation:'ii',market:'US',trim:'EXL',verdict:'excluded'},
      ] : [car,{...car,verdict:'excluded',source_url:pages[1],year_from:'2023'},car,
        {...car,source_url:'https://invented.example/'},{...car,year_to:'2019'}],
    } : body.text.format.name==='part_media' ? {
      sources:[{url:pages[0],source_name:'Test',original_name:'Filter',findings:'Две позиции',
        brand:JSON.parse(body.input).brand,number:JSON.parse(body.input).part_number,origin:'catalog'}],uncertainty:'',
      materials:[material,{...material,callout:'04'},material,{...material,source_url:'https://fabricated.example/'}],
    } : specs ? {
      sources:pages.map((url,i)=>({url,source_name:'Source '+i,original_name:'Lamp',findings:'Voltage '+(i?24:12)})),
      uncertainty:'Проверьте напряжение.',
      attributes:[
        {parameter:'Напряжение',value:'12',unit:'В',source_urls:[pages[0]+'#lamp',pages[0], 'https://example.org/unknown']},
        {parameter:'Напряжение',value:'24',unit:'В',source_urls:[pages[1]]},
        {parameter:'Мощность',value:'2',unit:'Вт',source_urls:['https://example.org/unknown']},
        {parameter:' длина ',value:'45,00',unit:'mm',source_urls:[pages[0]]},
        {parameter:'Цвет',value:'',unit:'',source_urls:pages},
      ],
    } : !body.tools ? {name:'Фільтр',aliases:[],short_description:'Опис',description:''} : {
      sources: [{ url: researchRequests.length === 3 ? 'https://fabricated.example/' : 'https://example.org/part',
        source_name: 'Test source', original_name: 'Filter', findings: 'Test data' }], uncertainty: '',
      ...(body.text.format.name === 'part_text' ? { name: 'Фільтр', aliases: [], short_description: 'Опис', description: '' }
        : { part_type: 'Фильтр', category_paths: [['Двигатель','Фильтры']], changes:[
          {path:['Двигатель'],parent:[],name:'Двигатель и системы',reason:'Объединить узлы'},
          {path:['Двигатель'],parent:['Двигатель'],name:'Цикл',reason:'Недопустимо'}] }),
    };
    if(result.vehicles && body.text.format.schema.properties.vehicles.items.required.includes('year_basis')) {
      for(const row of result.vehicles) {
        const {year_from:from,year_to:to}=row;
        const year_basis=!from&&!to?'production':!from||!to?'open':from===to?'listed':'range';
        const period=year_basis==='range'?from+'–'+to:from||to;
        Object.assign(row,{year_basis,basis:'Таблица по полному номеру '+period});
      }
    }
    if(result.relations && body.text.format.schema.properties.relations.items.required.includes('certainty')) {
      const {brand,part_number}=JSON.parse(body.input);
      for(const source of result.sources!) Object.assign(source,{brand,number:part_number,origin:'catalog'});
      for(const row of result.relations) Object.assign(row,{certainty:'confirmed',basis_kind:
        row.kind==='original'?'oe_cross':row.kind==='hardware'?'explicit_installation':'manufacturer_replacement'});
      if(body.text.format.schema.properties.relations.items.required.includes('scope'))
        for(const row of result.relations) Object.assign(row,{scope:{model:'',year:'',configuration:'',market:'',catalog_code:''}});
    }
    if(body.text.format.name==='part_classification' && body.text.format.schema.required.includes('certainty')) {
      const {brand,part_number}=JSON.parse(body.input);
      for(const source of result.sources!) Object.assign(source,{brand,number:part_number,origin:'catalog'});
      Object.assign(result,{basis:'Для точного номера указан фильтр',source_url:pages[0],certainty:'confirmed'});
    }
    if(body.text.format.name==='part_text' && body.text.format.schema.properties.sources.items.required.includes('brand')) {
      const {brand,part_number}=JSON.parse(body.input);
      for(const source of result.sources!) Object.assign(source,{brand,number:part_number,origin:'catalog'});
    }
    return Response.json({ status: 'completed', usage: { input_tokens: 120, output_tokens: 60 }, output: [
      { type: 'web_search_call', status: 'completed', action: { sources: (specs || body.text.format.name==='part_fitment'?pages:pages.slice(0,1)).map(url=>({url})) } },
      { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] },
    ] });
  },
};


class Browser {
  cookies = new Map<string, string>();
  csrf = '';
  async request(path: string, method = 'GET', body?: Json, options: { csrf?: boolean; origin?: string } = {}): Promise<Result> {
    const headers: Record<string, string> = { cookie: [...this.cookies].map(([key, value]) => `${key}=${value}`).join('; ') };
    if (method !== 'GET') {
      headers['content-type'] = Buffer.isBuffer(body)?'application/octet-stream':'application/json';
      headers.origin = options.origin ?? origin;
      if (options.csrf !== false) headers['x-csrf-token'] = this.csrf;
    }
    const response = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : Buffer.isBuffer(body)?new Uint8Array(body):JSON.stringify(body) });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]!;
      const index = pair.indexOf('=');
      this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = await response.text();
    let data: Json = {};
    try { data = JSON.parse(text); } catch { /* Static responses are asserted as text. */ }
    return { status: response.status, data, text, headers: response.headers };
  }
  async login(login: string) {
    this.csrf = ok(await this.request('/api/auth/csrf')).csrfToken;
    ok(await this.request('/api/auth/login', 'POST', { login, password }));
  }
}

function ok(result: Result): Json {
  assert.equal(result.status, 200, result.text);
  return result.data;
}

function status(result: Result, expected: number) {
  assert.equal(result.status, expected, result.text);
}

async function employee(permissions: string[]) {
  const login = `catalog_${randomUUID().replaceAll('-', '')}`;
  const userId = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
    VALUES($1,'Synthetic catalog operator',$2) RETURNING id`, [login, passwordHash])).rows[0].id;
  const groupId = (await db.query(`INSERT INTO staff.groups(code,name)
    VALUES($1,'Synthetic catalog group') RETURNING id`, [login])).rows[0].id;
  await db.query('INSERT INTO staff.user_groups(user_id,group_id) VALUES($1,$2)', [userId, groupId]);
  for (const permission of permissions) {
    await db.query('INSERT INTO staff.group_permissions(group_id,permission_code) VALUES($1,$2)', [groupId, permission]);
  }
  const browser = new Browser();
  await browser.login(login);
  return { browser, userId, groupId };
}

async function brand(name = `Brand ${randomUUID()}`, browser = owner): Promise<Json> {
  return ok(await browser.request('/api/catalog/brands', 'POST', { name })).brand;
}

async function detail(id: string, browser = owner): Promise<Json> {
  return ok(await browser.request(`/api/catalog/parts/${id}`)).part;
}

async function part(brandId?: string, number = '00123', name = 'Synthetic catalog part', variants: string[] = []): Promise<Json> {
  return ok(await owner.request('/api/catalog/parts', 'POST', {
    brand_id: brandId ?? (await brand()).id, number, name, variants,
  })).part;
}

function updateBody(row: Json, changes: Json = {}): Json {
  return {
    brand_id: row.brand_id, name: row.name,
    number: row.numbers.find((n: Json) => n.is_primary).number,
    variants: row.numbers.filter((n: Json) => !n.is_primary).map((n: Json) => n.number),
    revision: row.revision, ...changes,
  };
}

async function save(row: Json, changes: Json = {}): Promise<Json> {
  return ok(await owner.request(`/api/catalog/parts/${row.id}`, 'PUT', updateBody(row, changes))).part;
}

async function list(query: Record<string, string | number> = {}) {
  return ok(await owner.request('/api/catalog/parts?' + new URLSearchParams(
    Object.entries(query).map(([key, value]) => [key, String(value)]),
  )));
}

async function successes(event?: string): Promise<number> {
  return Number((await db.query(`SELECT count(*) FROM staff.audit_events
    WHERE event_code LIKE 'catalog.%' AND outcome='success' AND ($1::text IS NULL OR event_code=$1)`, [event ?? null])).rows[0].count);
}

describe('isolated catalog editing through authenticated HTTP and restricted PostgreSQL role', { concurrency: false, timeout: 120_000 }, () => {
  before(async () => {
    assert.match(database, /^partsmarket_test_[0-9a-f]{32}$/);
    assert.notEqual(database, process.env.POSTGRES_DB);
    admin = createClient('postgres');
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    db = createClient(database);
    await db.connect();
    connected = true;
    await applyMigrations(db);
    assert.match(process.env.APP_DB_PASSWORD ?? '', /^[a-f0-9]{48}$/);
    await db.query('BEGIN');
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,3)');
      // The existing runtime password is reused; real local credentials are never replaced.
      await provisionRuntimeRole(db, process.env.APP_DB_PASSWORD!);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    pool = new pg.Pool(runtimeDatabaseConfig(database));
    assert.equal((await pool.query('SELECT current_user')).rows[0].current_user, 'partsmarket_app');
    passwordHash = await hashPassword(password);
    ownerId = (await db.query(`INSERT INTO staff.users(login,display_name,password_hash)
      VALUES('catalog_owner','Synthetic catalog owner',$1) RETURNING id`, [passwordHash])).rows[0].id;
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='super_admin'", [ownerId]);
    server = (await createApp(pool, { research: mockResearch, mediaLoad:async(url)=>{
      if(url==='https://pictures.example/catalog') return {url,html:true,bytes:Buffer.from(
        '<meta property="og:image" content="/photo.jpg"><img src="/photo.jpg"><img data-src="/part-picture/outline.png"><img src="/bad.jpg">')};
      if(!['https://pictures.example/photo.jpg','https://pictures.example/part-picture/outline.png'].includes(url)) throw Error();
      const bytes=await sharp({create:{width:480,height:340,channels:3,background:url.endsWith('jpg')?'green':'red'}}).png().toBuffer();
      return {url,html:false,bytes};
    } })).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    origin = `http://127.0.0.1:${address.port}`;
    owner = new Browser();
    await owner.login('catalog_owner');
  });

  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (pool) await pool.end();
    if (connected) await db.end();
    if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    if (admin) await admin.end();
  });
  it('requires catalog permissions and rechecks grants before writing', async () => {
    status(await new Browser().request('/api/catalog/parts'), 401);
    const unrelated = await employee(['admin.access', 'suppliers.read', 'suppliers.manage']);
    status(await unrelated.browser.request('/api/catalog/brands'), 403);
    status(await unrelated.browser.request('/api/catalog/parts'), 403);
    const reader = await employee(['admin.access', 'catalog.read']);
    const b = await brand(), p = await part(b.id);
    ok(await reader.browser.request('/api/catalog/brands'));
    ok(await reader.browser.request(`/api/catalog/parts/${p.id}`));
    status(await reader.browser.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Denied', number: 'DENIED' }), 403);
    status(await reader.browser.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, { name: 'Denied' })), 403);
    const manager = await employee(['admin.access', 'catalog.read', 'catalog.manage']);
    const managed = await brand(`Managed ${randomUUID()}`, manager.browser);
    await db.query("DELETE FROM staff.group_permissions WHERE group_id=$1 AND permission_code='catalog.manage'", [manager.groupId]);
    status(await manager.browser.request(`/api/catalog/brands/${managed.id}`, 'PUT', { name: 'Revoked', revision: managed.revision }), 403);
    assert.equal(ok(await owner.request(`/api/catalog/brands/${managed.id}`)).brand.name, managed.name);
    await assert.rejects(pool.query('DELETE FROM catalog.parts WHERE id=$1', [p.id]));
    await assert.rejects(pool.query('CREATE TABLE catalog.forbidden_runtime_table(id int)'));
  });

  it('checks CSRF and Origin before changing catalog data', async () => {
    const before = await successes(), name = `CSRF ${randomUUID()}`;
    status(await owner.request('/api/catalog/brands', 'POST', { name }, { csrf: false }), 403);
    status(await owner.request('/api/catalog/brands', 'POST', { name }, { origin: 'https://untrusted.invalid' }), 403);
    assert.equal((await db.query('SELECT id FROM catalog.brands WHERE name=$1', [name])).rowCount, 0);
    assert.equal(await successes(), before);
  });

  it('orders authorization after an in-flight permission revocation', async () => {
    const operator = await employee(['admin.access', 'catalog.read', 'catalog.manage']);
    const name = `Permission race ${randomUUID()}`;
    let pending: Promise<Result> | undefined;
    let open = false;
    await db.query('BEGIN');
    open = true;
    try {
      await db.query('SELECT pg_advisory_xact_lock(742001,2)');
      pending = operator.browser.request('/api/catalog/brands', 'POST', { name });
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        waiting = (await db.query(`SELECT EXISTS(SELECT 1 FROM pg_locks
          WHERE locktype='advisory' AND classid=742001 AND objid=2 AND NOT granted
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS waiting`)).rows[0].waiting;
        if (waiting) break;
        await delay(10);
      }
      assert.equal(waiting, true);
      await db.query("DELETE FROM staff.group_permissions WHERE group_id=$1 AND permission_code='catalog.manage'", [operator.groupId]);
      await db.query('COMMIT');
      open = false;
      status(await pending, 403);
      assert.equal((await db.query('SELECT id FROM catalog.brands WHERE name=$1', [name])).rowCount, 0);
    } finally {
      if (open) await db.query('ROLLBACK');
      if (pending) await pending;
    }
  });

  it('creates one part with a main number and optional variants, preserving zeros and raw spelling', async () => {
    const b = await brand(' Brand ' + randomUUID() + ' ');
    const raw = ' \t00Ab-12\r\n';
    const p = await part(b.id, raw, ' Original title ', ['00AB12', '00 AB 12']);
    assert.equal(p.name, ' Original title ');
    assert.equal(p.created_by, ownerId);
    assert.equal(typeof p.revision, 'string');
    assert.ok(p.created_at && p.updated_at && p.creator_name);
    assert.equal(p.brand_name, b.name);
    assert.equal(p.numbers.length, 3);
    const main = p.numbers.find((n: Json) => n.is_primary);
    assert.equal(main.id, p.primary_number_id);
    assert.equal(main.number, raw);
    assert.equal(main.strict_key, '00ab-12');
    assert.equal(main.search_key, '00ab12');
    assert.equal(p.numbers.filter((n: Json) => n.is_primary).length, 1);
    assert.deepEqual(new Set(p.numbers.map((n: Json) => n.number)), new Set([raw, '00AB12', '00 AB 12']));
    const response = await owner.request(`/api/catalog/parts/${p.id}`);
    assert.ok(!response.text.includes(passwordHash));
    assert.ok(!response.text.includes('password_hash'));
    const events = (await db.query("SELECT actor_user_id,actor_session_id FROM staff.audit_events WHERE event_code='catalog.part.created' AND resource_id=$1", [p.id])).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].actor_user_id, ownerId);
    assert.ok(events[0].actor_session_id);
    const withoutVariants = ok(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Just main', number: 'SECOND' })).part;
    assert.equal(withoutVariants.numbers.length, 1);
  });

  it('creates brands through the normal endpoint and prevents strict duplicate canonical names', async () => {
    const b = await brand(` BrAnD-${randomUUID()} `);
    status(await owner.request('/api/catalog/brands', 'POST', { name: b.name.toUpperCase().trim() }), 409);
    const edited = ok(await owner.request(`/api/catalog/brands/${b.id}`, 'PUT', { name: 'Renamed ' + randomUUID(), revision: b.revision })).brand;
    assert.notEqual(edited.revision, b.revision);
    status(await owner.request(`/api/catalog/brands/${b.id}`, 'PUT', { name: 'Stale overwrite', revision: b.revision }), 409);
    const p = await part(edited.id);
    assert.equal(p.brand_id, edited.id);
    assert.equal(p.brand_name, edited.name);
  });

  it('rejects forged metadata, blank or oversized fields and invalid list filters without partial creation', async () => {
    const b = await brand();
    for (const extra of [{ created_by: randomUUID() }, { created_at: '2000-01-01' }, { revision: '99' }, { unexpected: true }]) {
      status(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Forged', number: 'FORGED', ...extra }), 400);
    }
    for (const name of ['', ' \t\n', 'B'.repeat(201)]) status(await owner.request('/api/catalog/brands', 'POST', { name }), 400);
    for (const changes of [{ name: 'N'.repeat(501) }, { name: ' \t' }, { number: 'A'.repeat(201) }, { number: '' }, { variants: [''] }, { variants: ['V'.repeat(201)] }, { brand_id: randomUUID() }]) {
      const result = await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Valid', number: 'VALID', ...changes });
      assert.ok(result.status >= 400 && result.status < 500, result.text);
    }
    assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
    status(await owner.request('/api/catalog/parts/not-a-uuid'), 400);
    status(await owner.request(`/api/catalog/parts/${randomUUID()}`), 404);
    for (const query of ['page=0', 'page_size=101', 'number_mode=fuzzy', 'unexpected=true']) status(await owner.request('/api/catalog/parts?' + query), 400);
  });

  it('shares strict uniqueness across main numbers and variants and separates different brands', async () => {
    const b = await brand();
    const first = await part(b.id, '001-AB', 'First', ['001AB']);
    const beforeParts = (await db.query('SELECT count(*) FROM catalog.parts')).rows[0].count;
    const beforeAudit = await successes();
    for (const payload of [
      { number: ' 001-ab ' }, { number: '001ab' },
      { number: 'NEW', variants: ['001AB'] },
      { number: 'DUP', variants: [' dup '] }, { number: 'NEW', variants: ['Alias', ' ALIAS '] },
    ]) {
      const result = await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Conflicting', ...payload });
      assert.ok(result.status >= 400 && result.status < 500, result.text);
    }
    assert.equal((await db.query('SELECT count(*) FROM catalog.parts')).rows[0].count, beforeParts);
    assert.equal(await successes(), beforeAudit);
    assert.deepEqual(await detail(first.id), first);
    await part((await brand()).id, '001AB');
  });

  it('updates brand, name, main spelling and the complete variant list atomically while retaining main UUID', async () => {
    const initial = await part(undefined, '001-AB', 'Initial', ['001AB', 'OLD']);
    const aliasId = initial.numbers.find((n: Json) => n.strict_key === '001ab').id;
    const nextBrand = await brand();
    const updated = await save(initial, {
      brand_id: nextBrand.id, name: 'Revised title', number: '0099-XX', variants: [' 001ab ', 'NEW-1'],
    });
    assert.equal(updated.id, initial.id);
    assert.equal(updated.primary_number_id, initial.primary_number_id);
    assert.equal(updated.brand_id, nextBrand.id);
    assert.equal(updated.name, 'Revised title');
    assert.equal(updated.created_by, initial.created_by);
    assert.equal(updated.created_at, initial.created_at);
    assert.ok(BigInt(updated.revision) > BigInt(initial.revision));
    assert.deepEqual(new Set(updated.numbers.map((n: Json) => n.number)), new Set(['0099-XX', ' 001ab ', 'NEW-1']));
    assert.equal(updated.numbers.find((n: Json) => n.strict_key === '001ab').id, aliasId);
    assert.deepEqual((await db.query('SELECT DISTINCT brand_id FROM catalog.part_numbers WHERE part_id=$1', [initial.id])).rows, [{ brand_id: nextBrand.id }]);
    const withoutVariants = await save(updated, { variants: [] });
    assert.equal(withoutVariants.numbers.length, 1);
    assert.equal(withoutVariants.primary_number_id, initial.primary_number_id);
  });

  it('promotes an existing spelling to main through a full edit while keeping the stable main UUID', async () => {
    const initial = await part(undefined, 'A-1', 'Main spelling swap', ['A1', 'ALT']);
    const unchangedAlias = initial.numbers.find((n: Json) => n.number === 'ALT');
    const updated = await save(initial, { number: 'A1', variants: ['A-1', 'ALT'] });
    assert.equal(updated.primary_number_id, initial.primary_number_id);
    assert.equal(updated.numbers.find((n: Json) => n.is_primary).number, 'A1');
    assert.equal(updated.numbers.find((n: Json) => n.number === 'ALT').id, unchangedAlias.id);
    assert.deepEqual(new Set(updated.numbers.map((n: Json) => n.number)), new Set(['A1', 'A-1', 'ALT']));
  });

  it('allows a brand correction when only discarded old spellings conflict in the target brand', async () => {
    const initial = await part(undefined, 'OLD-MAIN', 'Final-set validation', ['OLD-ALIAS']);
    const target = await brand();
    await part(target.id, 'OLD-MAIN', 'Existing main');
    await part(target.id, 'OLD-ALIAS', 'Existing alias spelling');
    const updated = await save(initial, { brand_id: target.id, number: 'NEW-MAIN', variants: [] });
    assert.equal(updated.brand_id, target.id);
    assert.equal(updated.primary_number_id, initial.primary_number_id);
    assert.deepEqual(updated.numbers.map((n: Json) => n.number), ['NEW-MAIN']);
  });

  it('rolls back the entire update when a new main or variant conflicts in the target brand', async () => {
    const p = await part(undefined, 'MAIN', 'Before', ['ALIAS']);
    const target = await brand();
    await part(target.id, 'TARGET', 'Other part', ['CLASH']);
    const beforeAudit = await successes(), before = await detail(p.id);
    for (const changes of [
      { brand_id: target.id, name: 'Should roll back', number: 'CLASH', variants: [] },
      { brand_id: target.id, name: 'Should roll back', number: 'FREE', variants: ['CLASH'] },
      { number: 'DUP', variants: [' dup '] },
    ]) {
      const result = await owner.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, changes));
      assert.ok(result.status >= 400 && result.status < 500, result.text);
      assert.deepEqual(await detail(p.id), before);
    }
    assert.equal(await successes(), beforeAudit);
  });

  it('rejects stale full edits and commits one of two concurrent saves with the same revision', async () => {
    const p = await part();
    const current = await save(p, { name: 'Current title', variants: ['CURRENT'] });
    const beforeAudit = await successes();
    status(await owner.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, { name: 'Stale title', variants: ['STALE'] })), 409);
    assert.deepEqual(await detail(p.id), current);
    assert.equal(await successes(), beforeAudit);
    const results = await Promise.all(['First editor', 'Second editor'].map(name => owner.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(current, { name }))));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.ok(['First editor', 'Second editor'].includes((await detail(p.id)).name));
  });

  it('paginates and filters literal title fragments and strict or candidate numbers without duplicating parts', async () => {
    const b = await brand();
    const exact = await part(b.id, '00-A B', 'Rare % Valve Blue', ['00 A-B']);
    await part(b.id, '00AB', 'Rare X Valve Blue');
    await part(b.id, 'C3', 'Another blue valve');
    await part(b.id, 'D4', 'Different name');
    await part(b.id, 'E5', 'Another name');
    const first = await list({ brand_id: b.id, page: 1, page_size: 2 });
    const second = await list({ brand_id: b.id, page: 2, page_size: 2 });
    const third = await list({ brand_id: b.id, page: 3, page_size: 2 });
    assert.equal(first.total, 5);
    assert.equal(first.page_size, 2);
    assert.deepEqual([first.parts.length, second.parts.length, third.parts.length], [2, 2, 1]);
    assert.equal(new Set([...first.parts, ...second.parts, ...third.parts].map((p: Json) => p.id)).size, 5);
    const title = await list({ brand_id: b.id, name: 'valve % RARE' });
    assert.equal(title.total, 1);
    assert.equal(title.parts[0].id, exact.id);
    assert.equal((await list({ brand_id: b.id, number: ' 00-a b ' })).parts[0].id, exact.id);
    assert.equal((await list({ brand_id: b.id, number: '00AB', number_mode: 'candidate' })).total, 2);
    assert.equal((await list({ brand_id: b.id, number: '00AB' })).total, 1);
    assert.equal((await list({ brand_id: b.id, number: ' \t00-A\nB\r\f\v ', number_mode: 'candidate' })).total, 2);
    const updated = await save(await detail(exact.id), { variants: ['00 A-B', '00/A.B\u00a0'] });
    assert.equal((await list({ brand_id: b.id, number: '00/A.B\u00a0' })).parts[0].id, updated.id);
    assert.equal((await list({ brand_id: b.id, number: '00/AB', number_mode: 'candidate' })).total, 0);
    assert.equal((await list({ brand_id: b.id, number: '00/A.B', number_mode: 'candidate' })).total, 0);
  });

  it('keeps ordinary catalog writes independent of supplier data and permissions', async () => {
    const operator = await employee(['admin.access', 'catalog.read', 'catalog.manage']);
    const b = await brand(`Independent ${randomUUID()}`, operator.browser);
    const before = await db.query(`SELECT 'supplier' AS kind,count(*)::int AS n FROM supply.suppliers
      UNION ALL SELECT 'source',count(*)::int FROM supply.sources
      UNION ALL SELECT 'row',count(*)::int FROM supply.draft_rows ORDER BY kind`);
    const p = ok(await operator.browser.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Independent part', number: '001', variants: ['00-1'] })).part;
    assert.equal(p.created_by, operator.userId);
    ok(await operator.browser.request(`/api/catalog/parts/${p.id}`, 'PUT', updateBody(p, { name: 'Independent edit' })));
    assert.deepEqual((await db.query(`SELECT 'supplier' AS kind,count(*)::int AS n FROM supply.suppliers
      UNION ALL SELECT 'source',count(*)::int FROM supply.sources
      UNION ALL SELECT 'row',count(*)::int FROM supply.draft_rows ORDER BY kind`)).rows, before.rows);
  });

  it('does not expose removed lifecycle, deletion or legacy supplier-link endpoints', async () => {
    const p = await part();
    for (const operation of ['verify', 'unverify', 'archive', 'restore', 'numbers']) {
      status(await owner.request(`/api/catalog/parts/${p.id}/${operation}`, 'POST', {}), 404);
    }
    status(await owner.request(`/api/catalog/parts/${p.id}`, 'DELETE'), 404);
    assert.equal(ok(await owner.request(`/api/catalog/parts/${p.id}/supplier-rows`)).total, 0);
    status(await owner.request(`/api/supplier-rows/${randomUUID()}/catalog`), 404);
    status(await owner.request(`/api/supplier-rows/${randomUUID()}/catalog-link`, 'PUT', {}), 404);
    status(await owner.request(`/api/supplier-rows/${randomUUID()}/create-part`, 'POST', {}), 404);
  });

  it('rolls back creation with all variants if the audit insert fails', async () => {
    const b = await brand();
    await db.query(`CREATE FUNCTION public.reject_catalog_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.event_code='catalog.part.created' THEN RAISE EXCEPTION 'Synthetic audit failure' USING ERRCODE='55000'; END IF; RETURN NEW; END; $$`);
    await db.query('CREATE TRIGGER reject_catalog_audit BEFORE INSERT ON staff.audit_events FOR EACH ROW EXECUTE FUNCTION public.reject_catalog_audit()');
    try {
      const before = await successes('catalog.part.created');
      status(await owner.request('/api/catalog/parts', 'POST', { brand_id: b.id, name: 'Audit rollback', number: 'AUDIT-MAIN', variants: ['AUDIT-ALIAS'] }), 500);
      assert.equal((await db.query('SELECT id FROM catalog.parts WHERE brand_id=$1', [b.id])).rowCount, 0);
      assert.equal((await db.query('SELECT id FROM catalog.part_numbers WHERE brand_id=$1', [b.id])).rowCount, 0);
      assert.equal(await successes('catalog.part.created'), before);
    } finally {
      await db.query('DROP TRIGGER reject_catalog_audit ON staff.audit_events');
      await db.query('DROP FUNCTION public.reject_catalog_audit()');
    }
  });

  const tax = '/api/taxonomy';
  async function category(name: string, parent_id: string | null = null, sort_order = 0) {
    return ok(await owner.request(tax + '/categories', 'POST', { name, parent_id, sort_order })).category;
  }
  function move(row: Json, parent_id: string | null, sort_order = 0, name = row.name) {
    return owner.request(tax + '/categories/' + row.id, 'PUT', { name, parent_id, sort_order, revision: row.revision });
  }
  const classify = (p: Json, revision: string, type_id: string | null, category_ids: string[], primary_id: string | null = null) =>
    owner.request(tax + '/parts/' + p.id, 'PUT', { part_revision: p.revision, revision, type_id, category_ids, primary_id });

  it('guards taxonomy reads and writes and checks CSRF', async () => {
    status(await new Browser().request(tax), 401);
    const reader = (await employee(['admin.access', 'catalog.read'])).browser;
    const noRead = (await employee(['admin.access', 'catalog.manage'])).browser;
    status(await noRead.request(tax), 403);
    status(await noRead.request(tax + '/types', 'POST', {}), 403);
    status(await reader.request(tax), 200);
    status(await reader.request(tax + '/categories', 'POST', {}), 403);
    status(await reader.request(tax + '/parts/' + randomUUID(), 'PUT', {}), 403);
    status(await owner.request(tax + '/categories', 'POST', {}, { csrf: false }), 403);
  });

  it('orders siblings, moves a whole branch, rejects cycles, duplicate siblings and stale updates', async () => {
    const a = await category('Root A'), b = await category('Root B');
    const x = await category('Same', a.id, 10), y = await category('First', a.id, 1);
    const leaf = await category('Leaf', x.id);
    await category('Same', b.id);
    for (const [name, parent_id] of [[' root a ', null], [' SAME ', a.id]]) {
      status(await owner.request(tax + '/categories', 'POST', { name, parent_id }), 409);
    }
    status(await move(a, a.id), 400);
    status(await move(a, leaf.id), 400);
    status(await move(x, b.id), 409);
    status(await move(x, randomUUID()), 400);
    const tree = async () => ok(await owner.request(tax)).categories as Json[];
    assert.deepEqual((await tree()).filter(c => c.parent_id === a.id).map(c => c.id), [y.id, x.id]);
    const first = ok(await move(x, a.id, 0)).category;
    assert.deepEqual((await tree()).filter(c => c.parent_id === a.id).map(c => c.id), [x.id, y.id]);
    const changed = ok(await move(first, b.id, 5, 'Moved')).category;
    assert.equal(changed.id, x.id);
    status(await move(first, null), 409);
    assert.equal((await tree()).find(c => c.id === leaf.id)?.path, 'Root B / Moved / Leaf');
    await assert.rejects(db.query('UPDATE taxonomy.categories SET parent_id=$2 WHERE id=$1', [b.id, leaf.id]), { code: '23514' });
    assert.equal(ok(await move(changed, null)).category.parent_id, null);
  });

  it('inherits category unpublication without changing admin assignments or explicit child preferences', async () => {
    const root = await category('Publication root'), other = await category('Publication public');
    const child = await category('Publication child', root.id);
    const leaf = await category('Publication leaf', child.id);
    const hidden = ok(await owner.request(tax + '/categories', 'POST', {
      name: 'Publication independently hidden', parent_id: child.id, unpublished: true,
    })).category;
    const p = await part();
    const type = ok(await owner.request(tax + '/types', 'POST', {
      name: 'Publication type', category_ids: [leaf.id,hidden.id],
    })).type;
    const assigned = ok(await classify(p, '0', type.id, [leaf.id,hidden.id], leaf.id));
    const edit = (row: Json, unpublished?: boolean, parent_id=row.parent_id) => owner.request(tax + '/categories/' + row.id,'PUT',{
      name:row.name,description:row.description,parent_id,sort_order:row.sort_order,revision:row.revision,
      ...(unpublished===undefined?{}:{unpublished}),
    });
    const states = async () => {
      const {categories,types}=ok(await owner.request(tax));
      const ids=[root.id,child.id,leaf.id,hidden.id,other.id];
      const visible=new Set((await pool.query('SELECT id FROM taxonomy.published_categories WHERE id=ANY($1::uuid[])',[ids])).rows.map(r=>r.id));
      assert.deepEqual(ok(await owner.request(tax+'/parts/'+p.id)),assigned);
      assert.deepEqual(new Set(types.find((t:Json)=>t.id===type.id).category_ids),new Set([leaf.id,hidden.id]));
      assert.equal((await list({category_id:child.id})).total,1);
      return ids.map(id=>{
        const row=categories.find((c:Json)=>c.id===id);
        return [row.unpublished,row.effectively_unpublished,visible.has(id)];
      });
    };
    const visible=[false,false,true], inherited=[false,true,false], explicit=[true,true,false];
    assert.equal(root.unpublished,false);
    assert.equal(hidden.effectively_unpublished,true);
    assert.deepEqual(await states(),[visible,visible,visible,explicit,visible]);
    const hiddenRoot=ok(await edit(root,true)).category;
    assert.equal(hiddenRoot.effectively_unpublished,true);
    assert.deepEqual(await states(),[explicit,inherited,inherited,explicit,visible]);
    status(await edit(root,false),409);
    const oldClient=ok(await edit(hiddenRoot)).category;
    assert.equal(oldClient.unpublished,true);
    const restored=ok(await edit(oldClient,false)).category;
    assert.equal(restored.effectively_unpublished,false);
    assert.deepEqual(await states(),[visible,visible,visible,explicit,visible]);
    const hiddenAgain=ok(await edit(restored,true)).category;
    const moved=ok(await edit(child,undefined,other.id)).category;
    assert.equal(moved.effectively_unpublished,false);
    assert.deepEqual(await states(),[explicit,visible,visible,explicit,visible]);
    const movedBack=ok(await edit(moved,undefined,root.id)).category;
    assert.equal(movedBack.effectively_unpublished,true);
    assert.deepEqual(await states(),[explicit,inherited,inherited,explicit,visible]);
    const newChild=ok(await owner.request(tax+'/categories','POST',{name:'Publication new child',parent_id:root.id})).category;
    assert.equal(newChild.unpublished,false);
    assert.equal(newChild.effectively_unpublished,true);
    ok(await edit(hiddenAgain,false));
    assert.deepEqual(await states(),[visible,visible,visible,explicit,visible]);
  });

  it('prevents concurrent opposite moves from forming a cycle', async () => {
    const a = await category('Race A'), b = await category('Race B');
    const result = await Promise.all([move(a, b.id), move(b, a.id)]);
    assert.deepEqual(result.map(r => r.status).sort(), [200, 400]);
    assert.equal(ok(await owner.request(tax)).categories.filter((c: Json) => [a.id,b.id].includes(c.id)).length, 2);
  });

  it('keeps recommendations independent, filters a branch once and preserves part and assignment identities', async () => {
    const p = await part(), root = await category('Engine'), other = await category('Service');
    const x = await category('Oil filters', root.id), y = await category('Filters', root.id);
    const body = { name: 'Oil filter', category_ids: [x.id, y.id] };
    const type = ok(await owner.request(tax + '/types', 'POST', body)).type;
    status(await owner.request(tax + '/types', 'POST', { ...body, name: ' oil FILTER ' }), 409);
    const read = async () => ok(await owner.request(tax + '/parts/' + p.id));
    assert.equal((await read()).revision, '0');
    const assigned = ok(await classify(p, '0', type.id, [x.id,y.id], x.id));
    assert.equal(assigned.primary_id, x.id);
    assert.equal((await detail(p.id)).revision, p.revision);
    const query = { category_id: root.id, type_id: type.id };
    assert.equal((await list(query)).total, 1);
    assert.equal((await list(query)).parts[0].category_count, 2);
    const update = { name: 'Updated type', category_ids: [other.id], revision: type.revision };
    ok(await owner.request(tax + '/types/' + type.id, 'PUT', update));
    status(await owner.request(tax + '/types/' + type.id, 'PUT', update), 409);
    assert.deepEqual((await read()), assigned);
    assert.equal((await list({ category_id: other.id })).total, 0);
    ok(await move(x, other.id));
    assert.equal((await list({ category_id: other.id })).total, 1);
    assert.equal((await read()).primary_id, x.id);
    assert.deepEqual(ok(await owner.request(tax)).types.find((t: Json) => t.id === type.id).category_ids, [other.id]);
    const swapped = ok(await classify(p, assigned.revision, null, [x.id,y.id], y.id));
    assert.equal(swapped.primary_id, y.id);
    assert.equal((await list({ brand_id: p.brand_id, classification: 'no_type' })).total, 1);
    assert.equal((await list({ brand_id: p.brand_id, classification: 'none' })).total, 0);
    const typed = ok(await classify(p, swapped.revision, type.id, []));
    assert.equal((await list({ type_id: type.id, classification: 'no_categories' })).total, 1);
    ok(await classify(p, typed.revision, null, []));
    assert.equal((await list({ brand_id: p.brand_id, classification: 'none' })).total, 1);
    status(await classify(p, '0', null, []), 409);
    assert.equal((await db.query("SELECT * FROM staff.audit_events WHERE resource_id=$1 AND event_code='taxonomy.part.updated'", [p.id])).rowCount, 4);
  });

  it('rolls back invalid assignments and protects the first simultaneous edit and a changed part', async () => {
    const p = await part(), x = await category('Concurrent category'), y = await category('Other category');
    const both = await Promise.all([classify(p, '0', null, [x.id], x.id), classify(p, '0', null, [y.id], y.id)]);
    assert.deepEqual(both.map(r => r.status).sort(), [200,409]);
    const result = both.find(r => r.status === 200)!.data;
    status(await classify(p, result.revision, null, [x.id,x.id]), 400);
    status(await classify(p, result.revision, null, [x.id], y.id), 400);
    status(await classify(p, result.revision, randomUUID(), []), 400);
    status(await classify(p, result.revision, null, [randomUUID()]), 400);
    assert.deepEqual(ok(await owner.request(tax + '/parts/' + p.id)), result);
    await assert.rejects(db.query('DELETE FROM taxonomy.categories WHERE id=$1', [result.primary_id]), { code: '23503' });
    await assert.rejects(db.query('INSERT INTO taxonomy.part_categories(part_id,category_id,created_by,is_primary) VALUES($1,$2,$3,true)',
      [p.id, result.primary_id === x.id ? y.id : x.id, ownerId]), { code: '23505' });
    await save(p, { number: 'CHANGED' });
    status(await classify(p, result.revision, null, []), 409);
  });

  const contentPath = (p: Json) => '/api/content/parts/' + p.id;
  const basis = (p: Json) => ({ part_revision: p.revision, brand_revision: p.brand_revision });
  const observation = (p: Json, url = 'https://example.org/catalog/A-01') => ({
    ...basis(p), url, source_name: 'Catalogue', original_name: 'Oil filter', findings: 'Synthetic observation',
  });
  const translation = (p: Json, sources: Json[] = []) => ({
    ...basis(p), revision: '0', name: 'Фільтр', short_description: 'Фільтр оливи', description: '',
    aliases: ['Оливний фільтр'], sources: sources.map(({ id, revision }) => ({ id, revision })),
  });
  async function confirmed(p: Json) {
    const url = contentPath(p) + '/sources';
    const row = ok(await owner.request(url, 'POST', observation(p))).sources[0];
    return ok(await owner.request(url + '/' + row.id + '/review', 'POST',
      { ...basis(p), revision: row.revision, decision: 'accepted', review_note: 'Matched' })).sources[0];
  }

  it('restricts editorial access and rejects unsafe or duplicate web sources', async () => {
    const p = await part(), path = contentPath(p), endpoint = path + '/sources';
    const reader = (await employee(['admin.access','catalog.read'])).browser;
    const unrelated = (await employee(['admin.access','catalog.manage'])).browser;
    status(await unrelated.request(path), 403);
    status(await unrelated.request(endpoint, 'POST', observation(p)), 403);
    status(await reader.request(endpoint, 'POST', observation(p)), 403);
    status(await owner.request(endpoint, 'POST', observation(p), { csrf: false }), 403);
    assert.deepEqual(ok(await reader.request(path)), { sources: [], texts: [], generated:null });
    for (const url of ['javascript:alert(1)', 'file:///tmp/x', 'https://foo:bar@example.org/', 'ftp://example.org', 'bad']) {
      status(await owner.request(endpoint, 'POST', observation(p, url)), 400);
    }
    status(await owner.request(endpoint, 'POST', { ...observation(p), decision: 'accepted' }), 400);
    const row = ok(await owner.request(endpoint, 'POST', observation(p))).sources[0];
    assert.equal(row.decision, 'pending');
    assert.equal(row.recorded_by, ownerId);
    status(await owner.request(endpoint, 'POST', observation(p)), 409);
    status(await owner.request(path + '/texts/uk', 'PUT', translation(p,[row])), 200);
    status(await owner.request(path + '/texts/uk/review', 'POST', { ...basis(p),revision:'1' }), 400);
    const rejection = { ...basis(p), revision: row.revision, decision: 'rejected', review_note: '' };
    status(await owner.request(endpoint + '/' + row.id + '/review', 'POST', rejection), 400);
    const state = ok(await owner.request(endpoint + '/' + row.id + '/review', 'POST', { ...rejection, review_note: 'Wrong part' }));
    assert.equal(state.sources[0].decision, 'rejected');
    status(await owner.request(path + '/texts/uk', 'PUT', { ...translation(p,state.sources),revision:'1' }), 400);
  });

  it('keeps reviewed language versions separate and invalidates only texts using an edited source', async () => {
    const p = await part(), path = contentPath(p), source = await confirmed(p);
    const uk = path + '/texts/uk', ru = path + '/texts/ru';
    const initial = ok(await owner.request(uk, 'PUT', translation(p,[source]))).texts[0];
    assert.equal(initial.status, 'draft');
    const approved = ok(await owner.request(uk + '/review', 'POST', { ...basis(p), revision: initial.revision })).texts[0];
    assert.equal(approved.status, 'reviewed');
    assert.equal(approved.reviewed_by, ownerId);
    const second = ok(await owner.request(ru, 'PUT', { ...translation(p), name: 'Фильтр' })).texts.find((t: Json) => t.language === 'ru');
    status(await owner.request(ru + '/review', 'POST', { ...basis(p), revision: second.revision }), 400);
    status(await owner.request(uk, 'PUT', translation(p,[source])), 409);
    const edit = { ...observation(p), revision: source.revision, original_name: 'Different' };
    const changed = ok(await owner.request(path + '/sources/' + source.id, 'PUT', edit));
    assert.equal(changed.sources[0].decision, 'pending');
    assert.deepEqual(changed.texts.map((t: Json) => t.status), ['draft','stale']);
    assert.deepEqual((await list({ brand_id: p.brand_id })).parts[0].text_states, { ru: 'draft', uk: 'stale' });
    status(await owner.request(path + '/sources/' + source.id, 'PUT', edit), 409);
    status(await owner.request(uk + '/review', 'POST', { ...basis(p), revision: approved.revision }), 409);
    status(await owner.request(uk, 'PUT', { ...translation(p,[source]), revision: approved.revision }), 409);
    assert.equal((await detail(p.id)).revision, p.revision);
    assert.equal((await db.query("SELECT id FROM staff.audit_events WHERE event_code='content.text.reviewed' AND resource_id=$1", [p.id])).rowCount, 1);
  });

  it('resumes personal drafts by part ID and language after a rename, independently of other editors', async () => {
    const p = await part(), path = contentPath(p), source = await confirmed(p);
    const other = (await employee(['admin.access','catalog.read','catalog.manage'])).browser;
    ok(await owner.request(path + '/texts/uk', 'PUT', translation(p,[source])));
    const renamed = await save(p, { name: 'Новое рабочее название' });
    const mine = { progress:'mine', brand_id:p.brand_id };
    assert.equal((await list(mine)).total, 1);
    const recent = (await list()).recent_drafts;
    assert.ok(recent.length <= 3);
    assert.equal(recent[0].id, p.id);
    assert.equal(recent[0].language, 'uk');
    assert.equal(recent[0].name, 'Фільтр');
    assert.equal(recent[0].primary_number, renamed.numbers.find((n: Json) => n.is_primary).number);
    assert.deepEqual(ok(await other.request('/api/catalog/parts')).recent_drafts, []);
    assert.equal(ok(await other.request('/api/catalog/parts?progress=mine')).total, 0);
    ok(await other.request(path + '/texts/uk', 'PUT', { ...translation(renamed,[source]), revision:'1' }));
    assert.equal((await list(mine)).total, 0);
    assert.equal(ok(await other.request('/api/catalog/parts?progress=mine')).total, 1);
    assert.equal((await list({ ...mine,progress:'draft' })).total, 1);
    ok(await other.request(path + '/texts/uk', 'PUT', { ...translation(renamed,[source]), revision:'2', finish:true }));
    assert.deepEqual(ok(await other.request('/api/catalog/parts')).recent_drafts, []);
    assert.equal((await list({ ...mine,progress:'draft' })).total, 0);
    const partial = (await list({ ...mine,progress:'working' })).parts[0];
    assert.deepEqual(partial.text_states, { uk:'ready' });
    assert.equal(partial.has_draft, false);
    assert.equal(partial.state, 'done');
  });

  it('blocks cross-part evidence, stale identity, concurrent draft overwrite and forged review', async () => {
    const p = await part(), q = await part(), path = contentPath(p), source = await confirmed(p);
    status(await owner.request(contentPath(q) + '/texts/uk', 'PUT', translation(q,[source])), 400);
    status(await owner.request(path + '/texts/en', 'PUT', { ...translation(p), reviewed_by: ownerId }), 400);
    const attempts = await Promise.all([1,2].map(() => owner.request(path + '/texts/uk', 'PUT', translation(p,[source]))));
    assert.deepEqual(attempts.map(r => r.status).sort(), [200,409]);
    const renamed = await save(p, { name: 'Changed working name' });
    assert.equal(ok(await owner.request(path)).sources[0].stale, false);
    const edited = await save(renamed, { number: 'A-02' });
    const state = ok(await owner.request(path));
    assert.equal(state.sources[0].stale, true);
    assert.equal(state.texts[0].status, 'stale');
    status(await owner.request(path + '/sources', 'POST', observation(p, 'https://example.org/changed')), 409);
    status(await owner.request(path + '/sources/' + source.id + '/review', 'POST',
      { ...basis(edited), revision: source.revision, decision: 'accepted', review_note: 'OK' }), 409);
  });

  const specs = (p: Json) => '/api/specifications/parts/'+p.id;
  const newValue = (p: Json) => ({...basis(p), revision:'0',state:'known',value:'12,5',sources:[],finish:false});
  it('shares parameter definitions and type suggestions without sharing values, drafts or evidence', async()=>{
    const p=await part(), other=await part(), different=await part(), source=await confirmed(p);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Lamp '+randomUUID(),description:'',category_ids:[]})).type;
    for(const item of [p,other]) ok(await classify(item,'0',type.id,[]));
    const name='Operating voltage '+randomUUID();
    const change={...newValue(p),create:{name,kind:'number',unit:'В'},recommend_for:type.id};
    const path=specs(p);
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(path),200);
    status(await reader.request(path,'PUT',change),403);
    status(await owner.request(path,'PUT',change,{csrf:false}),403);
    status(await owner.request(path,'PUT',{...change,value:'12 В'}),400);
    status(await owner.request(path,'PUT',{...change,finish:true}),400);
    const result=ok(await owner.request(path,'PUT',change));
    const row=result.values[0], parameter_id=row.parameter_id;
    assert.equal(row.numeric_value,'12.5');
    assert.equal(row.reviewed_at,null);
    assert.equal(result.parameters.find((v:Json)=>v.id===parameter_id).recommended,true);
    assert.equal((await list({progress:'mine',brand_id:p.brand_id})).total,1);
    assert.equal((await list()).recent_drafts[0].id,p.id);
    assert.equal((await list()).recent_drafts[0].language,null);
    const sibling=ok(await owner.request(specs(other)));
    assert.deepEqual(sibling.values,[]);
    assert.equal(sibling.parameters.find((v:Json)=>v.id===parameter_id).recommended,true);
    assert.equal(ok(await owner.request(specs(different))).parameters.find((v:Json)=>v.id===parameter_id).recommended,false);
    status(await owner.request(path,'PUT',change),409);
    status(await owner.request(specs(different),'PUT',{...newValue(different),parameter_id,recommend_for:type.id}),409);
    const refs=[{id:source.id,revision:source.revision}];
    status(await owner.request(specs(other),'PUT',{...newValue(other),parameter_id,sources:refs}),400);
    const confirm={...newValue(p),parameter_id,revision:row.revision,sources:refs,finish:true};
    status(await owner.request(path,'PUT',{...confirm,sources:[...refs,...refs]}),400);
    status(await owner.request(path,'PUT',{...confirm,sources:[{id:source.id,revision:'999'}]}),409);
    const accepted=ok(await owner.request(path,'PUT',confirm)).values[0];
    assert.equal(accepted.reviewed_by,ownerId);
    assert.equal(accepted.stale,false);
    assert.equal((await list({progress:'mine',brand_id:p.brand_id})).total,0);
    status(await owner.request(path,'PUT',confirm),409);
    const typePath=tax+'/types/'+type.id;
    const remove={name:type.name,category_ids:[],parameter_ids:[],revision:type.revision};
    status(await owner.request(typePath,'PUT',remove),409);
    const updated=ok(await owner.request(tax)).types.find((t:Json)=>t.id===type.id);
    assert.deepEqual(updated.parameter_ids,[parameter_id]);
    ok(await owner.request(typePath,'PUT',{...remove,revision:updated.revision}));
    assert.equal(ok(await owner.request(specs(other))).parameters.find((v:Json)=>v.id===parameter_id).recommended,false);
    ok(await classify(p,'1',null,[]));
    assert.equal(ok(await owner.request(path)).values[0].value,'12.5');
    ok(await owner.request(contentPath(p)+'/sources/'+source.id,'PUT',{...observation(p),revision:source.revision}));
    assert.equal(ok(await owner.request(path)).values[0].stale,true);
    assert.equal((await list({progress:'stale',brand_id:p.brand_id})).parts[0].spec_stale,true);
    assert.equal((await detail(p.id)).revision,p.revision);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM staff.audit_events WHERE event_code='specs.value.saved' AND resource_id=$1",[p.id])).rows[0].n,2);
  });

  it('edits the shared specification directory safely, with global and per-type order and former names',async()=>{
    const path='/api/specifications/directory';
    const p=await part(),other=await part(),source=await confirmed(p);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Order '+randomUUID(),category_ids:[]})).type;
    const nextType=ok(await owner.request(tax+'/types','POST',{name:'Order '+randomUUID(),category_ids:[]})).type;
    ok(await classify(p,'0',type.id,[]));
    ok(await classify(other,'0',nextType.id,[]));
    const title='Mount form '+randomUUID(),otherTitle='Mount size '+randomUUID();
    const draft={name:title,kind:'choice',options:['Круг','Овал'],common:false,sort_order:80,
      types:[{type_id:type.id,sort_order:10},{type_id:nextType.id,sort_order:null}]};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(path,'POST',draft),403);
    const id=ok(await owner.request(path,'POST',draft)).parameter.id;
    const size=ok(await owner.request(path,'POST',{name:otherTitle,kind:'number',unit:'мм',sort_order:20,
      types:[{type_id:type.id,sort_order:90},{type_id:nextType.id,sort_order:null}]})).parameter.id;
    const lookup=async()=>ok(await reader.request(path)).parameters.find((x:Json)=>x.id===id);
    const first=await lookup();
    assert.equal(first.can_change_format,true);
    assert.equal(first.usage_count,0);
    assert.deepEqual(first.examples,[]);
    assert.deepEqual(new Map(first.types.map((l:Json)=>[l.id,l.sort_order])),new Map([[type.id,10],[nextType.id,null]]));
    const ordered=async(partId:string)=>(await vocabulary(pool,partId)).filter(row=>[id,size].includes(row.id)).map(row=>[row.id,row.sort_order]);
    assert.deepEqual(await ordered(p.id),[[id,10],[size,90]]);
    assert.deepEqual(await ordered(other.id),[[size,20],[id,80]]);
    const value={...newValue(p),parameter_id:id,parameter_revision:first.revision,value:'Круг',
      sources:[{id:source.id,revision:source.revision}],finish:true};
    const saved=ok(await owner.request(specs(p),'PUT',value)).values.find((v:Json)=>v.parameter_id===id);
    const used=await lookup();
    assert.equal(used.usage_count,1);
    assert.equal(used.confirmed_count,1);
    assert.equal(used.can_change_format,false);
    assert.deepEqual(used.examples,[{value:'Круг',count:1}]);
    status(await owner.request(path+'/'+id,'PUT',{...draft,revision:used.revision,kind:'text',options:[]}),409);
    status(await owner.request(path+'/'+id,'PUT',{...draft,revision:used.revision,options:['Овал','Треугольник']}),409);
    const renamed={...draft,name:title+' renamed',options:['Круг','Треугольник'],common:true,revision:used.revision};
    ok(await owner.request(path+'/'+id,'PUT',renamed));
    const current=await lookup();
    assert.deepEqual(current.aliases,[title]);
    assert.deepEqual(ok(await owner.request(specs(p))).values.find((v:Json)=>v.parameter_id===id),saved);
    assert.ok((await vocabulary(pool,p.id)).find(row=>row.id===id)?.global_aliases?.includes(title));
    status(await owner.request(path,'POST',draft),409);
    status(await owner.request(specs(p),'PUT',{...value,revision:saved.revision}),409);
    const typeVersion=ok(await owner.request(tax)).types.find((t:Json)=>t.id===type.id);
    ok(await owner.request(tax+'/types/'+type.id,'PUT',{name:typeVersion.name,category_ids:[],parameter_ids:[size],revision:typeVersion.revision}));
    assert.equal((await lookup()).types.some((t:Json)=>t.id===type.id),false);
    status(await owner.request(path+'/'+id,'PUT',{...renamed,revision:current.revision}),409);
    const cleared=await owner.request(specs(p),'PUT',{...value,parameter_revision:(await lookup()).revision,revision:saved.revision,
      state:'unknown',value:'',sources:[],finish:false});
    status(cleared,200);
    status(await owner.request(path+'/'+id,'PUT',{...renamed,revision:(await lookup()).revision,
      options:['Овал','Треугольник']}),409);
  });

  it('deletes a characteristic from active use with a checked preview while preserving its archived values and names',async()=>{
    const path='/api/specifications/directory',deletePath=path+'/delete',suffix=randomUUID();
    const editedPart=await part(),clearedPart=await part(),source=await confirmed(editedPart);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Deletion '+suffix,category_ids:[]})).type;
    for(const item of [editedPart,clearedPart]) ok(await classify(item,'0',type.id,[]));
    const initial={name:'Old delete '+suffix,kind:'choice',options:['Round','Oval'],common:false,sort_order:0,
      types:[{type_id:type.id,sort_order:null}]};
    const parameter=ok(await owner.request(path,'POST',initial)).parameter;
    const name='Delete '+suffix;
    ok(await owner.request(path+'/'+parameter.id,'PUT',{...initial,name,revision:parameter.revision}));
    const alias='Former merged '+suffix,mergedSource=ok(await owner.request(path,'POST',{...initial,name:alias,types:[]})).parameter;
    const mergePath=path+'/merge',mergeBody={source_id:mergedSource.id,target_id:parameter.id};
    const mergePreview=ok(await owner.request(mergePath,'POST',mergeBody)).plan;
    ok(await owner.request(mergePath,'POST',{...mergeBody,confirmation:mergePreview.token}));
    const typeTerm='Legacy name '+suffix;
    await db.query(`INSERT INTO specs.type_terms(command_id,type_id,label,term_key,parameter_id,revision,actor_id,reason,request,result)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,1,$5,'Delete fixture','{}','{}')`,[type.id,typeTerm,typeTerm.toLowerCase(),parameter.id,ownerId]);
    const value={...newValue(editedPart),parameter_id:parameter.id,value:'Round',
      sources:[{id:source.id,revision:source.revision}],finish:true};
    ok(await owner.request(specs(editedPart),'PUT',value));
    const clear={...newValue(clearedPart),parameter_id:parameter.id,value:'Oval'};
    ok(await owner.request(specs(clearedPart),'PUT',clear));
    ok(await owner.request(specs(clearedPart),'PUT',{...clear,revision:'1',state:'unknown',value:''}));
    const unrelated=ok(await owner.request(specs(editedPart))).parameters.find((p:Json)=>p.name==='Высота').id;
    ok(await owner.request(specs(editedPart),'PUT',{...newValue(editedPart),parameter_id:unrelated}));
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(deletePath,'POST',{parameter_id:parameter.id}),403);
    status(await owner.request(deletePath,'POST',{parameter_id:parameter.id},{csrf:false}),403);
    const preview=async()=>ok(await owner.request(deletePath,'POST',{parameter_id:parameter.id})).plan;
    const first=await preview();
    assert.deepEqual(first.counts,{types:1,values:1,confirmed:1,cleared:1,aliases:2,terms:1});
    assert.equal(first.parameter.name,name);
    assert.equal((await db.query('SELECT deleted_at FROM specs.parameters WHERE id=$1',[parameter.id])).rows[0].deleted_at,null);
    ok(await owner.request(specs(editedPart),'PUT',{...value,revision:'1',value:'Oval'}));
    status(await owner.request(deletePath,'POST',{parameter_id:parameter.id,confirmation:first.token}),409);
    const second=await preview();
    const history=ok(await owner.request(specs(editedPart)+'/history/'+parameter.id)).versions;
    const clearedHistory=ok(await owner.request(specs(clearedPart)+'/history/'+parameter.id)).versions;
    const archivedRows=(await db.query('SELECT * FROM specs.part_values WHERE parameter_id=$1 ORDER BY part_id',[parameter.id])).rows;
    const beforeType=ok(await owner.request(tax)).types.find((t:Json)=>t.id===type.id);
    const deleted=ok(await owner.request(deletePath,'POST',{parameter_id:parameter.id,confirmation:second.token}));
    assert.equal(deleted.deleted,true);
    assert.deepEqual(deleted.counts,second.counts);
    status(await owner.request(deletePath,'POST',{parameter_id:parameter.id,confirmation:second.token}),409);
    status(await owner.request(deletePath,'POST',{parameter_id:parameter.id}),409);
    const directory=ok(await reader.request(path)).parameters;
    const retired=directory.find((p:Json)=>p.id===parameter.id);
    assert.ok(retired.deleted_at);
    assert.equal(retired.deleted_by,ownerId);
    assert.equal(retired.can_change_format,false);
    assert.deepEqual(retired.types,[]);
    assert.equal(retired.usage_count,1);
    const archivedMerge=directory.find((p:Json)=>p.id===mergedSource.id);
    assert.equal(archivedMerge.merged_into,parameter.id);
    assert.equal(archivedMerge.deleted_at,null);
    const taxonomy=ok(await owner.request(tax));
    assert.ok(!taxonomy.parameters.some((p:Json)=>p.id===parameter.id));
    const afterType=taxonomy.types.find((t:Json)=>t.id===type.id);
    assert.deepEqual(afterType.parameter_ids,[]);
    assert.notEqual(afterType.revision,beforeType.revision);
    const event=(await db.query(`SELECT details FROM staff.audit_events WHERE event_code='specs.parameter.deleted'
      AND resource_id=$1`,[parameter.id])).rows[0];
    assert.deepEqual(JSON.parse(event.details.types),[{type_id:type.id,sort_order:null,revision:beforeType.revision}]);
    const card=ok(await owner.request(specs(editedPart)));
    assert.ok(!card.parameters.some((p:Json)=>p.id===parameter.id));
    assert.deepEqual(card.values.map((p:Json)=>p.parameter_id),[unrelated]);
    assert.ok(!ok(await owner.request(specs(clearedPart))).values.some((p:Json)=>p.parameter_id===parameter.id));
    assert.ok(!(await publicSpecs(editedPart)).some((p:Json)=>p.name===name));
    assert.deepEqual(ok(await owner.request(specs(editedPart)+'/history/'+parameter.id)).versions,history);
    assert.deepEqual(ok(await owner.request(specs(clearedPart)+'/history/'+parameter.id)).versions,clearedHistory);
    assert.deepEqual((await db.query('SELECT * FROM specs.part_values WHERE parameter_id=$1 ORDER BY part_id',[parameter.id])).rows,archivedRows);
    assert.equal((await db.query('SELECT FROM specs.current_terms WHERE term_key=$1 AND parameter_id IS NOT NULL',[typeTerm.toLowerCase()])).rowCount,0);
    assert.equal((await db.query('SELECT FROM specs.deleted_type_terms WHERE term_key=$1 AND parameter_id=$2',[typeTerm.toLowerCase(),parameter.id])).rowCount,1);
    for(const label of [name,initial.name,alias,typeTerm])
      status(await owner.request('/api/specifications/parameters','POST',{name:label,kind:'text'}),409);
    await assert.rejects(pool.query("UPDATE specs.part_values SET state='known' WHERE part_id=$1 AND parameter_id=$2",[editedPart.id,parameter.id]),
      {code:'23503',constraint:'active_parameter'});
    const system=(await db.query(`INSERT INTO specs.parameters(name,kind,identification,created_by)
      VALUES($1,'text',true,$2) RETURNING id`,['Delete system '+suffix,ownerId])).rows[0].id;
    const systemPlan=ok(await owner.request(deletePath,'POST',{parameter_id:system})).plan;
    assert.equal(ok(await owner.request(deletePath,'POST',{parameter_id:system,confirmation:systemPlan.token})).deleted,true);
  });

  it('preserves each specification decision and its original source revision through corrections and clears',async()=>{
    const p=await part(),path=specs(p),source=await confirmed(p);
    const parameter_id=ok(await owner.request(path)).parameters.find((x:Json)=>x.name==='Высота').id;
    const history=path+'/history/'+parameter_id;
    status(await new Browser().request(history),401);
    status(await (await employee(['admin.access'])).browser.request(history),403);
    status(await owner.request(history+'?before=9999999999999999999'),400);
    const d={...newValue(p),parameter_id,sources:[{id:source.id,revision:source.revision}]};
    ok(await owner.request(path,'PUT',d));
    ok(await owner.request(path,'PUT',{...d,revision:'1',finish:true}));
    ok(await owner.request(path,'PUT',{...d,revision:'2',value:'13',note:'Исправлено'}));
    ok(await owner.request(path,'PUT',{...d,revision:'3',state:'unknown',value:'',sources:[]}));
    ok(await owner.request(contentPath(p)+'/sources/'+source.id,'PUT',
      {...observation(p),findings:'Replacement text',revision:source.revision}));
    const {versions,next}=ok(await owner.request(history));
    assert.equal(next,null);
    assert.deepEqual(versions.map((v:Json)=>[v.revision,v.action,v.value]),[
      ['4','clear',null],['3','revoke','13'],['2','approve','12.5'],['1','draft','12.5']]);
    assert.deepEqual(versions[0].sources,[]);
    assert.equal(versions[1].note,'Исправлено');
    assert.equal(versions[2].sources[0].findings,'Synthetic observation');
    assert.equal(versions[2].sources[0].current,false);
    assert.deepEqual(ok(await owner.request(history+'?before=2')).versions,[versions[3]]);
    for(const table of ['specs.value_versions','specs.version_sources','evidence.source_versions']) {
      await assert.rejects(pool.query('DELETE FROM '+table+' WHERE false'),{code:'42501'});
      await assert.rejects(pool.query('INSERT INTO '+table+' DEFAULT VALUES'),{code:'42501'});
    }
  });

  it('validates enumerations and distinguishes unknown, false, not applicable and explicit absence',async()=>{
    const p=await part(),path=specs(p);
    const choices=ok(await owner.request(path)).parameters;
    const side=choices.find((x:Json)=>x.name==='Сторона');
    const primer=choices.find((x:Json)=>x.name==='Грунт');
    assert.ok(side.common);
    const d={...newValue(p),parameter_id:side.id};
    status(await owner.request(path,'PUT',{...d,value:'Сверху'}),400);
    status(await owner.request(path,'PUT',{...d,value:'нет',parameter_id:primer.id}),400);
    status(await owner.request(path,'PUT',{...newValue(p),create:{name:'Choice',kind:'choice',options:['A','a']}}),400);
    const first=ok(await owner.request(path,'PUT',{...d,parameter_id:primer.id,value:'Нет'})).values[0];
    assert.equal(first.value,'Нет');
    const res=await Promise.all(['na','absent'].map(state=>owner.request(path,'PUT',{...d,state,value:''})));
    assert.deepEqual(res.map(r=>r.status).sort(),[200,409]);
    const next=ok(await owner.request(path,'PUT',{...d,revision:'1',state:'absent',value:''})).values[0];
    assert.equal(next.state,'absent');
    assert.equal(next.value,null);
    const clear=ok(await owner.request(path,'PUT',{...d,revision:'2',state:'unknown',value:''})).values[0];
    assert.equal(clear.state,'unknown');
    status(await owner.request(path,'PUT',{...d,value:'Правая'}),409);
    const renamed=await save(p,{name:'Updated'});
    assert.equal(ok(await owner.request(path)).values.some((v:Json)=>v.stale),false);
    await save(renamed,{number:'NEW-1'});
    assert.equal(ok(await owner.request(path)).values.find((v:Json)=>v.parameter_id===primer.id).stale,true);
  });

  it('allows administrators to set a positive daily limit above 1000 without granting provider access',async()=>{
    const path='/api/configuration/research-limit', settings='/api/research/settings';
    const staff=await employee(['admin.access']);
    const initial=ok(await owner.request(path));
    const body={revision:initial.revision,daily_limit:5000};
    const provider={...body,model:'gpt-5.4-mini',enabled:false};
    status(await staff.browser.request(path),403);
    status(await staff.browser.request(path,'PUT',body),403);
    await db.query("INSERT INTO staff.user_groups(user_id,group_id) SELECT $1,id FROM staff.groups WHERE code='administrators'",[staff.userId]);
    assert.deepEqual(ok(await staff.browser.request(path)),initial);
    status(await staff.browser.request(settings,'PUT',provider),403);
    status(await staff.browser.request(path,'PUT',provider),400);
    status(await staff.browser.request(path,'PUT',body,{csrf:false}),403);
    for(const daily_limit of [0,-1,2.5,Number.MAX_SAFE_INTEGER+1]) {
      status(await owner.request(settings,'PUT',{...provider,daily_limit}),400);
      status(await staff.browser.request(path,'PUT',{...body,daily_limit}),400);
    }
    ok(await staff.browser.request(path,'PUT',body));
    status(await owner.request(settings,'PUT',provider),409);
    status(await owner.request(path,'PUT',body),409);
    const saved=ok(await owner.request(settings));
    assert.equal(saved.daily_limit,5000);
    assert.equal(saved.used,initial.used);
    assert.equal(saved.enabled,false);
    const log=await db.query("SELECT details FROM staff.audit_events WHERE event_code='enrichment.limit.updated' AND actor_user_id=$1",[staff.userId]);
    assert.deepEqual(log.rows[0].details,{before:String(initial.daily_limit),after:'5000'});
    ok(await owner.request(settings,'PUT',{...provider,revision:saved.revision,daily_limit:3000000000}));
    const changed=ok(await staff.browser.request(path));
    assert.equal(changed.daily_limit,3000000000);
    ok(await owner.request(path,'PUT',{revision:changed.revision,daily_limit:initial.daily_limit}));
  });

  it('runs web research per block without changing identity, redacts secrets and enforces quotas', async () => {
    const p = await part(), path = '/api/research/parts/' + p.id, adminPath = '/api/research/settings';
    const operator = (await employee(['admin.access','catalog.read','catalog.manage'])).browser;
    const reader = (await employee(['admin.access','catalog.read'])).browser;
    const config = ok(await owner.request(adminPath));
    assert.equal(config.enabled, false);
    const key = 'sk-' + randomBytes(24).toString('hex');
    const body = { key, revision: config.revision, model: 'gpt-5.4-mini', enabled: true, daily_limit: 3 };
    status(await operator.request(adminPath, 'PUT', body), 403);
    status(await owner.request(adminPath, 'PUT', body, { csrf: false }), 403);
    const launch = { ...basis(p), block: 'text', settings_revision: config.revision };
    status(await owner.request(path, 'POST', launch), 400);
    ok(await owner.request(adminPath, 'PUT', body));
    status(await owner.request(adminPath, 'PUT', body), 409);
    const active = ok(await owner.request(adminPath));
    assert.equal(active.configured, true);
    assert.equal(JSON.stringify(active).includes(key), false);
    launch.settings_revision = active.revision;
    status(await reader.request(path, 'POST', launch), 403);
    status(await owner.request(path, 'POST', { ...launch, extra: 'ignored?' }), 400);
    status(await operator.request(path, 'POST', { ...launch, model:'unknown' }), 400);
    status(await operator.request(path, 'POST', { ...launch, model:'claude-opus-5-5' }), 400);
    assert.equal(ok(await owner.request(adminPath)).used,0);
    const job = ok(await operator.request(path, 'POST', launch));
    status(await owner.request(path, 'POST', launch), 409);
    const finish = async (id: string) => {
      for (let i=0; i<100; i++) {
        const row = ok(await owner.request(path)).runs.find((r: Json) => r.id === id);
        if (row.status !== 'running') return row;
        await delay(30);
      }
      throw new Error('Research mock timed out');
    };
    const result = await finish(job.id);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.result.name, 'Фільтр');
    assert.equal(result.result.sources[0].url, 'https://example.org/part');
    assert.equal(result.usage.web_calls, 1);
    assert.equal(result.usage.input_tokens, 120);
    assert.equal(JSON.stringify(result).includes(key), false);
    const request = researchRequests[0]!;
    assert.equal(request.model, active.model);
    assert.equal(request.tool_choice, 'required');
    assert.equal(request.store, false);
    assert.deepEqual(request.tools, [{ type: 'web_search' }]);
    assert.deepEqual(JSON.parse(request.input), { brand: p.brand_name, part_number: '00123', language: 'ru' });
    assert.equal(request.text.format.strict, true);
    assert.equal(request.text.format.schema.additionalProperties, false);
    assert.equal(request.text.format.schema.properties.part_type, undefined);
    const existing=await category('Двигатель');
    const tax = ok(await operator.request(path, 'POST', { ...launch, block: 'classification', model:'gpt-6.2-sol' }));
    const recommendation = await finish(tax.id);
    assert.equal(recommendation.model,'gpt-6.2-sol');
    assert.equal(recommendation.prompt_version,15);
    const context=JSON.parse(researchRequests.at(-1)?.input).taxonomy;
    assert.ok(context.category_paths.some((path:string[])=>path[0]==='Двигатель'));
    assert.ok(!JSON.stringify(context).includes(existing.id));
    assert.equal(recommendation.result.anchors[0].id,existing.id);
    assert.equal(recommendation.result.changes.length,1);
    const revision=existing.revision;
    const rename={revision,parent_id:null,name:'Система двигателя',expected_path:['Устарело'],expected_parent:[]};
    status(await owner.request('/api/taxonomy/categories/'+existing.id,'PUT',rename),409);
    ok(await owner.request('/api/taxonomy/categories/'+existing.id,'PUT',{...rename,expected_path:['Двигатель']}));
    status(await owner.request('/api/taxonomy/parts/'+p.id,'PUT',{part_revision:p.revision,revision:'0',type_id:null,category_ids:[],primary_id:null,
      proposal:{run_id:tax.id,brand_revision:p.brand_revision,paths:[['Двигатель','Фильтры']],anchors:[recommendation.result.anchors[0]]}}),409);
    assert.equal(ok(await operator.request(path)).classification_draft.id,tax.id);
    assert.equal((await list({progress:'review',brand_id:p.brand_id})).parts[0].tax_review,true);
    assert.match(researchRequests.at(-1)?.instructions,/Форсунка омывателя фары/);
    assert.match(researchRequests.at(-1)?.instructions,/сторону, место установки, цвет, размеры/);
    assert.equal(researchRequests.at(-1)?.model,'gpt-6.2-sol');
    assert.equal(ok(await owner.request(adminPath)).revision,active.revision);
    assert.equal(recommendation.result.part_type, 'Фильтр');
    assert.equal(recommendation.language, 'ru');
    assert.equal(ok(await owner.request('/api/taxonomy/parts/' + p.id)).revision, '0');
    const auto = ok(await owner.request(contentPath(p)));
    assert.equal(auto.sources.length, 1);
    assert.equal(auto.sources[0].decision, 'pending');
    assert.equal(auto.texts[0].status, 'draft');
    assert.equal(auto.texts[0].language, 'ru');
    assert.equal((await detail(p.id)).revision, p.revision);
    status(await reader.request(path + '/' + job.id + '/dismiss', 'POST', {}), 403);
    ok(await owner.request(path + '/' + job.id + '/dismiss', 'POST', {}));
    assert.ok(ok(await owner.request(path)).runs.find((r: Json) => r.id === job.id).dismissed_at);
    const restore=path+'/'+job.id+'/restore';
    status(await reader.request(restore,'POST',{}),403);
    status(await owner.request(restore,'POST',{},{csrf:false}),403);
    ok(await owner.request(restore,'POST',{}));
    status(await owner.request(restore,'POST',{}),409);
    assert.equal(ok(await owner.request(path)).runs.find((r: Json) => r.id===job.id).dismissed_at,null);
    assert.deepEqual(ok(await owner.request(contentPath(p))).texts,auto.texts);
    const taxRun=path+'/'+tax.id;
    ok(await owner.request(taxRun+'/dismiss','POST',{}));
    assert.ok(!ok(await owner.request(path)).classification_draft);
    ok(await owner.request(taxRun+'/restore','POST',{}));
    assert.equal(ok(await owner.request(path)).classification_draft.id,tax.id);
    const untrusted = await finish(ok(await owner.request(path, 'POST', launch)).id);
    assert.equal(untrusted.status, 'failed');
    assert.equal(untrusted.result, null);
    assert.match(untrusted.error, /Ссылка/);
    status(await owner.request(path, 'POST', launch), 429);
    assert.equal(ok(await owner.request(adminPath)).used, 3);
    assert.equal((await db.query("SELECT id FROM staff.audit_events WHERE details::text LIKE $1", ['%' + key + '%'])).rowCount, 0);
    await save(p, { number: 'DIFFERENT' });
    assert.ok(ok(await owner.request(path)).runs.every((r: Json) => r.stale));
    status(await owner.request(path, 'POST', launch), 409);
  });

  it('shows current failures per block beyond the history page and clears them after retry or identity change',async()=>{
    const p=await part(),url='/api/research/parts/'+p.id;
    const record=async(block:string,state:string,minutes:number)=>db.query(`INSERT INTO enrichment.runs
      (part_id,brand_id,brand,number,block,language,model,started_by,status,error,started_at,dispatched_at,finished_at,result)
      VALUES($1,$2,$3,$4,$5,'ru','gpt-5.4-mini',$6,$7,CASE WHEN $7='failed' THEN 'Ошибка формата' END,
        now()-interval '2 days'-$8*interval '1 minute',now()-interval '2 days',
        CASE WHEN $7<>'running' THEN now()-interval '2 days' END, CASE WHEN $7='completed' THEN '{}'::jsonb END)`,
      [p.id,p.brand_id,p.brand_name,p.numbers[0].number,block,ownerId,state,minutes]);
    await record('text','completed',31);
    await record('specifications','failed',30);
    await record('relations','failed',28);
    await record('relations','completed',27);
    for(let i=1;i<=11;i++) await record('media','completed',i);
    const filtered=async()=>list({brand_id:p.brand_id,progress:'failed'});
    const history=ok(await owner.request(url));
    assert.ok(history.runs.every((r:Json)=>r.status==='completed'));
    assert.equal(history.total,15);
    assert.equal(history.latest_text.page,2);
    assert.equal(history.latest_text.result,undefined);
    const second=ok(await owner.request(url+'?page=2'));
    assert.equal(history.latest_text.id,second.runs.find((r:Json)=>r.block==='text').id);
    assert.equal(history.failures.length,1);
    assert.equal(history.failures[0].block,'specifications');
    assert.equal(history.failures[0].error,'Ошибка формата');
    assert.deepEqual((await filtered()).parts[0].failures,history.failures);
    await record('specifications','completed',0);
    assert.equal((await filtered()).total,0);
    await record('classification','running',25);
    assert.match((await filtered()).parts[0].failures[0].error,/истекло/);
    await record('text','failed',0);
    assert.equal(ok(await owner.request(url)).latest_text.status,'failed');
    await save(p,{number:'NEW-ID'});
    assert.equal(ok(await owner.request(url)).latest_text,null);
    assert.deepEqual(ok(await owner.request(url)).failures,[]);
    assert.equal((await filtered()).total,0);
  });

  it('queues missing descriptions only, approves selected evidence and translates saved Russian text', async () => {
    const settings = '/api/research/settings';
    const cfg = ok(await owner.request(settings));
    ok(await owner.request(settings,'PUT',{ model:cfg.model,enabled:true,daily_limit:25,revision:cfg.revision }));
    const current = ok(await owner.request(settings));
    const a=await part(), b=await part(), path='/api/research/parts/'+a.id;
    const body={ block:'text',settings_revision:current.revision,parts:[a,b].map(p=>({id:p.id,...basis(p)})) };
    const added=ok(await owner.request('/api/research/batch','POST',body));
    assert.equal(added.count,2);
    const waitForQueue=async () => {
      for (let i=0;i<100;i++) {
        if (!(await db.query("SELECT FROM enrichment.runs WHERE status='running'")).rowCount) return;
        await delay(40);
      }
      assert.fail('Queue did not finish');
    };
    await waitForQueue();
    assert.equal(ok(await owner.request('/api/research/batch','POST',body)).skipped.length,2);
    const saved=ok(await owner.request(contentPath(a)));
    assert.equal(saved.texts.length,1);
    assert.equal(saved.sources.length,1);
    const review=ok(await owner.request(contentPath(a)+'/texts/ru','PUT',{
      ...translation(a,saved.sources),name:'Масляный фильтр',revision:saved.texts[0].revision,finish:true,
    }));
    assert.equal(review.texts[0].status,'reviewed');
    assert.equal(review.sources[0].decision,'accepted');
    assert.equal((await list({brand_id:a.brand_id,progress:'draft'})).total,0);
    const request={...basis(a),settings_revision:current.revision,block:'translation',model:'gpt-6-luna',input_revision:review.texts[0].revision,target_revision:'0'};
    ok(await owner.request(path,'POST',request));
    await waitForQueue();
    const translated=ok(await owner.request(contentPath(a)));
    assert.equal(translated.texts.length,2);
    assert.equal(translated.texts[1].status,'draft');
    assert.deepEqual((await list({brand_id:a.brand_id,progress:'mine'})).parts[0].text_states,{ru:'ready',uk:'draft'});
    assert.equal(researchRequests.at(-1)?.tools,undefined);
    assert.equal(researchRequests.at(-1)?.model,'gpt-6-luna');
    assert.equal(JSON.parse(researchRequests.at(-1)?.input).name,'Масляный фильтр');
    status(await owner.request(path,'POST',request),409);
    ok(await owner.request(contentPath(a)+'/texts/uk','PUT',{ ...translation(a,translated.sources),revision:translated.texts[1].revision,finish:true }));
    assert.equal((await list({brand_id:a.brand_id,progress:'ready'})).total,1);
    assert.equal((await list({brand_id:b.brand_id,progress:'working'})).total,1);
    assert.equal((await list({brand_id:b.brand_id,progress:'draft'})).total,1);
    assert.equal((await list({brand_id:b.brand_id,progress:'review'})).total,1);
    assert.equal((await list({brand_id:b.brand_id})).parts[0].source_count,1);
    await save(a,{name:'Renamed'});
    assert.equal(ok(await owner.request(contentPath(a))).texts.length,2);
    assert.equal((await list({brand_id:a.brand_id,progress:'ready'})).total,1);
  });

  it('separates provider keys and keeps valid Claude sources when an unrelated link is returned', async () => {
    const path='/api/research/settings';
    const current=ok(await owner.request(path));
    const body={model:'claude-sonnet-5-5',revision:current.revision,enabled:true,daily_limit:25};
    status(await owner.request(path,'PUT',{...body,key:'sk-'+randomBytes(20).toString('hex')}),400);
    ok(await owner.request(path,'PUT',{...body,key:'sk-ant-'+randomBytes(20).toString('hex')}));
    const active=ok(await owner.request(path));
    assert.ok(active.providers.openai.configured && active.providers.anthropic.configured);
    const p=await part();
    const url='/api/research/parts/'+p.id;
    ok(await owner.request(url,'POST',{...basis(p),block:'text',settings_revision:active.revision}));
    for(let i=0;i<60;i++){
      const row=ok(await owner.request(url)).runs[0];
      if(row.status==='running'){await delay(40);continue;}
      assert.equal(row.status,'completed',row.error);
      assert.equal(row.result.sources.length,1);
      assert.match(row.result.uncertainty,/исключена/);
      assert.equal(ok(await owner.request(contentPath(p))).sources.length,1);
      return;
    }
    assert.fail('Claude run did not complete');
  });

  it('pins the selected provider for each order without changing defaults or rerouting queued searches', async () => {
    const settings='/api/research/settings', batch='/api/research/batch';
    const operator=(await employee(['admin.access','catalog.read','catalog.manage'])).browser;
    const before=ok(await operator.request(settings));
    assert.equal(before.model,'claude-sonnet-5-5');
    const parts=[];
    for(let i=0;i<4;i++) {
      const p=await part();
      parts.push({id:p.id,...basis(p)});
    }
    const body={parts,block:'text',settings_revision:before.revision,model:'gpt-6.3-astra'};
    status(await operator.request(batch,'POST',{...body,model:'not-listed'}),400);
    const start=researchRequests.length;
    const group=ok(await operator.request(batch,'POST',body));
    assert.equal(group.count,4);
    const unchanged=ok(await operator.request(settings));
    assert.equal(unchanged.model,before.model);
    assert.equal(unchanged.revision,before.revision);
    assert.equal(unchanged.used,before.used+4);
    ok(await owner.request(settings,'PUT',{revision:before.revision,enabled:true,model:'gpt-5.4-mini',daily_limit:25}));
    const current=ok(await owner.request(settings));
    const target=await part(), path='/api/research/parts/'+target.id;
    const order={...basis(target),block:'text',settings_revision:current.revision,model:'claude-haiku-5-5'};
    status(await operator.request(path,'POST',{...order,settings_revision:before.revision}),409);
    const job=ok(await operator.request(path,'POST',order));
    for(let i=0;i<100;i++){
      if (!(await db.query("SELECT FROM enrichment.runs WHERE status='running'")).rowCount) break;
      await delay(40);
    }
    const runs=(await db.query('SELECT model,status FROM enrichment.runs WHERE batch_id=$1',[group.batch_id])).rows;
    assert.deepEqual(runs,parts.map(()=>({model:body.model,status:'completed'})));
    assert.deepEqual(researchRequests.slice(start).map(r=>r.model),parts.map(()=>body.model));
    const row=ok(await operator.request(path)).runs[0];
    assert.equal(row.id,job.id);
    assert.equal(row.status,'completed',row.error);
    assert.equal(row.model,order.model);
    assert.equal(claudeRequests.at(-1)?.model,order.model);
    assert.equal(ok(await operator.request(settings)).model,current.model);
    assert.equal((await db.query("SELECT details->>'model' AS model FROM staff.audit_events WHERE event_code='enrichment.run.started' AND resource_id=$1",[job.id])).rows[0].model,order.model);
  });

  it('reuses approved terminology from the same type or any assigned category, excluding stale and unrelated values',async()=>{
    const p=await part(), typePeer=await part(), categoryPeer=await part(), unrelated=await part(), draft=await part();
    const type=ok(await owner.request(tax+'/types','POST',{name:'Body '+randomUUID(),description:'',category_ids:[]})).type;
    const c=await category('Trim '+randomUUID()),primary=await category('Main '+randomUUID());
    ok(await classify(p,'0',type.id,[primary.id,c.id],primary.id));
    ok(await classify(typePeer,'0',type.id,[]));
    ok(await classify(categoryPeer,'0',null,[c.id],c.id));
    ok(await classify(draft,'0',type.id,[]));
    const color=async()=>ok(await owner.request(specs(p))).parameters.find((f:Json)=>f.name==='Цвет');
    const parameter_id=(await color()).id;
    for(const [item,value] of [[typePeer,'Чёрный'],[categoryPeer,'Синий'],[unrelated,'Красный'],[draft,'Белый']] as const) {
      const {id,revision}=await confirmed(item);
      ok(await owner.request(specs(item),'PUT',{...newValue(item),parameter_id,value,sources:[{id,revision}],finish:item!==draft}));
    }
    assert.deepEqual((await color()).examples,['Чёрный','Синий']);
    assert.equal((await color()).related,true);
    assert.deepEqual(ok(await owner.request(specs(p))).values,[]);
    status(await owner.request(specs(p),'PUT',{...newValue(p),create:{name:'Цвет  детали',kind:'text'}}),409);
    await save(typePeer,{number:'CHANGED-'+randomUUID()});
    assert.deepEqual((await color()).examples,['Синий']);
  });

  it('uses the exact pending type for a batch search without assigning it or importing other article facts',async()=>{
    const type=ok(await owner.request(tax+'/types','POST',{name:'Фильтр',description:'',category_ids:[]})).type;
    const peer=await part(),target=await part();
    ok(await classify(peer,'0',type.id,[]));
    const {id,revision}=await confirmed(peer);
    const color=ok(await owner.request(specs(peer))).parameters.find((f:Json)=>f.name==='Цвет');
    ok(await owner.request(specs(peer),'PUT',{...newValue(peer),parameter_id:color.id,value:'Тёмно-синий',
      note:'Internal note',sources:[{id,revision}],finish:true}));
    const settings=ok(await owner.request('/api/research/settings'));
    const batch=ok(await owner.request('/api/research/batch','POST',{settings_revision:settings.revision,
      parts:[{id:target.id,...basis(target)}],blocks:['specifications','classification'],model:'gpt-5.4-mini'}));
    assert.equal(batch.count,2);
    for(let i=0;i<100;i++) {
      if(!(await db.query("SELECT FROM enrichment.runs WHERE batch_id=$1 AND status='running'",[batch.batch_id])).rowCount) break;
      await delay(40);
    }
    const input=researchRequests.at(-1)!.input;
    const fields=JSON.parse(input).specification_vocabulary.fields;
    assert.deepEqual(fields.find((f:Json)=>f.name==='Цвет').examples,['Тёмно-синий']);
    assert.ok(!input.includes(peer.id) && !input.includes('Internal note') && !input.includes(id));
    const data=ok(await owner.request(specs(target)));
    assert.equal(data.type,null);
    assert.ok(data.values.every((v:Json)=>v.parameter_id!==color.id));
  });

  it('keeps competing specification claims with their own matched URLs, independent of reviewed texts', async () => {
    const p=await part(), path='/api/research/parts/'+p.id;
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const source=await confirmed(p);
    for(const lang of ['ru','uk']) ok(await owner.request(contentPath(p)+'/texts/'+lang,'PUT',{...translation(p,[source]),finish:true}));
    const before=ok(await owner.request(contentPath(p))).texts;
    const settings=ok(await owner.request('/api/research/settings'));
    const launch={block:'specifications',settings_revision:settings.revision,model:'gpt-6.2-sol'};
    const batch={...launch,parts:[{id:p.id,...basis(p)}]};
    status(await reader.request(path,'POST',{...launch,...basis(p)}),403);
    const job=ok(await owner.request('/api/research/batch','POST',batch));
    assert.equal(job.count,1);
    const finished=async()=>{
      for(let i=0;i<100;i++){
        const data=ok(await owner.request(path)), run=data.runs[0];
        if(run.status==='running'){await delay(40);continue;}
        assert.equal(run.status,'completed',run.error);
        assert.equal(data.latest_spec_id,run.id);
        return run;
      }
      assert.fail('Search timed out');
    };
    const run=await finished();
    assert.equal(run.id,job.id);
    assert.equal(run.prompt_version,4);
    const input=JSON.parse(researchRequests.at(-1)!.input);
    const fields=input.specification_vocabulary.fields;
    assert.deepEqual(fields.find((f:Json)=>f.name==='Сторона').options,['Левая','Правая','Центр']);
    assert.equal(fields.find((f:Json)=>f.name==='Цвет').examples,undefined);
    assert.ok(fields.every((f:Json)=>!f.id && !f.part_id && !f.note));
    assert.match(researchRequests.at(-1)?.instructions,/2 CP/);
    assert.deepEqual(run.result.attributes,[
      {parameter:'Напряжение',value:'12',unit:'В',source_urls:['https://example.org/part']},
      {parameter:'Напряжение',value:'24',unit:'В',source_urls:['https://example.org/manual']},
      {parameter:'Длина',value:'45',unit:'мм',source_urls:['https://example.org/part']},
    ]);
    assert.deepEqual(run.result.drafted,['Длина']);
    const assessment=specs(p)+'/assessment';
    status(await new Browser().request(assessment),401);
    status(await (await employee(['admin.access'])).browser.request(assessment),403);
    const assess=async()=>ok(await reader.request(assessment)).assessment;
    const result=await assess();
    assert.equal(result.items.find((i:Json)=>i.parameter==='Длина').outcome,'legacy');
    assert.ok(result.items.find((i:Json)=>i.parameter==='Напряжение').reasons.includes('conflict'));
    assert.equal(result.batch_id,job.batch_id);
    const length=result.items.find((i:Json)=>i.parameter==='Длина');
    const version=ok(await reader.request(specs(p)+'/history/'+length.parameter_id)).versions[0];
    assert.equal(version.method,'api');
    assert.equal(version.run_id,run.id);
    assert.equal(version.batch_id,job.batch_id);
    const report=await specificationReport(pool);
    assert.ok(report.expanded.parameters>report.strict.parameters);
    assert.deepEqual(await specificationReport(pool),report);
    assert.doesNotMatch(JSON.stringify(report),/example.org|Длина|[0-9a-f]{8}-/);
    assert.deepEqual((await preview(p)).review.specifications.parameters,['напряжение']);
    const values=ok(await owner.request('/api/specifications/parts/'+p.id)).values;
    assert.equal(values.length,1);
    assert.equal(values[0].value,'45');
    assert.equal(values[0].reviewed_at,null);
    assert.equal(values[0].sources.length,1);
    assert.match(run.result.uncertainty,/исключена/);
    assert.equal(ok(await owner.request(contentPath(p))).sources.length,3);
    assert.deepEqual(ok(await owner.request(contentPath(p))).texts,before);
    const review={brand_id:p.brand_id,progress:'review'};
    assert.equal((await list(review)).parts[0].spec_review,true);
    assert.equal((await list({...review,progress:'ready'})).total,1);
    assert.equal(ok(await owner.request('/api/research/batch','POST',batch)).count,0);
    const seen=path+'/'+job.id+'/seen';
    status(await reader.request(seen,'POST',{}),403);
    status(await owner.request(seen,'POST',{},{csrf:false}),403);
    ok(await owner.request(seen,'POST',{}));
    status(await owner.request(seen,'POST',{}),409);
    assert.equal((await list(review)).total,0);
    assert.equal(ok(await owner.request(path)).runs[0].seen_by,ownerId);
    assert.ok((await assess()).items.every((i:Json)=>i.outcome==='protected'));
    assert.equal((await preview(p)).review.specifications.conflicts,0);
    ok(await owner.request(path,'POST',{...launch,...basis(p)}));
    const next=await finished();
    assert.deepEqual(next.result.drafted,[]);
    assert.equal(ok(await owner.request(contentPath(p))).sources.length,3);
    await save(p,{number:'REPLACED'});
    assert.equal(ok(await owner.request(path)).latest_spec_id,undefined);
    status(await owner.request(path+'/'+next.id+'/seen','POST',{}),409);
  });

  it('separates identifying a photo from rights, validates decisions and invalidates changed evidence',async()=>{
    const p=await part(),path='/api/media/parts/'+p.id;
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const body={...basis(p),revision:'0',kind:'photo',caption:'Маркировка',url:'https://example.org/source',
      image_url:'https://example.org/image.jpg',decision:'exact',rights:'unknown'};
    status(await reader.request(path,'PUT',body),403);
    status(await owner.request(path,'PUT',body,{csrf:false}),403);
    status(await owner.request(path,'PUT',{...body,image_url:'javascript:bad'}),400);
    status(await owner.request(path,'PUT',{...body,rights:'allowed'}),400);
    const row=ok(await owner.request(path,'PUT',body)).items[0];
    assert.equal(row.eligible,false);
    assert.equal(ok(await reader.request(path)).items[0].caption,body.caption);
    const edit={...body,id:row.id,revision:row.revision,source_revision:row.current_revision,rights:'allowed',rights_note:'Собственное фото'};
    status(await owner.request(path,'PUT',{...edit,decision:'rejected'}),400);
    const reviewed=ok(await owner.request(path,'PUT',edit)).items[0];
    assert.equal(reviewed.eligible,true);
    status(await owner.request(path,'PUT',edit),409);
    const other=await part();
    status(await owner.request('/api/media/parts/'+other.id,'PUT',{...edit,...basis(other)}),404);
    ok(await owner.request(contentPath(p)+'/sources/'+row.source_id+'/review','POST',
      {...basis(p),revision:row.current_revision,decision:'rejected',review_note:'Неверный номер'}));
    const stale=ok(await owner.request(path)).items[0];
    assert.ok(stale.stale && !stale.eligible);
    assert.equal((await list({brand_id:p.brand_id,progress:'stale'})).parts[0].media_stale,true);
    status(await owner.request(path,'PUT',{...edit,revision:reviewed.revision}),409);
    status(await owner.request(path,'PUT',{...edit,revision:reviewed.revision,source_revision:stale.current_revision}),409);
  });

  it('reserves missing blocks together, saves separate diagram leads and links only reviewed positions in context',async()=>{
    const p=await part(),path='/api/media/parts/'+p.id,history='/api/research/parts/'+p.id;
    const settings=ok(await owner.request('/api/research/settings'));
    const order={settings_revision:settings.revision,model:'gpt-5.4-mini',parts:[{id:p.id,...basis(p)}],blocks:['media','classification']};
    const batch='/api/research/batch';
    status(await owner.request(batch,'POST',{...order,blocks:['media','media']}),400);
    status(await owner.request(batch,'POST',{...order,block:'text'}),400);
    await db.query('UPDATE enrichment.settings SET daily_limit=$1',[settings.used+1]);
    status(await owner.request(batch,'POST',order),429);
    assert.equal(ok(await owner.request(history)).runs.length,0);
    await db.query('UPDATE enrichment.settings SET daily_limit=100');
    const jobs=ok(await owner.request(batch,'POST',order));
    assert.equal(jobs.count,2);
    const complete=async()=>{
      for(let i=0;i<100;i++){
        const runs=ok(await owner.request(history)).runs;
        if(runs.some((r:Json)=>r.status==='running')){await delay(40);continue;}
        for(const run of runs) assert.equal(run.status,'completed',run.error);
        return runs;
      }
      assert.fail('Search timed out');
    };
    const runs=await complete();
    assert.ok(runs.every((r:Json)=>r.batch_id===jobs.batch_id));
    assert.match(runs.find((r:Json)=>r.block==='media').result.uncertainty,/исключена/);
    const first=ok(await owner.request(path));
    assert.equal(first.items.length,2);
    assert.equal(first.groups.length,0);
    assert.equal(ok(await owner.request(contentPath(p))).sources.length,1);
    assert.equal((await list()).recent_drafts.filter((d:Json)=>d.id===p.id).length,1);
    const summary=(await list({brand_id:p.brand_id,progress:'working',classification:'no_images'})).parts[0];
    assert.equal(summary.pending_images,2);
    assert.equal(summary.image_count,0);
    assert.equal((await list({brand_id:p.brand_id,progress:'mine'})).parts[0].media_review,true);
    const row=first.items.find((i:Json)=>i.callout==='03A');
    const body={...basis(p),kind:'diagram',caption:'Фильтр',url:row.url,group_name:row.group_name,title:row.title,
      code:row.code,configuration:row.configuration,callout:row.callout,decision:'exact',rights:'unknown'};
    const edit={...body,id:row.id,revision:row.revision,source_revision:row.current_revision};
    status(await owner.request(path,'PUT',{...edit,callout:''}),400);
    const checked=ok(await owner.request(path,'PUT',edit));
    assert.deepEqual(checked.groups,[row.group_name]);
    const second=first.items.find((i:Json)=>i.callout==='04');
    ok(await owner.request(path,'PUT',{...edit,id:second.id,callout:'04',decision:'rejected',note:'Соседняя деталь'}));
    const other=await part(),otherPath='/api/media/parts/'+other.id;
    const neighbor={...body,...basis(other),revision:'0',callout:'07'};
    ok(await owner.request(otherPath,'PUT',{...neighbor,configuration:'F2'}));
    const current=async()=>ok(await owner.request(path)).items.find((i:Json)=>i.id===row.id);
    assert.deepEqual((await current()).neighbors,[]);
    ok(await owner.request(otherPath,'PUT',neighbor));
    assert.equal((await current()).neighbors[0].callout,'07');
    assert.equal(ok(await owner.request(batch,'POST',order)).count,0);
    ok(await owner.request(history,'POST',{...basis(p),block:'media',model:order.model,settings_revision:settings.revision}));
    await complete();
    const repeat=ok(await owner.request(path));
    assert.equal(repeat.items.length,2);
    assert.deepEqual(repeat.items.map((i:Json)=>i.decision).sort(),['exact','rejected']);
    assert.deepEqual(ok(await owner.request(history+'?scope=media')),{runs:[],failures:[]});
    const pending=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,prompt_version,dispatched_at)
      SELECT $1,$2,$3,$4,b.block,'ru','test',$5,13,clock_timestamp() FROM (VALUES('media'),('classification')) b(block) RETURNING id,block`,
      [p.id,p.brand_id,p.brand_name,p.numbers.find((n:Json)=>n.is_primary).number,ownerId])).rows;
    const mediaRun=pending.find(r=>r.block==='media');
    try {
      const live=ok(await owner.request(history+'?scope=media'));
      assert.deepEqual(live,{runs:[{id:mediaRun.id,block:'media',status:'running',model:'test',
        diagram_id:null,input_revision:null,parked:false,resume_allowed:false}],failures:[]});
      await db.query(`UPDATE enrichment.runs SET status='failed',finished_at=clock_timestamp(),error='Synthetic failure'
        WHERE id=ANY($1::uuid[])`,[pending.map(r=>r.id)]);
      const failed=ok(await owner.request(history+'?scope=media'));
      assert.deepEqual(failed.runs,[]);
      assert.deepEqual(failed.failures.map((f:Json)=>[f.block,f.error]),[['media','Synthetic failure']]);
    } finally {await db.query('DELETE FROM enrichment.runs WHERE id=ANY($1::uuid[])',[pending.map(r=>r.id)]);}
    await save(other,{number:'CHANGED'});
    assert.deepEqual((await current()).neighbors,[]);
  });

  it('applies edited classification paths together, retaining siblings and rolling back on conflict',async()=>{
    const p=await part(),path=tax+'/parts/'+p.id,old=await category('Моя рубрика');
    const original=ok(await classify(p,'0',null,[old.id],old.id));
    const begun=await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,status,finished_at,result)
      SELECT p.id,b.id,b.name,n.number,'classification','ru','test',$2,'completed',now(),'{}'
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE p.id=$1 RETURNING id`,[p.id,ownerId]);
    const run_id=begun.rows[0].id;
    const root=await category('Система смазки');
    const proposal={run_id,brand_revision:p.brand_revision,type_name:'Фильтр для теста',
      paths:[['Система смазки','Фильтры','Навинчиваемые'],['Система смазки','Фильтры','Вставки'],['Расходники для теста','Вставки']]};
    const body={...original,proposal};
    status(await owner.request(path,'PUT',{...body,proposal:{...proposal,run_id:randomUUID()}}),409);
    status(await owner.request(path,'PUT',{...body,proposal:{...proposal,paths:[[' ']]}}),400);
    status(await owner.request(path,'PUT',{...body,category_ids:[old.id,randomUUID()]}),400);
    const tree=async()=>ok(await owner.request(tax));
    assert.ok(!(await tree()).categories.some((c:Json)=>c.parent_id===root.id));
    assert.ok(!(await tree()).types.some((t:Json)=>t.name===proposal.type_name));
    const applied=ok(await owner.request(path,'PUT',body));
    assert.equal(applied.primary_id,old.id);
    assert.equal(applied.category_ids.length,4);
    const after=await tree();
    assert.equal(after.categories.filter((c:Json)=>c.parent_id===root.id).length,1);
    assert.ok(after.types.some((t:Json)=>t.id===applied.type_id && t.name===proposal.type_name));
    assert.ok(!applied.category_ids.includes(root.id));
    status(await owner.request(path,'PUT',body),409);
    const repeat=ok(await owner.request(path,'PUT',{...applied,proposal}));
    assert.deepEqual(repeat.category_ids,applied.category_ids);
    assert.equal(repeat.type_id,applied.type_id);
    assert.equal((await tree()).categories.length,after.categories.length);
    const other=await save(p,{number:'NEW-CODE'});
    status(await owner.request(path,'PUT',{...repeat,part_revision:other.revision,proposal}),409);
  });

  const vehicleClaim={make:'Example',model:'Delta',generation:'II',modification:'Hybrid',year_from:'2023',year_to:'2023',
    market:'EU',verdict:'fits',note:'Тест',production_from:'2020-09',production_to:'2023-06-30',engine:'ABC',body:'',
    trim:'',transmission:'',drive:'',equipment:''};
  it('keeps competing fitment drafts, reuses vehicles and filters only confirmed conflict-free matches',async()=>{
    const p=await part(),path='/api/fitment/parts/'+p.id,history='/api/research/parts/'+p.id;
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const settings=ok(await owner.request('/api/research/settings'));
    const order={settings_revision:settings.revision,model:'gpt-5.4-mini',parts:[{id:p.id,...basis(p)}],blocks:['fitment']};
    const search=async()=>{
      for(let i=0;i<100;i++){
        const job=ok(await owner.request(history)).runs[0];
        if(job.status==='running'){await delay(40);continue;}
        assert.equal(job.status,'completed',job.error);
        return job.result;
      }
      assert.fail('Fitment timed out');
    };
    assert.equal(ok(await owner.request('/api/research/batch','POST',order)).count,1);
    const result=await search();
    assert.equal(result.drafted,4);
    assert.equal(result.fitment_incomplete,true);
    assert.match(result.uncertainty,/исключена/);
    const data=ok(await reader.request(path));
    assert.deepEqual(data.groups.map((g:Json)=>[g.model_year,g.selectable,g.conflict]),
      [[2021,true,false],[2022,true,false],[2023,false,true]]);
    assert.equal(data.claims.length,4);
    assert.ok(data.claims.filter((f:Json)=>f.verdict==='fits').every((f:Json)=>f.source_year_from===2021 && f.source_year_to===2023));
    const directory='/api/fitment/vehicles';
    assert.equal(ok(await owner.request(directory)).vehicles.length,0);
    assert.equal((await list({brand_id:p.brand_id,progress:'mine'})).parts[0].pending_vehicles,3);
    const tokens=data.groups.map((g:Json)=>g.token);
    const confirm={...basis(p),tokens:tokens.slice(0,2)};
    status(await reader.request(path+'/confirm','POST',confirm),403);
    status(await owner.request(path+'/confirm','POST',{...confirm,tokens}),409);
    assert.equal(ok(await owner.request(directory)).vehicles.length,0);
    const saved=ok(await owner.request(path+'/confirm','POST',confirm));
    assert.equal(saved.processed,2);
    status(await owner.request(path+'/confirm','POST',confirm),409);
    const cars=ok(await reader.request(directory)).vehicles;
    assert.equal(cars.length,2);
    assert.equal(cars[0].model_id,cars[1].model_id);
    const vehicle_id=cars[0].id;
    assert.equal((await list({vehicle_id})).parts[0].vehicle_match,'check');
    assert.equal((await list({vehicle_id,vehicle_certainty:'exact'})).total,0);
    assert.equal((await list({vehicle_id,model_year:2023})).total,0);
    ok(await owner.request(history,'POST',{...basis(p),block:'fitment',model:order.model,settings_revision:settings.revision}));
    assert.equal((await search()).drafted,0);
    assert.equal(ok(await reader.request(path)).groups[0].certainty,'check');
    assert.deepEqual((await vehicleVocabulary(pool,p.id)).models.map(m=>m.model),['Delta']);
  });

  it('queues API fitment once, retries atomically and reuses a known car with separate public and private text',async()=>{
    const p=await part(undefined,'FIT-AUTO');
    const existing=ok(await owner.request('/api/fitment/vehicles','POST',{make:'Aster',model:'Roadstar',model_year:2021}));
    const history='/api/research/parts/'+p.id;
    const revision=ok(await owner.request('/api/research/settings')).revision;
    ok(await owner.request(history,'POST',{...basis(p),block:'fitment',model:'gpt-5.4-mini',settings_revision:revision}));
    let run=ok(await owner.request(history)).runs[0];
    for(let i=0;i<100 && run.status==='running';i++) {
      await delay(40);
      run=ok(await owner.request(history)).runs[0];
    }
    assert.equal(run.status,'completed');
    assert.equal(run.prompt_version,10);
    const job=async()=> (await db.query('SELECT * FROM fitment.jobs WHERE run_id=$1',[run.id])).rows[0];
    assert.equal((await job()).attempts,0);
    await db.query("UPDATE fitment.jobs SET retry_at=now()+interval '1 day' WHERE run_id<>$1",[run.id]);
    await db.query('REVOKE INSERT ON fitment.changes FROM partsmarket_app');
    try {
      assert.equal(await processFitmentJob(pool),true);
      assert.equal((await job()).attempts,1);
      assert.equal((await job()).finished_at,null);
      assert.equal((await db.query('SELECT FROM fitment.part_links WHERE part_id=$1',[p.id])).rowCount,0);
    } finally {await db.query('GRANT INSERT ON fitment.changes TO partsmarket_app');}
    await db.query('UPDATE fitment.jobs SET retry_at=now() WHERE run_id=$1',[run.id]);
    assert.equal(await processFitmentJob(pool),true);
    assert.equal(await processFitmentJob(pool),false);
    assert.equal((await job()).applied,1);
    const result=ok(await owner.request('/api/fitment/parts/'+p.id));
    assert.equal(result.groups[0].vehicle_id,existing.id);
    assert.equal(result.groups[0].certainty,'check');
    assert.equal(result.groups[1].pending,1);
    assert.equal(result.claims.filter((r:Json)=>r.public_text?.needs_review).length,2);
    const c=await pool.connect();
    try {
      const card=(await storefront(c,storeQuery.parse({part:p.id,lang:'uk'})))!.card!;
      assert.ok(card.fitment.every(r=>r.compatibility.includes('уточніть обмеження')));
      assert.ok(card.fitment.every(r=>r.compatibility.includes('Відома частина умов:') &&
        r.compatibility.includes('Двигун — ABC')));
      assert.ok(card.fitment.every(r=>r.compatibility.includes('Звірте комплектацію')));
      assert.ok(result.claims.every((r:Json)=>r.guidance.basis.includes('Таблица')));
      assert.doesNotMatch(JSON.stringify(card.fitment),/Таблица|особым|ограничением|конструкции|needs_review/);
      const selected=await storefront(c,storeQuery.parse({car:existing.id}));
      assert.ok(selected!.items!.some((r:Json)=>r.id===p.id));
    } finally {c.release();}
  });

  it('shares canonical make and model aliases across years, not across makes, including parallel registration',async()=>{
    const path='/api/fitment/vehicles',d={make:'Mazda',model:'CX-5',model_year:2025};
    const [a,b]=await Promise.all([d,{...d,make:'MAZDA',model:'cx 5'}].map(async v=>ok(await owner.request(path,'POST',v)))) as [Json,Json];
    assert.equal(a.id,b.id);
    const other=ok(await owner.request(path,'POST',{...d,make:'Other',model:'CX5'}));
    assert.notEqual(other.model_id,a.model_id);
    const aliases=path+'/'+a.id+'/aliases';
    ok(await owner.request(aliases,'POST',{kind:'make',name:'Мазда'}));
    ok(await owner.request(aliases,'POST',{kind:'model',name:'СХ5'}));
    status(await owner.request(aliases,'POST',{kind:'make',name:'Other'}),409);
    const later=ok(await owner.request(path,'POST',{make:'Мазда',model:'СХ5',model_year:2026}));
    assert.equal(later.model_id,a.model_id);
    assert.notEqual(later.id,a.id);
    // Either writer can win. All reads must retain the same canonical spelling.
    assert.deepEqual(a,b);
    assert.ok([d.model,'cx 5'].includes(a.model));
    assert.equal(later.model,a.model);
    assert.equal(later.make,a.make);
    status(await owner.request(path,'POST',{...d,model_year:0}),400);
    status(await owner.request(path,'POST',{...d,trim:'SV'}),400);
  });

  it('keeps conditions and exclusions separate from annual identity and never invents an exact match',async()=>{
    const p=await part(),path='/api/fitment/parts/'+p.id;
    const claim={...vehicleClaim,make:'Acura',model:'TLX',year_from:'2018',year_to:'2018',trim:'TECH'};
    const base={...basis(p),revision:'0',decision:'pending',url:'https://example.org/a',claim};
    const first=ok(await owner.request(path,'PUT',base));
    const next=ok(await owner.request(path,'PUT',{...base,url:'https://example.org/b',claim:{...claim,trim:'Base',engine:'2.4'}}));
    assert.equal(next.groups.length,1);
    assert.equal(next.groups[0].ids.length,2);
    status(await owner.request(path+'/confirm','POST',{...basis(p),tokens:[first.groups[0].token]}),409);
    const accepted=ok(await owner.request(path+'/confirm','POST',{...basis(p),tokens:[next.groups[0].token]}));
    const vehicle_id=accepted.groups[0].vehicle_id;
    assert.equal(accepted.groups[0].certainty,'check');
    assert.equal((await list({vehicle_id})).parts[0].vehicle_count,1);
    const excluded={...base,decision:'confirmed',url:'https://example.org/c',claim:{...claim,verdict:'excluded',trim:'A-SPEC'}};
    const limited=ok(await owner.request(path,'PUT',excluded));
    assert.equal(limited.groups[0].conflict,false);
    assert.equal(limited.groups[0].certainty,'check');
    assert.equal(limited.claims.find((f:Json)=>f.verdict==='excluded').vehicle_id,null);
    const rows=accepted.claims;
    for(const [i,row] of rows.entries()) {
      const edited={...base,revision:row.revision,source_revision:row.current_revision,id:row.id,url:row.url,
        claim:row.url===base.url?claim:{...claim,trim:'Base',engine:'2.4'},decision:'rejected'};
      ok(await owner.request(path,'PUT',edited));
      status(await owner.request(path,'PUT',edited),409);
      assert.equal((await list({vehicle_id})).total,i===0?1:0);
    }
    const only={...claim,generation:'',modification:'',market:'',note:'',trim:'',engine:'',production_from:'',production_to:''};
    const q=await part(),other='/api/fitment/parts/'+q.id;
    const unrestricted={...base,...basis(q),decision:'confirmed',whole_year:true};
    status(await owner.request(other,'PUT',unrestricted),400);
    ok(await owner.request(other,'PUT',{...unrestricted,claim:only}));
    assert.equal((await list({vehicle_id,vehicle_certainty:'exact'})).total,1);
    const unknown={...only,year_from:'',year_to:''};
    status(await owner.request(other,'PUT',{...unrestricted,claim:unknown}),400);
    const pending=ok(await owner.request(other,'PUT',{...base,...basis(q),claim:unknown}));
    assert.ok(pending.groups.every((g:Json)=>g.model_year));
    assert.equal(pending.claims.find((r:Json)=>!r.model_year).reference_reason,'missing_year');
    ok(await owner.request(other,'PUT',{...base,...basis(q),url:'https://example.org/d',claim:{...claim,verdict:'excluded'}}));
    assert.equal((await list({vehicle_id})).total,0);
  });

  it('collapses independent model spellings and trims while retaining each condition for manual review',async()=>{
    const directory='/api/fitment/vehicles',p=await part(undefined,'FIT-LOOKUP','Honda Accord');
    const car=ok(await owner.request(directory,'POST',{make:'Honda',model:'Accord',model_year:2025}));
    const path='/api/fitment/parts/'+p.id,history='/api/research/parts/'+p.id;
    const revision=ok(await owner.request('/api/research/settings')).revision;
    ok(await owner.request(history,'POST',{...basis(p),block:'fitment',model:'gpt-5.4-mini',settings_revision:revision}));
    let run=ok(await owner.request(history)).runs[0];
    for(let i=0;i<100 && run.status==='running';i++){
      await delay(40);
      run=ok(await owner.request(history)).runs[0];
    }
    assert.equal(run.status,'completed',run.error);
    const vocab=JSON.parse(researchRequests.at(-1)!.input).vehicle_vocabulary;
    assert.ok(vocab.models.some((m:Json)=>m.model==='Accord' && !m.trims && !m.engines && !m.model_year));
    const result=ok(await owner.request(path));
    assert.equal(result.groups.length,3);
    const known=result.groups.find((g:Json)=>g.vehicle_id===car.id);
    assert.equal(known.ids.length,5);
    assert.equal(known.selectable,false);
    assert.equal(known.model,'Accord');
    const next=result.groups.find((g:Json)=>g.model_year===2026);
    assert.equal(next.known_model,true);
    assert.equal(next.selectable,true);
    const claims=result.claims.filter((r:Json)=>known.ids.includes(r.id));
    assert.ok(claims.some((r:Json)=>r.details.trim==='S, SL, SV'));
    assert.ok(claims.some((r:Json)=>!r.details.trim));
    assert.equal((await list({vehicle_id:car.id})).total,0);
    const manual=ok(await owner.request(directory,'POST',{make:'HONDA',model:'ACCORD',model_year:2026}));
    status(await owner.request(path+'/confirm','POST',{...basis(p),tokens:[next.token]}),409);
    const refreshed=ok(await owner.request(path)).groups.find((g:Json)=>g.model_year===2026);
    assert.equal(refreshed.vehicle_id,manual.id);
    ok(await owner.request(path+'/confirm','POST',{...basis(p),tokens:[refreshed.token]}));
    const q=await part();
    ok(await owner.request('/api/fitment/parts/'+q.id,'PUT',{...basis(q),revision:'0',decision:'confirmed',
      claim:{...vehicleClaim,make:'Honda',model:'Accord',year_from:'2026',year_to:'2026'},url:'https://example.org/2026'}));
    assert.equal((await list({vehicle_id:manual.id})).total,2);
    assert.equal(ok(await owner.request(directory)).vehicles.find((v:Json)=>v.id===manual.id).part_count,2);
  });

  it('keeps incomplete years and unsupported AI matches available without requiring decisions',async()=>{
    const p=await part(undefined,'FIT-REFERENCE'),path='/api/fitment/parts/'+p.id,history='/api/research/parts/'+p.id;
    const revision=ok(await owner.request('/api/research/settings')).revision;
    const run=async()=>{
      ok(await owner.request(history,'POST',{...basis(p),block:'fitment',model:'gpt-5.4-mini',settings_revision:revision}));
      for(let i=0;i<100;i++){
        const job=ok(await owner.request(history)).runs[0];
        if(job.status==='running'){await delay(40);continue;}
        assert.equal(job.status,'completed',job.error);
        return job.result;
      }
      assert.fail('Fitment timed out');
    };
    await run();
    const data=ok(await owner.request(path));
    assert.deepEqual(data.groups.map((g:Json)=>[g.model,g.model_year,g.selectable]),
      [['Ioniq 5 N',2025,true],['Ioniq 5 N',2026,true]]);
    const refs=data.claims.filter((r:Json)=>r.reference_reason);
    assert.deepEqual(refs.map((r:Json)=>r.reference_reason).sort(),['missing_year','missing_year','unconfirmed','unconfirmed']);
    assert.ok(refs.every((r:Json)=>r.decision==='pending' && !r.vehicle_id));
    const progress=async()=>(await list({brand_id:p.brand_id})).parts[0];
    assert.equal((await progress()).pending_vehicles,2);
    const saved=ok(await owner.request(path+'/confirm','POST',{...basis(p),tokens:data.groups.map((g:Json)=>g.token)}));
    assert.equal(saved.processed,2);
    assert.equal((await run()).drafted,0);
    const row=await progress();
    assert.equal(row.vehicle_count,2);
    assert.equal(row.fitment_review,false);
    assert.equal(row.pending_vehicles,0);
    assert.equal((await list({brand_id:p.brand_id,progress:'mine'})).total,0);
    const before=await preview(p);
    assert.equal(before.review.fitment.pending,0);
    assert.deepEqual(before.card.fitment.map((r:Json)=>r.model),['Ioniq 5 N','Ioniq 5 N']);
    const ref=refs.find((r:Json)=>r.reference_reason==='unconfirmed');
    const body={...basis(p),id:ref.id,url:ref.url,revision:ref.revision,source_revision:ref.current_revision,
      decision:'confirmed',claim:{...vehicleClaim,make:ref.make,model:ref.model,verdict:'uncertain',year_from:'2025',year_to:'2025'}};
    status(await owner.request(path,'PUT',body),400);
    const manual=ok(await owner.request(path,'PUT',{...body,decision:'pending'}));
    assert.equal(manual.groups.length,3);
    assert.equal((await progress()).pending_vehicles,1);
    const missing=refs.find((r:Json)=>r.reference_reason==='missing_year');
    const edit={...body,id:missing.id,url:missing.url,revision:missing.revision,source_revision:missing.current_revision,
      claim:{...vehicleClaim,make:missing.make,model:missing.model,year_from:'',year_to:''}};
    status(await owner.request(path,'PUT',edit),400);
    const recovered=ok(await owner.request(path,'PUT',{...edit,decision:'pending',claim:{...edit.claim,year_from:'2025',year_to:'2025'}}));
    assert.equal(recovered.groups.length,3);
    assert.equal(recovered.claims.find((r:Json)=>r.id===missing.id).reference_reason,null);
    const contradictory=ok(await owner.request(path,'PUT',{...basis(p),revision:'0',url:'https://example.org/exclusion',
      decision:'pending',claim:{...vehicleClaim,make:'Hyundai',model:'Ioniq 5',year_from:'2026',year_to:'2026',verdict:'excluded'}}));
    const conflict=contradictory.groups.find((g:Json)=>g.model==='Ioniq 5' && g.model_year===2026);
    assert.equal(conflict.conflict,true);
    assert.equal(conflict.ids.length,2);
    assert.equal(conflict.selectable,false);
  });

  it('separates market-specific evidence within a single car and keeps an unknown market unspecified',async()=>{
    const p=await part(),path='/api/fitment/parts/'+p.id;
    const submit=(market:string,verdict:string,whole_year=false)=>owner.request(path,'PUT',{...basis(p),revision:'0',
      decision:'confirmed',url:'https://example.org/'+(market||'unknown'),whole_year,
      claim:{...vehicleClaim,make:'Example',model:'Market',generation:'',modification:'',production_from:'',
        production_to:'',engine:'',note:'',market,verdict}});
    status(await submit('USA','fits',true),400);
    ok(await submit('USA','fits'));
    ok(await submit('Canada','excluded'));
    const result=ok(await submit('','fits'));
    assert.equal(result.groups.length,1);
    assert.equal(result.groups[0].certainty,'check');
    assert.equal(result.groups[0].conflict,false);
    assert.equal((await list({vehicle_id:result.groups[0].vehicle_id})).total,1);
    const card=(await preview(p)).card;
    assert.deepEqual(card.fitment.map((r:Json)=>[r.market,r.verdict]).sort(),
      [['','fits'],['Canada','excluded'],['USA','fits']].sort());
  });

  it('keeps vehicle copy outside parts and requires review and current page revision',async()=>{
    const path='/api/fitment/vehicles',car=ok(await owner.request(path,'POST',{make:'Test',model:'X',model_year:2022}));
    const page=path+'/'+car.id;
    const order={settings_revision:ok(await owner.request('/api/research/settings')).revision,model:'gpt-5.4-mini'};
    ok(await owner.request('/api/research/vehicles/'+car.id,'POST',order));
    let data=ok(await owner.request(page));
    for(let n=0;n<100 && data.latest.status==='running';n++){
      await delay(30);data=ok(await owner.request(page));
    }
    assert.equal(data.latest.status,'completed',data.latest.error);
    assert.deepEqual(JSON.parse(researchRequests.at(-1)!.input),{make:'Test',model:'X',model_year:2022});
    assert.equal(data.saved,undefined);
    const {ru,uk,sources}=data.latest.result;
    const draft={revision:'0',ru,uk,sources:sources.map((s:Json)=>s.url),reviewed:true};
    status(await owner.request(page,'PUT',{...draft,sources:[]}),400);
    ok(await owner.request(page,'PUT',draft));
    status(await owner.request(page,'PUT',draft),409);
    assert.equal(ok(await owner.request(page)).saved.uk.advice,'Звірте VIN');
  });

  it('requires a separately verified diagram from the same part and invalidates changed positions',async()=>{
    const p=await part(),path='/api/fitment/parts/'+p.id,media='/api/media/parts/'+p.id;
    const diagram={...basis(p),revision:'0',kind:'diagram',caption:'Схема',url:'https://example.org/diagram',
      group_name:'Group',title:'Diagram',callout:'2',decision:'exact',rights:'unknown'};
    const item=ok(await owner.request(media,'PUT',diagram)).items[0];
    const body={...basis(p),revision:'0',url:'https://example.org/car',claim:vehicleClaim,decision:'confirmed',diagram_id:item.id};
    status(await owner.request(path,'PUT',{...body,diagram_id:randomUUID()}),409);
    status(await owner.request(path,'PUT',{...body,claim:{...vehicleClaim,production_from:'2024-02-30'}}),400);
    const saved=ok(await owner.request(path,'PUT',body)).claims[0];
    assert.equal(saved.stale,false);
    ok(await owner.request(media,'PUT',{...diagram,id:item.id,revision:item.revision,source_revision:item.current_revision,callout:'3'}));
    assert.equal(ok(await owner.request(path)).claims[0].stale,true);
  });

  const relationPath=(p:Json)=>'/api/relations/parts/'+p.id;
  const relationBody=(p:Json,q:Json,kind='replaced_by')=>({
    ...basis(p),revision:'0',url:'https://example.org/relations/'+p.id,decision:'confirmed',target_id:q.id,
    relation:{kind,brand:q.brand_name,number:q.numbers.find((n:Json)=>n.is_primary).number,name:q.name,
      conditions:'С 2020',reason:'Каталог производителя',quantity:''},
  });
  it('resolves only strict brand and number matches, keeps directional chains and blocks cycles',async()=>{
    const a=await part(undefined,'A-01','Old',['OWN']),b=await part(a.brand_id,'B-02','Next',['Alias-B']),c=await part(a.brand_id,'C-03');
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const body=relationBody(a,b),path=relationPath(a);
    const match=async(number:string)=>ok(await reader.request('/api/relations/match?'+new URLSearchParams({brand:b.brand_name,number})));
    assert.equal((await match('alias-b')).match.id,b.id);
    assert.equal((await match('B02')).match,null);
    assert.equal((await match('B02')).candidates[0].id,b.id);
    status(await reader.request(path,'PUT',body),403);
    status(await owner.request(path,'PUT',body,{csrf:false}),403);
    status(await owner.request(path,'PUT',{...body,url:'javascript:alert(1)'}),400);
    status(await owner.request(path,'PUT',{...body,target_id:c.id}),409);
    status(await owner.request(path,'PUT',{...body,relation:{...body.relation,number:'OWN'}}),400);
    status(await owner.request(path,'PUT',{...body,relation:{...body.relation,quantity:'0'}}),400);
    const first=ok(await owner.request(path,'PUT',{...body,relation:{...body.relation,number:'Alias-B'}})).claims[0];
    assert.equal(first.target_id,b.id);
    assert.equal(first.target_primary,'B-02');
    const second=ok(await owner.request(relationPath(c),'PUT',relationBody(c,b,'replaces')));
    assert.deepEqual(second.chain.map((r:Json)=>[r.older,r.newer]),[[a.id,b.id],[b.id,c.id]]);
    assert.equal(ok(await reader.request(relationPath(b))).claims.length,2);
    assert.equal((await list({brand_id:a.brand_id,related:'replacement'})).total,3);
    status(await owner.request(relationPath(c),'PUT',relationBody(c,a)),409);
    status(await owner.request(relationPath(b),'PUT',relationBody(b,a)),409);
    assert.equal(ok(await owner.request(contentPath(b))).sources.length,0);
    ok(await owner.request(path,'PUT',relationBody(a,c,'alternative')));
    assert.equal((await list({brand_id:a.brand_id,related:'alternative'})).total,2);
    assert.equal(ok(await reader.request(path)).chain.length,2);
    const edit={...body,id:first.id,revision:first.revision,source_revision:first.current_revision};
    status(await owner.request(relationPath(c),'PUT',{...edit,...basis(c)}),404);
    const withoutAlias=await save(b,{variants:[]});
    const stale=ok(await reader.request(path));
    assert.equal(stale.claims.find((r:Json)=>r.id===first.id).stale,true);
    assert.equal(stale.chain.length,0);
    assert.equal((await list({brand_id:a.brand_id,related:'pending'})).total,2);
    ok(await owner.request(path,'PUT',edit));
    status(await owner.request(path,'PUT',edit),409);
    assert.equal(ok(await reader.request(path)).chain.length,2);
    await save(withoutAlias,{number:'B-CHANGED'});
    assert.equal(ok(await reader.request(path)).chain.length,0);
    assert.equal((await detail(a.id)).numbers.length,2);
  });

  it('shows each direct statement once when replacement paths converge at different depths',async()=>{
    const a=await part(undefined,'A'),b=await part(a.brand_id,'B'),c=await part(a.brand_id,'C'),d=await part(a.brand_id,'D');
    for(const [from,to] of [[a,b],[b,c],[a,c],[c,d]] as const)
      ok(await owner.request(relationPath(from),'PUT',relationBody(from,to)));
    const chain=ok(await owner.request(relationPath(a))).chain;
    assert.equal(chain.length,4);
    assert.equal(new Set(chain.map((row:Json)=>row.id)).size,4);
  });

  it('serializes opposing concurrent replacements and preserves the winning direction',async()=>{
    const a=await part(undefined,'OLD'),b=await part(a.brand_id,'NEW');
    const second=(await employee(['admin.access','catalog.read','catalog.manage'])).browser;
    const responses=await Promise.all([owner.request(relationPath(a),'PUT',relationBody(a,b)),
      second.request(relationPath(b),'PUT',relationBody(b,a))]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
    assert.equal(ok(await owner.request(relationPath(a))).claims.length,1);
  });

  it('collects sourced relationship drafts without creating goods, then explicitly creates and links a separate card',async()=>{
    const p=await part(undefined,'OLD-01','Old filter',['SELF-ALIAS']),path=relationPath(p);
    const history='/api/research/parts/'+p.id,settings=ok(await owner.request('/api/research/settings'));
    const order={settings_revision:settings.revision,model:'gpt-5.4-mini',parts:[{id:p.id,...basis(p)}],blocks:['relations']};
    const search=async()=>{
      for(let i=0;i<100;i++){
        const job=ok(await owner.request(history)).runs[0];
        if(job.status==='running'){await delay(40);continue;}
        assert.equal(job.status,'completed',job.error);
        return job.result;
      }
      assert.fail('Research timed out');
    };
    const count=(await list()).total;
    assert.equal(ok(await owner.request('/api/research/batch','POST',order)).count,1);
    const result=await search();
    assert.equal(result.drafted,3);
    assert.match(researchRequests.at(-1)?.instructions,/kind=original/);
    assert.match(result.uncertainty,/исключена/);
    assert.equal((await list()).total,count);
    assert.equal((await list({brand_id:p.brand_id,progress:'mine'})).parts[0].relation_review,true);
    assert.equal((await list()).recent_drafts[0].block,'relations');
    const rows=ok(await owner.request(path)).claims;
    assert.equal(rows.length,3);
    assert.ok(rows.every((r:Json)=>r.decision==='pending' && !r.target_id));
    const edit=(r:Json)=>({...basis(p),revision:r.revision,id:r.id,url:r.url,source_revision:r.current_revision,
      relation:{kind:r.kind,brand:r.brand,number:r.number,name:r.name,quantity:String(r.quantity??''),reason:r.reason,conditions:r.conditions}});
    const yes=edit(rows.find((r:Json)=>r.kind==='replaced_by')),no=edit(rows.find((r:Json)=>r.kind==='hardware'));
    status(await owner.request(path,'PUT',{...yes,decision:'confirmed'}),400);
    status(await owner.request(path,'PUT',{...yes,decision:'pending',create_target:true}),400);
    const approved=ok(await owner.request(path,'PUT',{...yes,decision:'confirmed',create_target:true}));
    const linked=approved.claims.find((r:Json)=>r.id===yes.id);
    assert.equal(approved.chain[0].newer,linked.target_id);
    assert.equal((await detail(linked.target_id)).brand_name,'Related Brand');
    assert.equal((await list()).total,count+1);
    const original=edit(rows.find((r:Json)=>r.kind==='original'));
    assert.deepEqual((await preview(p)).card.relations.map((r:Json)=>r.kind),['replaced_by']);
    const confirmedOriginal=ok(await owner.request(path,'PUT',{...original,decision:'confirmed',create_target:true}));
    const oe=await detail(confirmedOriginal.claims.find((r:Json)=>r.id===original.id).target_id);
    assert.equal(oe.brand_name,'OE Test');
    assert.equal(oe.name,'Фильтр');
    assert.deepEqual(oe.numbers.map((n:Json)=>n.number),['000-123']);
    assert.equal((await preview(oe)).card.relations[0].part_id,p.id);
    assert.equal((await preview(oe)).card.relations[0].incoming,true);
    assert.equal((await preview(oe)).card.price_uah,null);
    assert.equal((await detail(p.id)).numbers.length,2);
    assert.equal(ok(await owner.request(relationPath({id:linked.target_id}))).claims[0].part_id,p.id);
    ok(await owner.request(path,'PUT',{...no,decision:'rejected',relation:{...no.relation,reason:'Другой узел'}}));
    assert.equal(ok(await owner.request('/api/research/batch','POST',order)).count,0);
    ok(await owner.request(history,'POST',{...basis(p),model:order.model,settings_revision:settings.revision,block:'relations'}));
    assert.equal((await search()).drafted,0);
    assert.equal(ok(await owner.request(path)).claims.length,3);
    ok(await owner.request(contentPath(p)+'/sources/'+linked.source_id+'/review','POST',
      {...basis(p),revision:linked.current_revision,decision:'rejected',review_note:'Неверный номер'}));
    assert.equal(ok(await owner.request(path)).chain.length,0);
    assert.equal((await list({brand_id:p.brand_id,progress:'stale'})).total,1);
  });

  const previewPath=(p:Json)=>'/api/preview/parts/'+p.id;
  const preview=async(p:Json)=>ok(await owner.request(previewPath(p)));
  it('links an existing OE card by variant, projects both roles and blocks reversed or stale originals',async()=>{
    const a=await part(undefined,'AF-01'),b=await part(undefined,'OE-01','OEM',['OE01']);
    const body=relationBody(a,b,'original'),path=relationPath(a);
    const count=(await list()).total;
    const variant={...body,relation:{...body.relation,number:'oe01'}};
    status(await owner.request(path,'PUT',{...variant,target_id:undefined,create_target:true}),409);
    const generic=ok(await owner.request(path,'PUT',relationBody(a,b,'alternative'))).claims[0];
    ok(await owner.request(path,'PUT',{...variant,id:generic.id,source_revision:generic.current_revision,revision:generic.revision}));
    assert.equal((await list()).total,count);
    assert.equal((await list({related:'original',brand_id:a.brand_id})).total,1);
    assert.equal((await list({related:'original',brand_id:b.brand_id})).total,0);
    assert.equal((await list({related:'alternative',brand_id:b.brand_id})).total,1);
    assert.equal((await list({related:'other',brand_id:a.brand_id})).total,0);
    assert.equal(ok(await owner.request(path)).chain.length,0);
    ok(await owner.request(path,'PUT',{...body,url:'https://example.org/cross2'}));
    const links=(await preview(a)).card.relations;
    assert.deepEqual(links,[{kind:'original',brand:b.brand_name,number:'OE-01',incoming:false,part_id:b.id,conditions:'С 2020',quantity:null}]);
    const reverse=(await preview(b)).card.relations;
    assert.equal(reverse.length,1);
    assert.equal(reverse[0].incoming,true);
    assert.equal(reverse[0].part_id,a.id);
    const opposite=relationBody(b,a,'original');
    status(await owner.request(relationPath(b),'PUT',opposite),409);
    ok(await owner.request(relationPath(b),'PUT',{...opposite,target_id:undefined,decision:'pending'}));
    assert.equal((await preview(b)).card.relations.length,0);
    assert.equal((await preview(a)).card.relations.length,0);
    await save(b,{number:'OE-02'});
    assert.equal((await list({related:'original',brand_id:a.brand_id})).total,0);
    assert.equal((await preview(a)).review.relations.stale,2);
  });

  it('keeps the buyer preview separate from drafts and protects localized SEO against concurrent or stale edits',async()=>{
    const p=await part(undefined,'001-SEO','Internal draft'),path=previewPath(p),url=path+'/seo/ru';
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const denied=(await employee(['admin.access'])).browser;
    status(await denied.request(path),403);
    status(await reader.request(previewPath({id:randomUUID()})),404);
    const empty=ok(await reader.request(path));
    assert.ok(empty.languages.every((l:Json)=>!l.ready_for_review && !l.copy && !l.seo.generated));
    assert.equal(JSON.stringify(empty).includes('Internal draft'),false);
    const source=await confirmed(p),draft={...translation(p,[source]),name:'Тестовый фильтр',short_description:'Описание фильтра'};
    const seo={...basis(p),revision:'0',text_revision:'1',title:'Заголовок',description:''};
    ok(await owner.request(contentPath(p)+'/texts/ru','PUT',draft));
    assert.equal((await preview(p)).languages[0].copy,null);
    status(await owner.request(url,'PUT',seo),409);
    const approve=async(revision:string)=>ok(await owner.request(contentPath(p)+'/texts/ru','PUT',{...draft,revision,finish:true}));
    await approve('1');
    ok(await owner.request(contentPath(p)+'/texts/uk','PUT',{...translation(p,[source]),finish:true}));
    const ru=(await preview(p)).languages[0];
    assert.equal(ru.sources,1);
    assert.equal(ru.copy.name,draft.name);
    assert.match(ru.seo.generated.title,/001-SEO/);
    assert.equal(ru.seo.generated.description,draft.short_description);
    assert.ok(ru.seo.path.endsWith(p.id));
    const body={...seo,text_revision:ru.text_revision};
    status(await reader.request(url,'PUT',body),403);
    status(await owner.request(url,'PUT',body,{csrf:false}),403);
    status(await owner.request(url,'PUT',{...body,title:'a'.repeat(201)}),400);
    status(await owner.request(path+'/seo/en','PUT',body),400);
    const edited=ok(await owner.request(url,'PUT',body));
    assert.equal(edited.languages[0].seo.title,seo.title);
    assert.equal(edited.languages[1].seo.title,'');
    status(await owner.request(url,'PUT',body),409);
    await approve(ru.text_revision);
    const changed=await preview(p);
    assert.equal(changed.languages[0].seo.stale,true);
    assert.equal(changed.languages[1].status,'stale');
    assert.equal(changed.languages[1].copy,null);
    status(await owner.request(url,'PUT',{...body,revision:'1'}),409);
    const reset=ok(await owner.request(url,'PUT',{...body,revision:'1',title:'',text_revision:changed.languages[0].text_revision}));
    assert.equal(reset.languages[0].seo.stale,false);
    assert.equal(reset.languages[0].seo.title,'');
    ok(await owner.request(contentPath(p)+'/sources/'+source.id,'PUT',{...observation(p),revision:source.revision}));
    assert.equal((await preview(p)).languages[0].seo.generated,null);
  });

  it('computes editorial readiness by language, retaining only verified data and permitted assets',async()=>{
    const p=await part(),source=await confirmed(p);
    const root=await category('Preview root'),leaf=await category('Preview category',root.id);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Preview type',category_ids:[leaf.id]})).type;
    ok(await classify(p,'0',type.id,[leaf.id],leaf.id));
    ok(await owner.request(contentPath(p)+'/texts/ru','PUT',{...translation(p,[source]),finish:true}));
    const spec='/api/specifications/parts/'+p.id;
    const parameter=ok(await owner.request(spec)).parameters.find((r:Json)=>r.name==='Высота');
    const entry={...basis(p),revision:'0',parameter_id:parameter.id,state:'known',value:'57',note:'private note',
      sources:[{id:source.id,revision:source.revision}],finish:false};
    ok(await owner.request(spec,'PUT',entry));
    const draft=await preview(p);
    assert.equal(draft.card.specifications.length,0);
    const factory=ok(await owner.request(spec)).parameters.find((r:Json)=>r.name==='Заводское название');
    ok(await owner.request(spec,'PUT',{...entry,parameter_id:factory.id,value:'FILTER',finish:true}));
    const identityOnly=await preview(p);
    assert.equal(identityOnly.card.identification[0].value,'FILTER');
    assert.equal(identityOnly.languages[0].checks.specifications,false);
    assert.equal(draft.review.specifications.pending,1);
    assert.equal(draft.languages[0].ready_for_review,false);
    ok(await owner.request(spec,'PUT',{...entry,finish:true,revision:'1'}));
    for(const rights of ['allowed','denied']) ok(await owner.request('/api/media/parts/'+p.id,'PUT',{
      ...basis(p),revision:'0',kind:'photo',caption:'Фото',url:'https://example.org/'+rights,decision:'exact',
      image_url:'https://example.org/'+rights+'.jpg',rights,rights_note:'private note'}));
    const result=await preview(p);
    assert.deepEqual(result.card.paths[0].path,[root.name,leaf.name]);
    assert.equal(result.card.type,type.name);
    assert.equal(result.languages[0].ready_for_review,true);
    assert.equal(result.languages[1].ready_for_review,false);
    assert.equal(result.card.specifications[0].value,'57');
    assert.equal(result.review.media.restricted,1);
    assert.equal(result.card.media.length,1);
    assert.doesNotMatch(JSON.stringify(result),/private note|denied.jpg|purchase_price|Synthetic observation|updated_by/);
    await save(p,{number:'RENAMED'});
    const stale=await preview(p);
    assert.equal(stale.card.media.length,0);
    assert.equal(stale.review.media.stale,2);
    assert.equal(stale.card.specifications.length,0);
    assert.equal(stale.languages[0].ready_for_review,false);
  });

  it('reuses approved dictionary terms but keeps notes, captions and conditions scoped to the part',async()=>{
    const a=await part(),b=await part(),related=await part(),root=await category('Внешняя отделка');
    const type=ok(await owner.request(tax+'/types','POST',{name:'Облицовка тестовая',category_ids:[root.id]})).type;
    const setup=async(p:Json)=>{
      ok(await classify(p,'0',type.id,[root.id],root.id));
      const source=await confirmed(p);
      const specs='/api/specifications/parts/'+p.id;
      const param=ok(await owner.request(specs)).parameters.find((r:Json)=>r.name==='Высота');
      ok(await owner.request(specs,'PUT',{...basis(p),revision:'0',parameter_id:param.id,state:'known',value:'57',
        note:'internal',sources:[{id:source.id,revision:source.revision}],finish:true}));
      const parameters=ok(await owner.request(specs)).parameters;
      for(const [name,value] of [['Производитель','Honda'],['Заводское название','FACE, FR. BUMPER']]) {
        const field=parameters.find((r:Json)=>r.name===name);
        ok(await owner.request(specs,'PUT',{...basis(p),revision:'0',parameter_id:field.id,state:'known',value,
          note:'',sources:[{id:source.id,revision:source.revision}],finish:true}));
      }
      ok(await owner.request('/api/media/parts/'+p.id,'PUT',{...basis(p),revision:'0',kind:'photo',caption:'Подпись 012',
        url:'https://example.org/image',decision:'exact',image_url:'https://example.org/photo.jpg',rights:'allowed',rights_note:'internal'}));
      ok(await owner.request(contentPath(p)+'/texts/uk','PUT',{...translation(p,[source]),finish:true}));
    };
    await setup(a);await setup(b);
    const src=await confirmed(related);
    for(const language of ['ru','uk']) ok(await owner.request(contentPath(related)+'/texts/'+language,'PUT',{
      ...translation(related,[src]),name:language==='uk'?'Кріплення':'Крепление',finish:true}));
    ok(await owner.request(relationPath(a),'PUT',relationBody(a,related,'hardware')));
    const tr=previewPath(a)+'/translations';
    const initial=await preview(a);
    assert.equal(initial.languages[1].ready_for_review,false);
    assert.equal(initial.languages[1].card.specifications.length,0);
    assert.equal(initial.languages[1].card.media.length,0);
    assert.equal(initial.languages[1].card.relations.length,0);
    const dict:Record<string,string>={'Высота':'Висота','Производитель':'Виробник','Заводское название':'Заводська назва','Облицовка тестовая':'Тестове облицювання','Внешняя отделка':'Зовнішнє оздоблення',
      'Подпись 012':'Підпис 012','С 2020':'З 2020'};
    const items=initial.translations.items.map(({key,revision,source}:Json)=>({key,revision,value:dict[source]}));
    const body={...basis(a),items};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(tr,'PUT',body),403);
    status(await owner.request(tr,'PUT',body,{csrf:false}),403);
    status(await owner.request(tr,'PUT',{...body,items:[{...items[0],key:'0'.repeat(64)}]}),409);
    status(await owner.request(tr,'PUT',{...body,items:items.map((i:Json)=>i.value==='Підпис 012'?{...i,value:'Підпис 12'}:i)}),400);
    const saved=ok(await owner.request(tr,'PUT',body));
    status(await owner.request(tr,'PUT',body),409);
    const ua=saved.languages[1];
    assert.equal(ua.ready_for_review,true);
    assert.deepEqual(ua.card.paths[0].path,['Зовнішнє оздоблення']);
    assert.equal(ua.card.media[0].caption,'Підпис 012');
    assert.deepEqual(ua.card.identification.map((r:Json)=>r.value).sort(),['FACE, FR. BUMPER','Honda']);
    assert.equal(ua.card.relations[0].name,'Кріплення');
    assert.equal(ua.card.relations[0].conditions,'З 2020');
    assert.equal(saved.card.relations[0].name,'Крепление');
    assert.equal(saved.card.specifications[0].name,'Высота');
    assert.equal(ua.card.specifications[0].value,'57');
    const other=(await preview(b)).languages[1].card;
    assert.equal(other.specifications[0].name,'Висота');
    assert.equal(other.media.length,0);
    assert.equal(other.type,'Тестове облицювання');
  });

  it('translates only missing buyer-facing phrases, validates the batch and never auto-approves model output',async()=>{
    const p=await part(),url=previewPath(p)+'/translations';
    const path='/api/fitment/parts/'+p.id;
    for(const year of ['2021','2022']) ok(await owner.request(path,'PUT',{...basis(p),revision:'0',decision:'confirmed',
      claim:{...vehicleClaim,year_from:year,year_to:year,engine:'PR25DD',trim:'TECH',equipment:'Без фар',note:'Только 2,4 л'},
      url:'https://example.org/car/'+year}));
    const first=await preview(p);
    assert.equal(first.translations.count,2);
    const launch={...basis(p),block:'localization',model:'gpt-5.4-mini',phrase_token:first.translations.token,
      settings_revision:ok(await owner.request('/api/research/settings')).revision};
    const history='/api/research/parts/'+p.id;
    const equipment=first.translations.items.find((r:Json)=>r.source==='Без фар');
    const approve=(t:Json,value:string)=>owner.request(url,'PUT',{...basis(p),items:[{key:t.key,revision:t.revision,value}]});
    const reviewed=ok(await approve(equipment,'Без фар'));
    assert.equal(reviewed.languages[1].card.fitment.length,0);
    status(await owner.request(history,'POST',launch),409);
    ok(await owner.request(history,'POST',{...launch,phrase_token:reviewed.translations.token}));
    for(let n=0;n<100;n++){
      const run=ok(await owner.request(history)).runs[0];
      if(run.status==='running') {await delay(30);continue;}
      assert.equal(run.status,'completed',run.error);
      break;
    }
    const request=researchRequests.at(-1)!;
    assert.equal(request.tools,undefined);
    assert.deepEqual(JSON.parse(request.input),[{id:0,source:'Только 2,4 л',context:'Условия применяемости'}]);
    const draft=await preview(p);
    assert.equal(draft.languages[1].card.fitment.length,0);
    const proposed=draft.translations.items.find((r:Json)=>r.draft);
    assert.equal(proposed.draft,'Лише 2,4 л');
    const result=ok(await approve(proposed,proposed.draft));
    assert.equal(result.languages[1].card.fitment.length,2);
    assert.equal(result.languages[1].card.fitment[0].details.engine,'PR25DD');
    assert.equal(result.languages[1].card.fitment[1].note,'Лише 2,4 л');
    const row=ok(await owner.request(path)).claims[0];
    ok(await owner.request(path,'PUT',{...basis(p),id:row.id,revision:row.revision,decision:'confirmed',url:row.url,
      source_revision:row.current_revision,claim:{...vehicleClaim,year_from:String(row.model_year),year_to:String(row.model_year),
        engine:'PR25DD',trim:'TECH',equipment:'Без фар',note:'Только 1,8 л'}}));
    const updated=await preview(p);
    assert.equal(updated.translations.count,1);
    assert.equal(updated.languages[1].card.fitment.length,0);
    assert.equal(updated.card.fitment.length,2);
  });

  it('removes disputed fitment and replacements from both previews and preserves limitations',async()=>{
    const a=await part(),b=await part(a.brand_id,'new'),path='/api/fitment/parts/'+a.id;
    const vehicle={...basis(a),revision:'0',decision:'confirmed',claim:vehicleClaim,url:'https://example.org/model'};
    ok(await owner.request(path,'PUT',vehicle));
    ok(await owner.request(relationPath(a),'PUT',relationBody(a,b)));
    const first=await preview(a);
    assert.equal(first.card.fitment[0].details.production_from,vehicleClaim.production_from);
    assert.equal(first.card.relations[0].conditions,'С 2020');
    assert.equal((await preview(b)).card.relations[0].incoming,true);
    const other=relationBody(b,a);
    ok(await owner.request(relationPath(b),'PUT',{...other,target_id:undefined,decision:'pending'}));
    ok(await owner.request(path,'PUT',{...vehicle,url:'https://example.org/other',decision:'pending',
      claim:{...vehicleClaim,verdict:'excluded'}}));
    const conflict=await preview(a);
    assert.equal(conflict.review.fitment.conflicts,2);
    assert.equal(conflict.card.fitment.length,0);
    assert.equal(conflict.review.relations.conflicts,1);
    assert.equal(conflict.card.relations.length,0);
    assert.equal((await preview(b)).card.relations.length,0);
  });

  it('stores validated local media, serves scoped WebP and keeps rights separate from identification',async()=>{
    const p=await part(),q=await part(),base='/api/media/parts/'+p.id;
    const bytes=await sharp({create:{width:800,height:500,channels:3,background:'#ff9900'}}).png().toBuffer();
    const path=base+'/upload?'+new URLSearchParams({...basis(p),kind:'diagram',caption:'Схема узла'});
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const denied=(await employee(['admin.access'])).browser;
    status(await reader.request(path,'POST',bytes),403);
    status(await owner.request(path,'POST',bytes,{csrf:false}),403);
    status(await owner.request(path,'POST',Buffer.from('<svg/>')),400);
    status(await owner.request(path,'POST',Buffer.from([255,216,255,1,2,3])),400);
    const first=ok(await owner.request(path,'POST',bytes));
    assert.equal(first.duplicate,false);
    assert.equal(ok(await owner.request(path,'POST',bytes)).duplicate,true);
    const file=base+'/files/'+first.id;
    status(await denied.request(file),403);
    status(await owner.request('/api/media/parts/'+q.id+'/files/'+first.id),404);
    const thumb=await reader.request(file+'?size=thumb');
    assert.equal(thumb.headers.get('content-type'),'image/webp');
    assert.ok(thumb.text.startsWith('RIFF'));
    const row=ok(await owner.request(base)).items[0];
    assert.equal(row.source_id,null);
    assert.equal(row.width,800);
    assert.equal(row.decision,'pending');
    assert.equal(row.eligible,false);
    assert.equal(ok(await owner.request(contentPath(p))).sources.length,0);
    const crop={...basis(p),item:row.id,revision:row.revision,region:{left:20,top:15,width:310,height:140}};
    status(await owner.request(base+'/crop','POST',{...crop,region:{...crop.region,left:750}}),400);
    const fragment=ok(await owner.request(base+'/crop','POST',crop));
    const saved=ok(await owner.request(base)).items.find((v:Json)=>v.id===fragment.id);
    assert.equal(saved.derived_from,row.id);
    assert.equal(saved.width,310);
    assert.equal(saved.kind,'outline');
    assert.equal(saved.rights,'unknown');
    const edit={...basis(p),id:saved.id,revision:saved.revision,kind:saved.kind,caption:saved.caption,
      url:null,source_revision:null,decision:'exact',rights:'allowed'};
    status(await owner.request(base,'PUT',edit),400);
    ok(await owner.request(base,'PUT',{...edit,rights_note:'Собственная схема'}));
    const media=(await preview(p)).card.media;
    assert.equal(media.length,1);
    assert.equal(media[0].image_url,base+'/files/'+saved.id);
    assert.equal(media[0].local,true);
    await save(p,{number:'changed-01'});
    assert.ok(ok(await owner.request(base)).items.every((v:Json)=>v.stale));
    assert.equal((await preview(p)).card.media.length,0);
    status(await owner.request(path,'POST',bytes),409);
  });

  it('discovers and attaches only the images viewed for the current source and session',async()=>{
    const p=await part(),base='/api/media/parts/'+p.id;
    const row=ok(await owner.request(base,'PUT',{...basis(p),revision:'0',kind:'photo',caption:'Деталь',
      url:'https://pictures.example/catalog',decision:'pending',rights:'unknown'})).items[0];
    const body={...basis(p),item:row.id,revision:row.revision};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const candidates=ok(await owner.request(base+'/discover','POST',body)).candidates;
    assert.equal(candidates.length,2);
    const choices=candidates.map((v:Json)=>({token:v.token,kind:v.kind}));
    const file=base+'/candidates/'+choices[0].token;
    assert.equal((await owner.request(file)).headers.get('content-type'),'image/webp');
    status(await reader.request(file),404);
    status(await reader.request(base+'/attach','POST',{...body,choices}),403);
    status(await owner.request(base+'/attach','POST',{...body,choices:[choices[0],{...choices[1],token:randomUUID()}]}),409);
    assert.equal(ok(await owner.request(base)).items[0].file_digest,null);
    const result=ok(await owner.request(base+'/attach','POST',{...body,choices}));
    assert.equal(result.items.length,2);
    const rows=ok(await owner.request(base)).items;
    assert.equal(rows.length,2);
    assert.ok(rows.every((x:Json)=>x.source_id===row.source_id && x.file_digest && x.rights==='unknown' && x.decision==='pending'));
    assert.ok(rows.some((x:Json)=>x.kind==='outline'));
    assert.equal((await preview(p)).card.media.length,0);
    status(await owner.request(base+'/attach','POST',{...body,choices}),409);
    const other=ok(await owner.request(base,'PUT',{...basis(p),revision:'0',kind:'marking',caption:'Маркировка',
      url:'https://pictures.example/blocked',decision:'pending',rights:'unknown'})).items.find((x:Json)=>x.kind==='marking');
    const upload=base+'/upload?'+new URLSearchParams({...basis(p),item:other.id,revision:other.revision,kind:'marking',caption:'Файл'});
    const b=await sharp({create:{width:230,height:200,channels:3,background:'blue'}}).jpeg().toBuffer();
    assert.equal(ok(await owner.request(upload,'POST',b)).id,other.id);
    assert.equal(ok(await owner.request(base)).items.find((x:Json)=>x.id===other.id).url,other.url);
  });

  it('reviews a web picture atomically, labels permitted references and keeps diagram positions independent',async()=>{
    const p=await part(),base='/api/media/parts/'+p.id;
    const row=ok(await owner.request(base,'PUT',{...basis(p),revision:'0',kind:'photo',caption:'Фото',
      url:'https://pictures.example/catalog',decision:'pending',rights:'unknown'})).items[0];
    const target={...basis(p),item:row.id,revision:row.revision};
    const groups=ok(await owner.request(base)).groups;
    const [first,second]=ok(await owner.request(base+'/discover','POST',target)).candidates;
    const choice={token:first.token,kind:'diagram',review:{decision:'reference',caption:'Образец',permitted:true}};
    status(await owner.request(base+'/attach','POST',{...target,choices:[choice,{...choice,token:randomUUID()}]}),409);
    assert.equal(ok(await owner.request(base)).items[0].file_digest,null);
    const result=ok(await owner.request(base+'/attach','POST',{...target,choices:[choice,
      {token:second.token,kind:'diagram',review:{decision:'exact',caption:'Схема',permitted:false}}]}));
    assert.equal(result.items[0].id,row.id);
    const state=ok(await owner.request(base));
    assert.equal(state.items.length,2);
    assert.ok(state.items.every((x:Json)=>x.file_digest && x.kind==='diagram' && !x.position_id));
    assert.deepEqual(state.groups,groups);
    const ref=state.items.find((x:Json)=>x.decision==='reference');
    assert.equal(ref.eligible,true);
    assert.equal(ref.caption,'Образец');
    const shown=(await preview(p)).card.media;
    assert.equal(shown.length,1);
    assert.equal(shown[0].reference,true);
    assert.deepEqual(shown[0].regions,[]);
    const change={...target,revision:ref.revision,source_revision:ref.current_revision,kind:'diagram',caption:'Точный рисунок',
      decision:'exact',permitted:true};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(base+'/review','POST',change),403);
    status(await owner.request(base+'/review','POST',change,{csrf:false}),403);
    const exact=ok(await owner.request(base+'/review','POST',change));
    status(await owner.request(base+'/review','POST',change),409);
    assert.equal((await preview(p)).card.media[0].reference,false);
    const removed=ok(await owner.request(base+'/review','POST',{...change,revision:exact.revision,decision:'rejected'}));
    assert.equal((await preview(p)).card.media.length,0);
    ok(await owner.request(base+'/review','POST',{...change,revision:removed.revision,decision:'pending'}));
    assert.equal((await preview(p)).card.media.length,0);
  });

  it('dismisses photo leads for one part only and restores them without changing evidence or saved files',async()=>{
    const p=await part(),q=await part(),path='/api/media/parts/'+p.id,other='/api/media/parts/'+q.id;
    const link={...basis(p),revision:'0',kind:'photo',caption:'Фото',url:'https://pictures.example/catalog',
      decision:'pending',rights:'unknown'};
    const row=ok(await owner.request(path,'PUT',link)).items[0];
    ok(await owner.request(other,'PUT',{...link,...basis(q)}));
    const target={...basis(p),item:row.id,revision:row.revision};
    const [c]=ok(await owner.request(path+'/discover','POST',target)).candidates;
    ok(await owner.request(path+'/attach','POST',{...target,choices:[{token:c.token,kind:'photo',
      review:{decision:'exact',caption:'Фото',permitted:true}}]}));
    for(const kind of ['marking','diagram']) ok(await owner.request(path,'PUT',{...link,kind}));
    const evidence=ok(await owner.request(contentPath(p))).sources;
    const body={...basis(p),revision:'0',source_revision:row.current_revision,source_id:row.source_id,hidden:true};
    const url=path+'/source-visibility';
    status(await owner.request(other+'/source-visibility','PUT',{...body,...basis(q)}),404);
    status(await owner.request(url,'PUT',body,{csrf:false}),403);
    const hidden=ok(await owner.request(url,'PUT',body)).items;
    assert.equal(hidden.filter((x:Json)=>x.decision==='rejected' && x.source_hidden).length,2);
    const attached=(await list({brand_id:p.brand_id})).parts[0];
    assert.equal(attached.image_count,1);
    assert.equal(attached.pending_images,0);
    assert.equal((await list({brand_id:p.brand_id,classification:'no_images'})).total,0);
    assert.equal((await preview(p)).card.media.length,1);
    assert.equal(ok(await owner.request(other)).items[0].source_hidden,false);
    assert.deepEqual(ok(await owner.request(contentPath(p))).sources,evidence);
    status(await owner.request(url,'PUT',body),409);
    status(await owner.request(path,'PUT',link),409);
    const saved=hidden.find((x:Json)=>x.file_digest);
    status(await owner.request(path+'/discover','POST',{...target,revision:saved.revision}),409);
    const restored=ok(await owner.request(url,'PUT',{...body,hidden:false,revision:saved.visibility_revision})).items;
    assert.equal(restored.filter((x:Json)=>x.decision==='pending' && !x.source_hidden).length,2);
    const returned=(await list({brand_id:p.brand_id})).parts[0];
    assert.equal(returned.image_count,1);
    assert.equal(returned.pending_images,2);
    assert.equal((await preview(p)).card.media.length,1);
  });

  it('lists all identities but rechecks editorial approval and file rights for storefront reads',async()=>{
    const p=await part((await brand('MAZDA')).id,'KB7W52111','PRIVATE',['ABC-003']);
    const source=await confirmed(p),base='/api/media/parts/'+p.id;
    const draft={...translation(p,[source]),name:'Крыло'};
    const c=await pool.connect();
    const read=async(params:Json={})=>{
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try { return await storefront(c,storeQuery.parse(params)); }
      finally { await c.query('ROLLBACK'); }
    };
    try {
      ok(await owner.request(contentPath(p)+'/texts/ru','PUT',draft));
      const basic=(await read({part:p.id}))?.card;
      assert.equal(basic?.number,'KB7W52111');
      assert.equal(basic?.copy,null);
      assert.doesNotMatch(JSON.stringify(basic),/PRIVATE|Крыло/);
      assert.equal((await read({q:'ABC-003'}))?.items?.[0]?.id,p.id);
      assert.equal(await read({part:randomUUID()}),undefined);
      ok(await owner.request(contentPath(p)+'/texts/ru','PUT',{...draft,revision:'1',finish:true}));
      assert.equal((await read({q:'abc003'}))?.items?.[0]?.candidate,true);
      assert.equal((await read({q:'abc-003'}))?.items?.[0]?.candidate,false);
      const file=await sharp({create:{width:220,height:150,channels:3,background:'blue'}}).png().toBuffer();
      const {id}=ok(await owner.request(base+'/upload?'+new URLSearchParams({...basis(p),caption:'Фото',kind:'photo'}),'POST',file));
      assert.equal(await publicImage(c,p.id,id,false),undefined);
      const edit={...basis(p),id,revision:'1',kind:'photo',caption:'Фото',decision:'exact',rights:'allowed',rights_note:'PRIVATE'};
      ok(await owner.request(base,'PUT',edit));
      assert.ok(Buffer.isBuffer(await publicImage(c,p.id,id,true)));
      const data=await read({part:p.id});
      assert.equal(data?.card?.media.length,1);
      assert.deepEqual(data?.card?.offer,{price_uah:null,availability:'unknown'});
      assert.deepEqual((await read({q:'KB7W52111'}))?.items?.[0]?.offer,data?.card?.offer);
      const unlisted=await part(undefined,'OUTSIDE-PILOT','Hidden working title');
      const result=await read({q:'outside-pilot'});
      assert.equal(result?.items?.[0]?.id,unlisted.id);
      assert.doesNotMatch(JSON.stringify(result),/Hidden working title/);
      const all=await read();
      assert.equal(all?.total,Number((await db.query('SELECT count(*) FROM catalog.parts')).rows[0].count));
      assert.equal(all?.items?.length,24);
      assert.doesNotMatch(JSON.stringify(data),/PRIVATE|purchase_price|rrp|stock_semantics|sources|revision|reviewed_by|rights_note|draft|file_digest/);
      ok(await owner.request(base,'PUT',{...edit,revision:'2',rights:'denied'}));
      assert.equal(await publicImage(c,p.id,id,false),undefined);
      await save(p,{number:'changed'});
      const renamed=(await read({part:p.id}))?.card;
      assert.equal(renamed?.number,'changed');
      assert.equal(renamed?.copy,null);
      assert.equal((await read({q:'changed',brand:'MAZDA'}))?.items?.[0]?.id,p.id);
    } finally { c.release(); }
  });

  it('unions active years and models without duplicates or blanket compatibility',async()=>{
    const a=await part(),b=await part(),other=await part();
    const root=await category('Vehicle filter'),child=await category('Filter leaf',root.id);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Filter part',category_ids:[child.id]})).type;
    ok(await classify(a,'0',type.id,[child.id],child.id));
    const add=async(p:Json,make:string,model:string,year:string,verdict='fits')=>{
      const claim={...vehicleClaim,make,model,year_from:year,year_to:year,verdict,
        generation:'',modification:'',market:'',note:'',engine:'',production_from:'',production_to:''};
      ok(await owner.request('/api/fitment/parts/'+p.id,'PUT',{...basis(p),revision:'0',decision:verdict==='fits'?'confirmed':'pending',
        url:'https://example.org/'+randomUUID(),whole_year:verdict==='fits',claim}));
    };
    await add(a,'Auto A','Pilot','2019');
    await add(a,'Auto A','Pilot','2020');
    await add(a,'Auto A','Second','2021');
    await add(b,'Auto A','Second','2021');
    await add(other,'Auto B','Pilot','2020');
    const list=async(params:Json)=>{
      const c=await pool.connect();
      try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return (await storefront(c,storeQuery.parse(params)))!;
      } finally { await c.query('ROLLBACK'); c.release(); }
    };
    const cars=(await list({})).cars!;
    const pilot=cars.find(c=>c.make==='Auto A'&&c.year===2019)!;
    const make=pilot.make_id,model=pilot.model_id,car=pilot.id;
    assert.equal(cars.filter(c=>c.model_id===model).length,2);
    assert.equal(storeQuery.safeParse({make,model}).success,false);
    assert.equal((await list({make:randomUUID()})).total,0);
    const all=await list({make});
    assert.equal(all.total,2);
    assert.deepEqual(new Set(all.items!.map(p=>p.id)),new Set([a.id,b.id]));
    assert.ok(all.items!.every(p=>p.certainty==='check'));
    assert.equal(all.categories.find((r:Json)=>r.id===root.id).count,1);
    assert.equal((await list({make,cat:root.id,type:type.name,brand:a.brand_name})).total,1);
    assert.equal((await list({model})).total,1);
    assert.equal((await list({model,q:a.brand_name})).items![0]?.certainty,'check');
    assert.equal((await list({car})).items![0]?.certainty,'exact');
    await add(a,'Auto A','Pilot','2019','excluded');
    const blocked=await list({car});
    assert.equal(blocked.total,0);
    assert.ok(!blocked.cars!.some(c=>c.id===car));
    assert.equal((await list({model})).total,1);
  });

  it('hides unpublished category branches from storefront navigation and card paths without hiding parts',async()=>{
    const root=await category('Storefront publication root');
    let branch=await category('Publication branch',root.id);
    const leaf=await category('Publication leaf',branch.id),empty=await category('Publication empty',branch.id);
    const sibling=await category('Public sibling',root.id);
    let independent=await category('Independently hidden',branch.id);
    const b=await brand('Publication Fixture');
    const a=await part(b.id,'PUB-A'),cross=await part(b.id,'PUB-B'),other=await part(b.id,'PUB-C');
    ok(await classify(a,'0',null,[leaf.id]));
    ok(await classify(cross,'0',null,[leaf.id,sibling.id],leaf.id));
    ok(await classify(other,'0',null,[independent.id]));
    const read=async(params:Json)=>{
      const c=await pool.connect();
      try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return (await storefront(c,storeQuery.parse(params)))!;
      } finally { await c.query('ROLLBACK'); c.release(); }
    };
    const publish=async(row:Json,unpublished:boolean)=>ok(await owner.request(tax+'/categories/'+row.id,'PUT',{
      name:row.name,parent_id:row.parent_id,description:row.description,sort_order:row.sort_order,revision:row.revision,unpublished,
    })).category;
    assert.equal((await read({cat:root.id})).total,3);
    independent=await publish(independent,true);
    branch=await publish(branch,true);
    const all=await read({q:b.name});
    assert.equal(all.total,3);
    assert.deepEqual(new Set(all.items!.map(p=>p.id)),new Set([a.id,cross.id,other.id]));
    assert.deepEqual(new Set(all.categories.map((c:Json)=>c.id)),new Set([root.id,sibling.id]));
    assert.equal(all.categories.find((c:Json)=>c.id===root.id).count,1);
    assert.deepEqual((await read({cat:root.id})).items!.map(p=>p.id),[cross.id]);
    for(const cat of [branch.id,leaf.id,empty.id,independent.id]) {
      const hidden=await read({cat,q:b.name,make:randomUUID(),page:2});
      assert.equal(hidden.category_unpublished,true);
      assert.equal(hidden.total,0);
      assert.deepEqual(hidden.items,[]);
    }
    const unknown=await read({cat:randomUUID()});
    assert.equal(unknown.category_unpublished,undefined);
    assert.equal(unknown.total,0);
    for(const lang of ['ru','uk']) {
      const onlyHidden=(await read({part:a.id,lang})).card!;
      assert.deepEqual(onlyHidden.paths,[]);
      assert.ok(!onlyHidden.ruBlocks.includes('paths'));
      assert.deepEqual((await read({part:cross.id,lang})).card!.paths.map(p=>p.ids),[[root.id,sibling.id]]);
    }
    const administrative=await preview(cross);
    assert.deepEqual(administrative.card.paths.map((p:Json)=>p.path),[
      [root.name,branch.name,leaf.name],[root.name,sibling.name],
    ]);
    branch=await publish(branch,false);
    assert.equal((await read({cat:leaf.id})).total,2);
    assert.equal((await read({cat:independent.id})).category_unpublished,true);
    const unpublishedRoot=await publish(root,true);
    assert.equal((await read({cat:sibling.id})).category_unpublished,true);
    assert.deepEqual((await read({q:b.name})).categories,[]);
    assert.deepEqual((await read({part:cross.id,lang:'ru'})).card!.paths,[]);
    await publish(unpublishedRoot,false);
    assert.equal((await read({cat:root.id})).total,2);
    assert.equal((await read({cat:independent.id})).category_unpublished,true);
  });

  it('applies storefront settings across sessions and restricts writes independently of exchange rates',async()=>{
    const path='/api/configuration/storefront';
    const denied=await employee(['admin.access']);
    const viewer=await employee(['admin.access','storefront.read']);
    const editor=await employee(['admin.access','storefront.manage']);
    status(await denied.browser.request(path),403);
    status(await editor.browser.request('/api/configuration/usd-rate'),403);
    const initial=ok(await viewer.browser.request(path));
    assert.equal(initial.defaults.page_size,24);
    const body={revision:initial.revision,page_size:1};
    status(await viewer.browser.request(path,'PUT',body),403);
    status(await editor.browser.request(path,'PUT',body,{csrf:false}),403);
    for(const page_size of [0,-1,101,2.5,'5'])
      status(await editor.browser.request(path,'PUT',{...body,page_size}),400);
    const honda=await brand('HONDA');
    for(const number of ['04711TRTA90ZZ','04711TG7A50ZZ']){
      const p=await part(honda.id,number);
      const source=await confirmed(p);
      ok(await owner.request(contentPath(p)+'/texts/ru','PUT',{...translation(p,[source]),finish:true}));
    }
    const list=async(page:number)=>{
      const c=await pool.connect();
      try {
        await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return (await storefront(c,storeQuery.parse({page,brand:'HONDA'})))!;
      } finally { await c.query('ROLLBACK'); c.release(); }
    };
    assert.equal((await list(1)).items?.length,2);
    const updated=ok(await editor.browser.request(path,'PUT',body));
    status(await owner.request(path,'PUT',body),409);
    assert.equal(ok(await viewer.browser.request(path)).page_size,1);
    const first=await list(1),second=await list(2);
    assert.equal(first.pages,2);
    assert.equal(first.items?.length,1);
    assert.notEqual(first.items?.[0]?.id,second.items?.[0]?.id);
    assert.doesNotMatch(JSON.stringify(first),/updated_by|author|revision|defaults/);
    ok(await owner.request(path,'PUT',{revision:updated.revision,page_size:null}));
    const reset=await list(2);
    assert.equal(reset.page_size,24);
    assert.equal(reset.page,1);
    assert.equal(reset.items?.length,2);
    assert.equal((await db.query("SELECT count(*) FROM staff.audit_events WHERE event_code='configuration.storefront.updated'")).rows[0].count,'2');
  });

  it('keeps a stable gallery order independent of evidence and falls back to an eligible image',async()=>{
    const p=await part(),base='/api/media/parts/'+p.id,ids:string[]=[];
    for(const color of ['blue','yellow','green']){
      const file=await sharp({create:{width:220,height:150,channels:3,background:color}}).png().toBuffer();
      const {id}=ok(await owner.request(base+'/upload?'+new URLSearchParams({...basis(p),caption:color,kind:'photo'}),'POST',file));
      ids.push(id);
      if(color!=='green') ok(await owner.request(base,'PUT',{...basis(p),id,revision:'1',kind:'photo',caption:color,
        decision:'exact',rights:'allowed',rights_note:'Своя съёмка'}));
    }
    const url=base+'/gallery',reader=(await employee(['admin.access','catalog.read'])).browser;
    const order=[...ids].reverse(),body={...basis(p),main_id:ids[2],revision:'0',order};
    status(await reader.request(url,'PUT',body),403);
    status(await owner.request(url,'PUT',body,{csrf:false}),403);
    status(await owner.request(url,'PUT',{...body,order:[ids[0],ids[0],ids[2]]}),409);
    status(await owner.request(url,'PUT',{...body,main_id:randomUUID()}),409);
    assert.equal(ok(await owner.request(url,'PUT',body)).revision,'1');
    status(await owner.request(url,'PUT',body),409);
    const state=ok(await reader.request(base));
    assert.equal(state.items.find((x:Json)=>x.is_main).id,ids[2]);
    assert.equal(state.items.find((x:Json)=>x.id===ids[0]).revision,'2');
    assert.deepEqual((await preview(p)).card.media.map((x:Json)=>[x.caption,x.main]),[['yellow',true],['blue',false]]);
    ok(await owner.request(url,'PUT',{...body,revision:'1',main_id:ids[0]}));
    assert.deepEqual((await preview(p)).card.media.map((x:Json)=>[x.caption,x.main]),[['yellow',false],['blue',true]]);
  });

  it('binds recognition to a saved diagram and position, with separate review of the extracted area',async()=>{
    const p=await part(),base='/api/media/parts/'+p.id,path='/api/research/parts/'+p.id;
    const file=await sharp({create:{width:800,height:600,channels:3,background:'white'}}).png().toBuffer();
    const {id}=ok(await owner.request(base+'/upload?'+new URLSearchParams({...basis(p),caption:'Схема',kind:'diagram'}),'POST',file));
    const settings=ok(await owner.request('/api/research/settings'));
    const order={...basis(p),settings_revision:settings.revision,block:'locate',diagram_id:id,model:'gpt-5.4-mini',input_revision:'1'};
    status(await owner.request(path,'POST',order),409);
    const edit={...basis(p),id,revision:'1',kind:'diagram',caption:'Схема',decision:'exact',rights:'allowed',
      rights_note:'Собственная',group_name:'Электрика',title:'Свет',callout:'01A'};
    ok(await owner.request(base,'PUT',edit));
    order.input_revision='2';
    status(await owner.request(path,'POST',{...order,diagram_id:randomUUID()}),409);
    const search=async(model:string)=>{
      const launched=ok(await owner.request(path,'POST',{...order,model}));
      for(let i=0;i<120;i++){
        const run=ok(await owner.request(path)).runs[0];
        if(run.status==='running'){await delay(40);continue;}
        assert.equal(run.id,launched.id);
        assert.equal(run.status,'completed',run.error);
        assert.equal(run.usage.web_calls,0);
        return run;
      }
      assert.fail('No result');
    };
    const uncertain=await search('claude-sonnet-5-5');
    assert.equal(uncertain.result.region,null);
    assert.equal(claudeRequests.at(-1)?.messages[0].content[0].type,'image');
    assert.equal(claudeRequests.at(-1)?.tools,undefined);
    const run=await search(order.model);
    assert.equal(researchRequests.at(-1)?.tools,undefined);
    assert.equal(researchRequests.at(-1)?.input[0].content[1].type,'input_image');
    assert.deepEqual(run.result.region,{left:80,top:120,width:320,height:240});
    assert.equal((await list({brand_id:p.brand_id,progress:'mine'})).total,1);
    assert.equal((await preview(p)).card.media[0].regions.length,0);
    const region={...run.result.region,left:95};
    const crop={...basis(p),item:id,revision:'2',region,recognition_run:run.id};
    status(await owner.request(base+'/crop','POST',{...crop,recognition_run:uncertain.id}),409);
    const result=ok(await owner.request(base+'/crop','POST',crop));
    assert.equal((await preview(p)).card.media[0].regions.length,0);
    const child={...basis(p),id:result.id,revision:'1',kind:'outline',caption:'Деталь',decision:'exact',rights:'allowed',rights_note:'Своя'};
    ok(await owner.request(base,'PUT',child));
    assert.deepEqual((await preview(p)).card.media[0].regions,[region]);
    assert.equal((await list({brand_id:p.brand_id,progress:'mine'})).total,0);
    ok(await owner.request(base,'PUT',{...edit,revision:'2',callout:'02B'}));
    assert.deepEqual((await preview(p)).card.media[0].regions,[]);
    status(await owner.request(base+'/crop','POST',crop),409);
  });

  async function classificationDraft(p:Json, paths:string[][], type='', anchors:Json[] = []) {
    return (await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,status,finished_at,result)
      SELECT p.id,b.id,b.name,n.number,'classification','ru','test',$2,'completed',clock_timestamp(),$3
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE p.id=$1 RETURNING id`,[p.id,ownerId,{part_type:type,category_paths:paths,anchors,sources:[]}])).rows[0].id;
  }
  const review = async (run:string) => ok(await owner.request(tax+'?run_id='+run)).review;
  const mergeCategories = (source:Json,target:Json,confirmation?:string) =>
    owner.request(tax+'/categories/'+source.id+'/merge','POST',{target_id:target.id,confirmation});

  it('checks old drafts against all current paths and assigns several matches without creating the proposed synonym',async()=>{
    const p=await part(), sameType=await part(), path=tax+'/parts/'+p.id;
    const name='Облицовка бампера',leaf='Облицовки бамперов';
    const run_id=await classificationDraft(p,[['Кузов','Бамперы и их компоненты',leaf]],name);
    const empty=await review(run_id);
    assert.equal(empty.matches.length,0);
    const root=await category('Кузов'), a=await category('Бамперы и комплектующие',root.id), b=await category('Бамперы и компоненты',root.id);
    const x=await category(leaf,a.id), y=await category(leaf,b.id), z=await category('Внешний пластик',root.id);
    const type=ok(await owner.request(tax+'/types','POST',{name,category_ids:[]})).type;
    ok(await classify(sameType,'0',type.id,[z.id]));
    const body={part_revision:p.revision,revision:'0',type_id:null,primary_id:null,category_ids:[]};
    const proposal={run_id,brand_revision:p.brand_revision,review_token:empty.token,paths:empty.paths.map((v:Json)=>v.names)};
    status(await owner.request(path,'PUT',{...body,proposal}),409);
    const fresh=await review(run_id);
    assert.equal(fresh.paths[0].similar,true);
    assert.deepEqual(new Set(fresh.matches.map((m:Json)=>m.id)),new Set([x.id,y.id,z.id]));
    assert.ok(fresh.matches.every((m:Json)=>!m.exact));
    const exact=await review(await classificationDraft(p,[['Кузов',a.name,leaf]]));
    assert.deepEqual(exact.matches.map((m:Json)=>[m.id,m.exact]),[[x.id,true],[y.id,false]]);
    const sub=await review(await classificationDraft(p,[['Кузов','Бамперы и их компоненты','Абсорберы']]));
    assert.deepEqual(new Set(sub.paths[0].parents.map((m:Json)=>m.id)),new Set([a.id,b.id]));
    const result=ok(await owner.request(path,'PUT',{...body,category_ids:[z.id],primary_id:z.id,
      proposal:{...proposal,review_token:fresh.token,paths:[],existing_ids:[x.id,y.id]}}));
    assert.deepEqual(new Set(result.category_ids),new Set([x.id,y.id,z.id]));
    assert.equal(result.primary_id,z.id);
    assert.equal(ok(await owner.request(tax)).categories.filter((c:Json)=>c.parent_id===root.id).length,3);
  });

  it('previews and recursively merges equal children, preserving primary links, type links, pending research and moved subtrees',async()=>{
    const a=await category('Merge A'), b=await category('Merge B');
    const x=await category('Common',a.id), y=await category('COMMON',b.id);
    const left=await category('Leaf',x.id), right=await category('Leaf',y.id);
    const moved=await category('Different',x.id), sub=await category('Keep me',moved.id);
    const p=await part(), q=await part(), extra=await category('Other branch');
    const t=ok(await owner.request(tax+'/types','POST',{name:'Merge Type',category_ids:[x.id,y.id,a.id]})).type;
    const prior=ok(await classify(p,'0',t.id,[left.id,right.id,extra.id],left.id));
    ok(await classify(q,'0',null,[x.id,sub.id],sub.id));
    const run=await classificationDraft(p,[[a.name,x.name,left.name]],'',[{id:left.id,names:[a.name,x.name,left.name]}]);
    const unanchored=await classificationDraft(q,[[a.name,x.name,'Future child']]);
    const old=await review(run);
    async function context() {
      const dict=await dictionary(pool);
      return contextFor(dict,'Future child',await recentPaths(pool,randomUUID(),dict));
    }
    assert.ok((await context()).draft_paths.some(names=>names.join('/')==='Merge A/Common/Future child'));
    const plan=ok(await mergeCategories(a,b)).plan;
    assert.equal(plan.parts,2);assert.equal(plan.types,1);
    assert.equal(plan.merged.length,3);assert.equal(plan.moves.length,1);
    assert.equal((await db.query('SELECT FROM taxonomy.categories WHERE id=$1',[a.id])).rowCount,1);
    const result=ok(await mergeCategories(a,b,plan.token));
    assert.equal(result.merged,3);
    const tree=ok(await owner.request(tax));
    assert.ok(!tree.categories.some((n:Json)=>[a.id,x.id,left.id].includes(n.id)));
    assert.equal(tree.categories.find((n:Json)=>n.id===sub.id).path,'Merge B / COMMON / Different / Keep me');
    const type=tree.types.find((n:Json)=>n.id===t.id);
    assert.deepEqual(new Set(type.category_ids),new Set([b.id,y.id]));
    assert.notEqual(type.revision,t.revision);
    const assigned=ok(await owner.request(tax+'/parts/'+p.id));
    assert.equal(assigned.primary_id,right.id);
    assert.deepEqual(new Set(assigned.category_ids),new Set([right.id,extra.id]));
    assert.notEqual(assigned.revision,prior.revision);
    status(await classify(p,prior.revision,null,[]),409);
    const kept=ok(await owner.request(tax+'/parts/'+q.id));
    assert.equal(kept.primary_id,sub.id);
    assert.deepEqual(new Set(kept.category_ids),new Set([y.id,sub.id]));
    assert.equal(ok(await owner.request('/api/research/parts/'+p.id)).classification_draft.id,run);
    const now=await review(run);
    assert.notEqual(now.token,old.token);
    assert.equal(now.paths[0].exact,right.id);
    assert.deepEqual((await review(unanchored)).paths[0].names,[b.name,y.name,'Future child']);
    const pending=(await context()).draft_paths;
    assert.ok(pending.some(names=>names.join('/')==='Merge B/COMMON/Future child'));
    assert.ok(pending.every(names=>names[0]!==a.name));
    assert.ok(!JSON.stringify(pending).includes(q.id));
    assert.equal((await db.query("SELECT FROM staff.audit_events WHERE event_code='taxonomy.category.merged' AND resource_id=$1",[b.id])).rowCount,1);
    const next=await category('Merge C');
    ok(await mergeCategories(b,next,ok(await mergeCategories(b,next)).plan.token));
    assert.deepEqual((await review(run)).paths[0].names,[next.name,y.name,right.name]);
  });

  it('rejects inaccessible, overlapping and stale merges, leaving the source in place',async()=>{
    const a=await category('Old branch'), b=await category('Preferred branch'), child=await category('Nested',a.id);
    const url=tax+'/categories/'+a.id+'/merge',body={target_id:b.id};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(url,'POST',body),403);
    status(await owner.request(url,'POST',body,{csrf:false}),403);
    status(await mergeCategories(a,a),400);
    status(await mergeCategories(a,child),400);
    status(await mergeCategories(child,a),400);
    const plan=ok(await mergeCategories(a,b)).plan;
    await category('Added later',child.id);
    status(await mergeCategories(a,b,plan.token),409);
    const item=await part();
    ok(await classify(item,'0',null,[a.id]));
    const sameCount=ok(await mergeCategories(a,b)).plan;
    ok(await classify(item,'1',null,[child.id]));
    status(await mergeCategories(a,b,sameCount.token),409);
    assert.equal((await db.query('SELECT FROM taxonomy.categories WHERE id=$1',[a.id])).rowCount,1);
  });

  it('counts distinct work stages across pages and separates pending evidence from confirmed data',async()=>{
    const draft=await part(), brand_id=draft.brand_id;
    const fresh=await part(brand_id,'CAT-2'),active=await part(brand_id,'CAT-3'),broken=await part(brand_id,'CAT-4');
    const partial=await part(brand_id,'CAT-5'),complete=await part(brand_id,'CAT-6');
    const root=await category('Summary root'),leaf=await category('Summary leaf',root.id);
    ok(await classify(draft,'0',null,[root.id,leaf.id],leaf.id));
    const partialSource=await confirmed(partial),completeSource=await confirmed(complete);
    ok(await owner.request(contentPath(partial)+'/texts/ru','PUT',{...translation(partial,[partialSource]),finish:true}));
    for(const lang of ['ru','uk']) ok(await owner.request(contentPath(complete)+'/texts/'+lang,'PUT',
      {...translation(complete,[completeSource]),finish:true}));
    for(const p of [draft,active,broken]) {
      ok(await owner.request(contentPath(p)+'/texts/uk','PUT',translation(p)));
      ok(await owner.request(contentPath(p)+'/texts/ru','PUT',translation(p)));
    }
    const photo=ok(await owner.request('/api/media/parts/'+draft.id,'PUT',{...basis(draft),revision:'0',
      kind:'photo',caption:'Фото',url:'https://pictures.example/catalog',decision:'pending',rights:'unknown'})).items[0];
    ok(await owner.request(contentPath(draft)+'/sources/'+photo.source_id,'PUT',
      {...observation(draft,photo.url),revision:photo.current_revision}));
    const research='/api/research/parts/'+draft.id;
    const textId=(await db.query(`INSERT INTO enrichment.runs
      (part_id,brand_id,brand,number,block,language,model,started_by,status,finished_at,result)
      VALUES($1,$2,$3,$4,'text','ru','gpt-5.4-mini',$5,'completed',clock_timestamp(),'{}') RETURNING id`,
      [draft.id,brand_id,draft.brand_name,draft.numbers[0].number,ownerId])).rows[0].id;
    const record=(p:Json,block:string,state:string)=>db.query(`INSERT INTO enrichment.runs
      (part_id,brand_id,brand,number,block,language,model,started_by,status,error,finished_at,dispatched_at)
      VALUES($1,$2,$3,$4,$5,'ru','gpt-5.4-mini',$6,$7,CASE WHEN $7='failed' THEN 'Ошибка формата' END,
        CASE WHEN $7='failed' THEN clock_timestamp() END,now())`,[p.id,brand_id,p.brand_name,p.numbers[0].number,block,ownerId,state]);
    await record(broken,'relations','failed');
    await record(active,'relations','failed');
    await record(active,'text','running');
    const q={brand_id,counts:1,page_size:1};
    const counts={all:6,empty:1,running:1,working:2,stale:0,failed:1,deferred:0};
    const workCounts={complete:1,review:1,partial:1,classification:0,specifications:0,media:1,fitment:0,relations:0,text:1};
    const second=await list({...q,page:2});
    assert.equal(second.parts.length,1);
    assert.deepEqual(second.progress_counts,counts);
    assert.deepEqual(second.work_counts,workCounts);
    for(const [progress,p] of Object.entries({empty:fresh,running:active,failed:broken,working:draft,complete})) {
      const result=await list({...q,progress,...(progress==='working'?{work:'review'}:{})});
      assert.deepEqual(result.progress_counts,counts);
      assert.deepEqual(result.work_counts,workCounts);
      assert.equal(result.total,1);
      const row=result.parts[0];
      assert.equal(row.id,p.id);
      if(progress==='working') {
        assert.deepEqual(row.category_ids,[leaf.id,root.id]);
        assert.equal(row.media_stale,true);
        assert.equal(row.text_review,true);
        assert.deepEqual(row.recheck_blocks,[]);
        assert.equal(row.image_count,0);
        assert.equal(row.pending_images,1);
      }
      if(progress==='running') assert.equal(row.failures.length,1);
    }
    for(const [work,p] of Object.entries({review:draft,media:draft,text:draft,partial})) {
      const result=await list({...q,progress:'working',work});
      assert.equal(result.total,1);
      assert.equal(result.parts[0].id,p.id);
      assert.deepEqual(result.work_counts,workCounts);
    }
    assert.equal((await list({...q,progress:'working',work:'relations'})).total,0);
    // Neighbors follow the whole filtered working queue, including other pages.
    const ordered=(await list({...q,progress:'working',page_size:100})).parts;
    const [firstWorking,secondWorking]=ordered;
    const navigation={brand_id,progress:'working',page_size:1};
    const firstNav=await list({...navigation,around:firstWorking.id,anchor_at:firstWorking.navigation_at??'none'});
    assert.equal(firstNav.total,2);
    assert.equal(firstNav.previous,null);
    assert.equal(firstNav.next.id,secondWorking.id);
    assert.equal(firstNav.next.page,2);
    const secondNav=await list({...navigation,around:secondWorking.id,anchor_at:firstNav.next.anchor_at});
    assert.equal(secondNav.previous.id,firstWorking.id);
    assert.equal(secondNav.next,null);
    assert.equal(secondNav.previous.page,1);
    const partialRow=ordered.find((p:Json)=>p.id===partial.id);
    const outside=await list({...navigation,work:'review',around:partial.id,anchor_at:partialRow.navigation_at??'none'});
    assert.equal(outside.in_queue,false);
    assert.equal(outside.total,1);
    assert.equal((outside.previous??outside.next).id,draft.id);
    const notStarted=await list({...navigation,around:fresh.id,anchor_at:'none'});
    assert.equal(notStarted.in_queue,false);
    assert.equal(notStarted.previous.id,secondWorking.id);
    assert.equal(notStarted.next,null);
    // The entry anchor survives a later update to the current card.
    const oldTimes=(await db.query('SELECT language,updated_at::text AS updated_at FROM content.part_texts WHERE part_id=$1',[secondWorking.id])).rows;
    await db.query("UPDATE content.part_texts SET updated_at=clock_timestamp()+interval '1 hour' WHERE part_id=$1",[secondWorking.id]);
    try {
      assert.equal((await list({...navigation,around:secondWorking.id})).previous,null);
      const anchored=await list({...navigation,around:secondWorking.id,anchor_at:secondNav.anchor_at});
      assert.equal(anchored.previous.id,firstWorking.id);
      assert.equal(anchored.previous.page,2);
      assert.equal(anchored.page,1);
      assert.equal(anchored.next,null);
    } finally {
      for(const row of oldTimes)await db.query('UPDATE content.part_texts SET updated_at=$3 WHERE part_id=$1 AND language=$2',
        [secondWorking.id,row.language,row.updated_at]);
    }
    assert.deepEqual((await list({...q,number:'CAT-5',progress:'working',work:'partial'})).work_counts,
      {...workCounts,complete:0,review:0,media:0,text:0});
    assert.equal((await list({...q,progress:'stale'})).total,0);
    const recent=(await list()).recent_drafts;
    assert.equal(new Set(recent.map((r:Json)=>r.id)).size,3);
    assert.deepEqual((await list({...q,number:'CAT-2',progress:'working'})).progress_counts,
      {...counts,all:1,running:0,working:0,failed:0});
    ok(await owner.request(research+'/'+textId+'/dismiss','POST',{}));
    assert.equal((await list({...q,progress:'working',work:'media'})).parts[0].text_review,false);
    await save(draft,{number:'CAT-NEW'});
    status(await owner.request(research+'/'+textId+'/restore','POST',{}),409);
  });
  it('imports Codex drafts via real MCP stdio without provider calls or editorial overwrites', async () => {
    const b=await brand('Example MCP'), p=await part(b.id,'001-AB','Тестовый фильтр',['001AB']);
    const other=await part(b.id,'002-AB');
    const dir=await mkdtemp('/tmp/pm-mcp-');
    const path=dir+'/test.sock';
    const bridge=await startBridge(pool,path,[p.id]);
    const client=new Client({name:'partsmarket-test',version:'1'});
    try {
      await client.connect(new StdioClientTransport({command:process.execPath,
        args:['--import','tsx','apps/backend/src/mcp/stdio.ts',path]}));
      const {tools}=await client.listTools();
      assert.deepEqual(tools.map(t=>t.name).sort(),['get_catalog_dictionaries','get_fitment_notes','get_part','get_pending_parts','get_rubric_update','get_specification_assessment','get_specification_rework','get_specification_terms','get_taxonomy_references','get_taxonomy_snapshot','get_type_template','save_research_draft','save_rubric_update','save_taxonomy_snapshot_section','save_type_template_draft','search_parts']);
      const call=async(name:string,args:Json,error=false)=>{
        const r=await client.callTool({name,arguments:args});
        const first=r.content[0];
        assert.ok(first?.type==='text');
        assert.equal(Boolean(r.isError),error,first.text);
        return error ? first.text : JSON.parse(first.text);
      };
      const read=()=>call('get_part',{part_id:p.id});
      const submit=(args:Json,error=false)=>call('save_research_draft',args,error);
      await call('search_parts',{limit:21},true);
      await call('search_parts',{sql:'SELECT 1'},true);
      assert.equal((await call('search_parts',{number:'001AB',brand:b.name})).items[0].id,p.id);
      const pending=await call('get_pending_parts',{brand:b.name,state:'empty',limit:1});
      assert.ok(pending.next);
      assert.equal((await call('get_pending_parts',{brand:b.name,after:pending.next})).items.length,1);
      assert.ok((await call('get_catalog_dictionaries',{kind:'parameters',part_id:p.id})).items.length);
      const {part_id,brand:label,number,part_revision,brand_revision,snapshot}=await read();
      const url='https://example.org/mcp';
      const a={parameter:'Высота',value:'42',unit:'mm',basis:'Сверено с таблицей',source_urls:[url]};
      const payload={part_id,brand:label,number,part_revision,brand_revision,snapshot,block:'specifications',
        sources:[{url,source_name:'Example MCP',original_name:'Filter',brand:label,number:'001AB',origin:'manufacturer',
          accessed_on:'2025-01-01',findings:'Высота фильтра 42 мм'}],
        attributes:[a,{...a,parameter:'Длина',condition:'Только EU'},
          {...a,parameter:'Ширина'},{...a,parameter:'Ширина',value:'48'}],unknown:['Материал']};
      const legacy=await researched(randomUUID(),false);
      const used=async()=>ok(await owner.request('/api/research/settings')).used;
      const initial=await used();
      await submit({...payload,part_id:other.id},true);
      await submit({...payload,finish:true},true);
      await submit({...payload,number:'other'},true);
      await submit({...payload,brand_revision:'111111'},true);
      await submit({...payload,sources:[{...payload.sources[0],number:'001 AB'}]},true);
      await submit({...payload,attributes:[{...a,source_urls:['https://other.example/']} ]},true);
      // Force a failure at the last step, after all pending values have been inserted.
      await db.query('REVOKE INSERT ON staff.audit_events FROM partsmarket_app');
      try {
        await submit(payload,true);
        const rolledBack=await read();
        assert.equal(rolledBack.latest,null);
        assert.deepEqual(rolledBack.sources,[]);
        assert.deepEqual(rolledBack.values,[]);
      } finally {
        await db.query('GRANT INSERT ON staff.audit_events TO partsmarket_app');
      }
      const [one,two]=await Promise.all([submit(payload),submit(payload)]);
      assert.equal(one.run_id,two.run_id);
      assert.notEqual(one.repeated,two.repeated);
      assert.deepEqual(one.drafted,['Высота']);
      assert.equal(await used(),initial);
      const history=ok(await owner.request('/api/research/parts/'+p.id)).runs;
      assert.equal(history.length,1);
      assert.equal(history[0].origin,'codex_mcp');
      assert.equal(history[0].author,'Codex (MCP)');
      assert.equal(history[0].usage,null);
      assert.match(history[0].result.uncertainty,/Материал/);
      const specs=ok(await owner.request('/api/specifications/parts/'+p.id));
      assert.equal(specs.values.length,1);
      assert.equal(specs.values[0].reviewed_at,null);
      assert.equal(specs.sources.length,1);
      assert.equal(specs.sources[0].decision,'pending');
      const assess=async()=>ok(await owner.request('/api/specifications/parts/'+p.id+'/assessment')).assessment;
      const card=async()=>{
        const c=await pool.connect();
        try { return (await storefront(c,storeQuery.parse({part:p.id})))!.card; }
        finally { c.release(); }
      };
      const oldCard=await card();
      const report='get_specification_assessment',terms='get_specification_terms';
      for(const name of [report,terms]) assert.equal(tools.find(t=>t.name===name)!.annotations?.readOnlyHint,true);
      await call(terms,{parts:[p.id,p.id]},true);
      await call(report,{part_id:p.id,apply:true},true);
      const page=await call(report,{part_id:p.id,limit:1});
      assert.ok(page.next);
      assert.equal(page.items[0].evidence[0].identity,'exact');
      assert.ok(!('id' in page.items[0].evidence[0]));
      const rest=await call(report,{part_id:p.id,after:page.next});
      assert.deepEqual(rest.items.map((i:Json)=>i.reasons.includes('conflict')),[false,true]);
      assert.equal(rest.next,null);
      const raw=[{parameter:'Ширина коробки',unit:'мм',value:'7654321',source_urls:[]},
        {parameter:'Тип резьбы',unit:'',value:'Synthetic',source_urls:[]}];
      await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',
        result->'attributes'||$1::jsonb) WHERE id=$2`,[JSON.stringify(raw),legacy.run]);
      const prior=await call(report,{part_id:legacy.p.id});
      assert.equal(prior.items[0].outcome,'legacy');
      const group=await call(terms,{parts:[legacy.p.id,p.id],limit:1});
      assert.equal(group.items.length,1);
      assert.ok(!JSON.stringify(group).includes('7654321'));
      assert.equal((await call(terms,{parts:[p.id,legacy.p.id],after:group.next})).items.length,1);
      await call(terms,{parts:[p.id],after:group.next},true);
      const check=await assess();
      assert.deepEqual(check.items.map((i:Json)=>i.outcome),['exact','review','review']);
      assert.equal(check.items[0].evidence[0].identity,'exact');
      assert.equal(check.items[0].would_enter_storefront,true);
      assert.ok(check.items[1].reasons.includes('conditional'));
      assert.ok(check.items[2].reasons.includes('conflict'));
      assert.ok((await specificationReport(pool)).strict.parameters>=1);
      assert.deepEqual(await card(),oldCard);
      assert.deepEqual(ok(await owner.request('/api/specifications/parts/'+p.id)),specs);
      assert.equal(await used(),initial);
      const audit=await db.query(`SELECT u.status FROM staff.audit_events e JOIN staff.users u ON e.actor_user_id=u.id
        WHERE u.is_codex AND e.resource_id=$1`,[one.run_id]);
      assert.deepEqual(audit.rows,[{status:'disabled'}]);
      const changed={...payload,attributes:[{...a,value:'50'}]};
      await submit(changed,true);
      const before=await read();
      ok(await owner.request('/api/specifications/parts/'+p.id,'PUT',{part_revision,brand_revision,
        revision:specs.values[0].revision,parameter_id:specs.values[0].parameter_id,state:'known',value:'43',
        finish:true,sources:specs.values[0].sources}));
      assert.equal((await assess()).items[0].outcome,'protected');
      await call(report,{part_id:p.id,after:page.next},true);
      const versions=ok(await owner.request('/api/specifications/parts/'+p.id+'/history/'+specs.values[0].parameter_id)).versions;
      assert.deepEqual(versions.map((v:Json)=>[v.method,v.action,v.run_id]),[
        ['manual','approve',null],['codex_mcp','draft',one.run_id]]);
      await submit({...changed,snapshot:before.snapshot},true);
      const updated=await read();
      assert.deepEqual((await submit({...changed,snapshot:updated.snapshot})).drafted,[]);
      assert.equal((await read()).values[0].value,'43');
      const source=specs.sources[0];
      ok(await owner.request(contentPath(p)+'/sources/'+source.id+'/review','POST',
        {...basis(p),revision:source.revision,decision:'rejected',review_note:'Неверный номер'}));
      const latest=await read();
      assert.match(await submit({...payload,snapshot:latest.snapshot,unknown:['Цвет']},true),/отклонённый/);
      assert.ok((await assess()).items[0].reasons.includes('rejected_source'));
      assert.equal(tools.find(t=>t.name==='get_specification_rework')!.annotations?.readOnlyHint,true);
      await call('get_specification_rework',{},true);
      await call('get_specification_rework',{parts:[p.id],apply:true},true);
      const field=specs.parameters.find((f:Json)=>f.name==='Масса нетто');
      const type=ok(await owner.request(tax+'/types','POST',{name:'MCP '+randomUUID(),category_ids:[],parameter_ids:[field.id]})).type;
      ok(await classify(p,'0',type.id,[]));
      const todo=await call('get_specification_rework',{parts:[p.id,other.id]});
      assert.deepEqual(todo,await call('get_specification_rework',{type_id:type.id,limit:1}));
      assert.deepEqual(todo.items,[{id:p.id,brand:b.name,number:p.numbers[0].number,type_id:type.id,
        gaps:[{parameter_id:field.id,name:field.name,kind:'number',unit:'кг',state:'research'}]}]);
      assert.equal((await read()).values[0].value,'43');
      await save(p,{number:'CHANGED'});
      assert.equal((await assess()).status,'stale');
      await submit({...payload,snapshot:latest.snapshot},true);
    } finally {
      await client.close();
      await new Promise<void>(resolve=>bridge.close(()=>resolve()));
      await rmdir(dir);
    }
  });
  it('limits MCP template editing to one explicitly scoped type and saves only drafts',async()=>{
    const name='Тестовый тип шаблона '+randomUUID();
    const type=ok(await owner.request(tax+'/types','POST',{name,category_ids:[]})).type;
    const other=ok(await owner.request(tax+'/types','POST',{name:name+' другой',category_ids:[]})).type;
    const p=await part(undefined,'MCP-TEMPLATE');
    ok(await classify(p,'0',type.id,[]));
    const queue=async()=> (await db.query('SELECT * FROM content.generation_jobs WHERE part_id=$1',[p.id])).rows;
    const queuedBefore=await queue();
    const openaiBefore=researchRequests.length,claudeBefore=claudeRequests.length;
    const dir=await mkdtemp('/tmp/pm-type-');
    const path=dir+'/test.sock';
    await assert.rejects(startBridge(pool,path,['--type',name+' неизвестный']));
    const reader=await startBridge(pool,path,[]);
    let bridge:Server|undefined;
    const client=new Client({name:'partsmarket-template-test',version:'1'});
    const scopedClient=new Client({name:'partsmarket-scoped-template-test',version:'1'});
    try {
      await client.connect(new StdioClientTransport({command:process.execPath,
        args:['--import','tsx','apps/backend/src/mcp/stdio.ts',path]}));
      const call=async(name:string,args:Json,error=false,connection=client)=>{
        const result=await connection.callTool({name,arguments:args});
        const first=result.content[0];
        assert.ok(first?.type==='text');
        assert.equal(!!result.isError,error,first.text);
        return error ? first.text : JSON.parse(first.text);
      };
      const tools=(await client.listTools()).tools;
      assert.equal(tools.find(t=>t.name==='get_type_template')?.annotations?.readOnlyHint,true);
      assert.equal(tools.find(t=>t.name==='save_type_template_draft')?.annotations?.readOnlyHint,false);
      const read=(type_id:string)=>call('get_type_template',{type_id});
      const initial=await read(type.id);
      assert.equal(initial.writable,false);
      assert.equal(initial.revision,'0');
      assert.equal(initial.draft,null);
      const ru={name:'Тестовая деталь',short_description:'Элемент узла.',purpose:'Служит частью узла.',features:'',checks:''};
      const uk={name:'Тестова деталь',short_description:'Елемент вузла.',purpose:'Слугує частиною вузла.',features:'',checks:''};
      const payload={type_id:type.id,type_revision:initial.type.revision,revision:initial.revision,ru,uk};
      const draft=(args:Json,error=false)=>call('save_type_template_draft',args,error);
      await draft(payload,true);
      bridge=await startBridge(pool,path,['--type',name]);
      await scopedClient.connect(new StdioClientTransport({command:process.execPath,
        args:['--import','tsx','apps/backend/src/mcp/stdio.ts',typeSocket(path,type.id)]}));
      assert.equal((await read(type.id)).writable,true);
      assert.equal((await read(other.id)).writable,false);
      assert.equal((await call('get_part',{part_id:p.id},false,scopedClient)).writable,false);
      const unrelated=await read(other.id);
      await draft({...payload,type_id:other.id,type_revision:unrelated.type.revision},true);
      await draft({...payload,publish:true},true);
      await draft({...payload,ru:{...ru,checks:'https://example.org/'}},true);
      const saved=await draft(payload);
      assert.equal(saved.writable,true);
      assert.equal(saved.revision,'1');
      assert.deepEqual(saved.draft,{ru,uk});
      assert.equal(saved.approved,null);
      assert.deepEqual(await read(type.id),saved);
      assert.deepEqual((await db.query(`SELECT v.revision,v.method,u.is_codex
        FROM content.type_template_versions v JOIN staff.users u ON u.id=v.actor_id WHERE v.type_id=$1`,[type.id])).rows,
        [{revision:'1',method:'codex_mcp',is_codex:true}]);
      await draft(payload,true);
      assert.equal((await read(other.id)).draft,null);
      assert.deepEqual(await queue(),queuedBefore);
      assert.equal(researchRequests.length,openaiBefore);
      assert.equal(claudeRequests.length,claudeBefore);
      ok(await owner.request(tax+'/types/'+type.id,'PUT',{name,description:'Изменение типа.',category_ids:[],revision:type.revision}));
      const changed=await read(type.id);
      assert.equal(changed.writable,false);
      await draft({...payload,type_revision:changed.type.revision,revision:changed.revision},true);
      await scopedClient.close();
      await new Promise<void>(resolve=>bridge!.close(()=>resolve()));
      bridge=undefined;
      assert.equal((await read(type.id)).writable,false);
    } finally {
      await scopedClient.close();
      await client.close();
      if(bridge) await new Promise<void>(resolve=>bridge!.close(()=>resolve()));
      await new Promise<void>(resolve=>reader.close(()=>resolve()));
      await rmdir(dir);
    }
  });
  it('imports Codex card blocks with one approval scope and the existing editor workflow', async()=>{
    const b=await brand('Scope Test'), p=await part(b.id,'SCOPE-01','Тестовая панель',['SCOPE01']);
    const dir=await mkdtemp('/tmp/pm-card-');
    const path=dir+'/test.sock';
    await assert.rejects(startBridge(pool,path,['--part',b.name,'SCOPE 01']));
    const reader=await startBridge(pool,path,[]);
    const bridge=await startBridge(pool,path,['--part',b.name,'SCOPE01']);
    const client=new Client({name:'partsmarket-test',version:'1'});
    try {
      await client.connect(new StdioClientTransport({command:process.execPath,
        args:['--import','tsx','apps/backend/src/mcp/stdio.ts',path]}));
      const call=async(name:string,args:Json,error=false)=>{
        const firstResult=await client.callTool({name,arguments:args});
        const item=firstResult.content[0];
        assert.ok(item?.type==='text');
        assert.equal(!!firstResult.isError,error,item.text);
        return error ? item.text : JSON.parse(item.text);
      };
      const tools=(await client.listTools()).tools;
      const schema=tools.find(t=>t.name==='save_research_draft')!.inputSchema;
      for(const block of ['specifications','text','classification','media','fitment','relations'])
        assert.ok(JSON.stringify(schema.properties?.block).includes(block));
      const url='https://example.org/body';
      const read=()=>call('get_part',{part_id:p.id});
      const input=async(block:string,fields:Json)=>{
        const {part_id,brand,number,part_revision,brand_revision,snapshot,writable}=await read();
        assert.equal(writable,true);
        return {part_id,brand,number,part_revision,brand_revision,snapshot,block,...fields,unknown:['Цвет'],
          sources:[{url,source_name:'Каталог',original_name:'Panel',brand,number,origin:'catalog',
            accessed_on:'2025-01-01',findings:'Панель и крепёж'}]};
      };
      const submit=(args:Json,error=false)=>call('save_research_draft',args,error);
      const saveBlock=async(block:string,fields:Json,expected:number)=>{
        const data=await input(block,fields);
        const result=await submit(data);
        assert.equal(result.drafted,expected);
        assert.deepEqual(await submit(data),{...result,repeated:true});
      };
      const text={language:'ru',name:'Панель',short_description:'Передняя панель',description:'Тестовый текст',aliases:['Накладка']};
      const uk={...text,language:'uk',name:'Панель',short_description:'Передня панель',description:'Тестовий текст'};
      const classification={part_type:'Тестовая панель',category_paths:[['Кузов','Тестовые панели']]};
      const material={kind:'diagram',source_url:url,caption:'Схема панели',callout:'02'};
      const car={make:'Example',model:'Series',year_from:'2021',year_to:'2022',market:'JP',engine:'ABC',
        verdict:'fits',note:'Только с опцией',source_url:url};
      const datedCar={...car,year_basis:'range',basis:'Модельные годы 2021–2022.'};
      const rel={kind:'pair',brand:b.name,number:'SCOPE-02',name:'Парная',reason:'Один узел',
        conditions:'Сверить по VIN',quantity:'',source_url:url};
      const stale=await input('classification',{classification});
      await submit(await input('text',{text:uk}),true);
      await submit(await input('text',{text,classification}),true);
      await submit(await input('media',{materials:[{...material,rights:'allowed'}]}),true);
      await submit(await input('fitment',{vehicles:[{...car,year_to:'2020'}]}),true);
      await submit(await input('relations',{relations:[{...rel,number:'SCOPE01'}]}),true);
      await submit(await input('relations',{relations:[{...rel,source_url:'https://unlisted.example/'}]}),true);
      await saveBlock('text',{text},1);
      await submit(stale,true);
      await saveBlock('text',{text:uk},1);
      await saveBlock('text',{text:{...text,name:'Другой вариант'}},0);
      await saveBlock('classification',{classification},1);
      await saveBlock('media',{materials:[material]},1);
      const beforeFitment=await fitmentReport(pool);
      await saveBlock('fitment',{vehicles:[{...datedCar,note:''},{...car,year_from:'',year_to:'',market:'EU'},
        {...car,model:'Legacy',year_from:'2023',year_to:'2023',note:''}]},4);
      const afterFitment=await fitmentReport(pool);
      assert.equal(afterFitment.ready,beforeFitment.ready+2);
      assert.equal(afterFitment.review,beforeFitment.review+1);
      assert.equal(afterFitment.reference_fits,beforeFitment.reference_fits+1);
      assert.deepEqual(await fitmentReport(pool),afterFitment);
      const previewPath='/api/fitment/actions/preview';
      const plan=async()=>ok(await owner.request(previewPath,'POST',{parts:[p.id]}));
      status(await owner.request(previewPath,'POST',{parts:[p.id,p.id]}),400);
      status(await owner.request(previewPath,'POST',{parts:[randomUUID()]}),404);
      status(await owner.request(previewPath,'POST',{parts:[p.id],apply:true}),400);
      const annual=await plan();
      assert.deepEqual(await plan(),annual);
      assert.equal(annual.summary.ready,2);
      assert.equal(annual.summary.new_cars,2);
      assert.equal(annual.summary.new_models,1);
      assert.equal(annual.exceptions.length,1);
      assert.ok(annual.items.every((i:Json)=>i.certainty==='check' && i.ru[0].includes('Двигатель — ABC')
        && i.uk[0].includes('Двигун — ABC') && i.uk[0].includes('Японія')));
      assert.doesNotMatch(JSON.stringify(annual),/https:|Панель|source_id|run_id|claims|Только с опцией/);
      await saveBlock('relations',{relations:[rel]},1);
      const result=await read();
      assert.equal(result.sources.length,1);
      assert.equal(result.texts.length,2);
      assert.equal(result.texts[0].name,text.name);
      assert.ok(result.texts.every((t:Json)=>!t.reviewed));
      assert.equal(result.texts[1].translated_from,result.texts[0].revision);
      assert.equal(result.tax_review,true);
      assert.equal(result.type_id,null);
      assert.deepEqual(result.categories,[]);
      assert.equal(result.media[0].rights,'unknown');
      assert.equal(result.media[0].callout,'02');
      assert.equal(result.media[0].decision,'pending');
      assert.equal(result.fitment.length,4);
      assert.ok(result.fitment.every((f:Json)=>f.decision==='pending' && f.details.engine==='ABC'));
      assert.ok(result.fitment.some((f:Json)=>f.reference_reason==='missing_year'));
      const manual=ok(await owner.request('/api/fitment/parts/'+p.id));
      const legacyGroup=manual.groups.find((g:Json)=>g.model==='Legacy');
      assert.equal(legacyGroup.model_year,2023);
      assert.equal(legacyGroup.selectable,true);
      assert.equal(result.relations[0].target_id,null);
      assert.equal(result.relations[0].decision,'pending');
      for(const block of ['text','classification','media','fitment','relations'])
        assert.equal((await call('get_pending_parts',{brand:b.name,block,state:'review'})).items[0].id,p.id);
      const history=ok(await owner.request('/api/research/parts/'+p.id));
      assert.equal(history.runs.length,7);
      assert.ok(history.runs.every((r:Json)=>r.origin==='codex_mcp' && r.usage===null && r.dispatched_at===null));
      assert.deepEqual(history.classification_draft.result.category_paths,classification.category_paths);
      assert.equal((await db.query('SELECT FROM fitment.part_links WHERE part_id=$1',[p.id])).rowCount,0);
      assert.equal((await db.query('SELECT FROM catalog.parts WHERE brand_id=$1',[b.id])).rowCount,1);
      const notes='get_fitment_notes';
      assert.equal(tools.find(t=>t.name===notes)!.annotations?.readOnlyHint,true);
      await call(notes,{},true);
      await call(notes,{parts:[p.id],apply:true},true);
      await call(notes,{parts:[p.id,p.id]},true);
      const firstNotes=(await call(notes,{parts:[p.id]})).items;
      assert.equal(firstNotes.length,1);
      assert.equal(firstNotes[0].configurations[0].outcome,'ready');
      await saveBlock('fitment',{vehicles:[{...datedCar,model:'Summit'},
        {...car,model:'Summit',year_from:'2024',year_to:'2024'},
        {...datedCar,model:'Summit',engine:'XYZ'},
        ...['open','production','indirect'].map(year_basis=>({...car,model:'Reference',year_basis})),
        {...car,model:'Reference',year_basis:'open',year_to:'2023'},
        {...car,model:'Rapids',year_basis:'range',basis:'Каталог 2021–2022. МКПП исключена.',restriction:'no_manual',
          checks:['position'],note:'Сведения каталога о применяемости. Проверить год и исполнение по VIN.'}]},11);
      const references=(await read()).fitment.filter((r:Json)=>r.model==='Reference');
      assert.equal(references.length,4);
      assert.ok(references.every((r:Json)=>r.model_year===null && r.reference_reason==='missing_year'));
      assert.deepEqual(references.map((r:Json)=>r.guidance.year_basis).sort(),['indirect','open','open','production']);
      const guided={...car,model:'Highland',note:'',basis:'Таблица. МКПП исключена.',
        checks:['market'],restriction:'no_manual'};
      await submit(await input('fitment',{vehicles:[guided,{...guided,restriction:'no_automatic',basis:'АКПП исключена.'}]}),true);
      await new Promise<void>(resolve=>bridge.close(()=>resolve()));
      assert.equal((await read()).writable,false);
      const page=await call(notes,{parts:[p.id],limit:1});
      assert.ok(page.next);
      const rest=await call(notes,{parts:[p.id],after:page.next});
      assert.equal(rest.next,null);
      const both=[...page.items,...rest.items];
      assert.equal(both.length,3);
      const unresolved=await call(notes,{parts:[p.id],unresolved_only:true});
      assert.equal(unresolved.items.length,1);
      assert.equal(unresolved.items[0].note,car.note);
      assert.equal(unresolved.items[0].configurations[0].note_kind,'unresolved');
      await call(notes,{parts:[p.id],unresolved_only:true,after:page.next},true);
      const reminder=both.find(n=>n.note==='Сведения каталога о применяемости. Проверить год и исполнение по VIN.');
      assert.equal(reminder.configurations[0].outcome,'ready');
      assert.equal(reminder.configurations[0].guidance.restriction,'no_manual');
      const revised=await plan();
      assert.notEqual(annual.token,revised.token);
      assert.equal(revised.summary.ready,4);
      assert.equal(revised.exceptions.length,4);
      assert.ok(revised.items.some((i:Json)=>i.reminder?.uk.includes('модельний рік')));
      assert.doesNotMatch(JSON.stringify(revised),/Сведения каталога|Только с опцией/);
      const note=both.find(n=>n.note===car.note);
      assert.equal(note.source.url,url);
      assert.equal(note.source.identity,'exact');
      assert.equal(note.source.origin,'catalog');
      assert.equal(note.source.number,'SCOPE-01');
      assert.match(note.source.findings,/Панель/);
      assert.ok(!/updated_by|source_id|run_id|started_by/.test(JSON.stringify(both)));
      assert.equal(note.configurations.length,3);
      assert.equal(note.configurations.find((v:Json)=>v.years.includes(2024)).outcome,'review');
      assert.ok(note.configurations.filter((v:Json)=>!v.years.includes(2024)).every((v:Json)=>v.outcome==='check_notes'));
      assert.deepEqual(note.configurations.find((v:Json)=>v.details.engine==='ABC' && v.guidance.year_basis==='range').years,[2021,2022]);
      assert.deepEqual(note.configurations.find((v:Json)=>v.details.engine==='XYZ').years,[2021,2022]);
      const other=randomUUID();
      assert.deepEqual((await call(notes,{parts:[other]})).items,[]);
      await call(notes,{parts:[p.id,other],after:page.next},true);
      // A scoped review is bound to the exact evidence, even when the
      // same note appears in other years and ready siblings exist.
      const connection=await pool.connect();
      try {
        await connection.query('BEGIN');
        const key=(await connection.query("SELECT id FROM fitment.claims WHERE part_id=$1 AND model_year=2024",[p.id])).rows[0].id;
        const undecided=new Map([[key,{category:'version' as const,checks:['trim' as const]}]]);
        await assert.rejects(planFitment(connection,[p.id],()=>{throw new Error('scope');},undefined,undecided),/scope/);
        const decisions=new Map([[key,{category:'version' as const,checks:['trim' as const],year_basis:'listed' as const}]]);
        const result=await planFitment(connection,[p.id],()=>{throw new Error('scope');},undefined,decisions);
        assert.deepEqual(result.preview.items.map(v=>v.model_year),[2024]);
        await assert.rejects(applyReviewedNotes(connection,[p.id],decisions,'stale'),/changed/);
        const applied=await applyReviewedNotes(connection,[p.id],decisions,result.preview.token);
        assert.equal(applied.linked,1);
        const saved=(await connection.query('SELECT snapshot,public_text FROM fitment.changes WHERE action_id=$1',[applied.action_id])).rows;
        assert.equal(saved.length,1);
        assert.equal(saved[0].snapshot.note,car.note);
        assert.match(saved[0].public_text.uk,/Звірте комплектацію/);
        assert.doesNotMatch(saved[0].public_text.ru,/опцией/);
        await assert.rejects(applyReviewedNotes(connection,[p.id],decisions,result.preview.token),/changed/);
      } finally {
        await connection.query('ROLLBACK');
        connection.release();
      }
      await db.query("UPDATE fitment.claims SET revision=revision+1 WHERE part_id=$1 AND model='Summit'",[p.id]);
      await call(notes,{parts:[p.id],after:page.next},true);
      assert.equal((await call(notes,{parts:[p.id]})).items.length,2);
      assert.equal((await db.query('SELECT FROM fitment.part_links WHERE part_id=$1',[p.id])).rowCount,0);
      await submit(stale,true);
      const visible=async(lang:string)=>{
        const c=await pool.connect();
        try {return (await storefront(c,storeQuery.parse({part:p.id,lang})))!.card!.fitment;}
        finally {c.release();}
      };
      // Only one job is due. Neither MCP import nor reading a plan has granted approval.
      const run=history.runs.find((r:Json)=>r.block==='fitment').id;
      await db.query("UPDATE fitment.jobs SET retry_at=now()+interval '1 day' WHERE run_id<>$1",[run]);
      assert.equal((await visible('uk')).length,0);
      assert.deepEqual((await Promise.all([processFitmentJob(pool),processFitmentJob(pool)])).sort(),[false,true]);
      assert.equal((await db.query('SELECT applied FROM fitment.jobs WHERE run_id=$1',[run])).rows[0].applied,2);
      const ua=await visible('uk');
      assert.equal(ua.length,2);
      assert.ok(ua.every((r:Json)=>r.certainty==='check' && r.compatibility.includes('Двигун — ABC')));
      assert.doesNotMatch(JSON.stringify(ua),/https:|source|findings|note|needs_review|Панель|Двигатель/);
      const actions='/api/fitment/actions';
      const journal=async()=>ok(await owner.request(actions+'?part_id='+p.id)).items;
      const auto=(await journal())[0];
      assert.equal(auto.method,'codex_mcp');
      const applyBatch={selection:{parts:[p.id]},token:revised.token,command_id:randomUUID(),reason:'Проверка'};
      status(await owner.request(actions+'/apply','POST',applyBatch),409);
      applyBatch.token=(await plan()).token;
      const linked=ok(await owner.request(actions+'/apply','POST',applyBatch));
      assert.equal(linked.linked,2);
      assert.deepEqual(ok(await owner.request(actions+'/apply','POST',applyBatch)),linked);
      const ru=await visible('ru');
      assert.equal(ru.length,4);
      assert.ok(ru.some((r:Json)=>r.compatibility.includes('Сверьте модельный год')));
      assert.equal(ru.filter((r:Json)=>r.compatibility.includes('Не подходит для автомобилей с механической коробкой передач. Сверьте место установки.')).length,2);
      assert.doesNotMatch(JSON.stringify(ru),/МКПП исключена|Каталог|basis|guidance/);
      assert.doesNotMatch(JSON.stringify(ru),/Сведения каталога|источник|Только с опцией/);
      const editor=ok(await owner.request('/api/fitment/parts/'+p.id));
      assert.ok(editor.claims.some((r:Json)=>r.note.includes('Сведения каталога') && r.public_text.uk));
      await db.query(`UPDATE fitment.claims SET revision=revision+1,note='Ручное уточнение'
        WHERE part_id=$1 AND model='Rapids' AND model_year=2021`,[p.id]);
      const undo={command_id:randomUUID(),reason:'Отмена',action_id:linked.action_id};
      const restored=ok(await owner.request(actions+'/rollback','POST',undo));
      assert.equal(restored.restored_claims,1);
      assert.equal(restored.skipped,1);
      assert.deepEqual(ok(await owner.request(actions+'/rollback','POST',undo)),restored);
      assert.equal(ok(await owner.request(actions+'/rollback','POST',
        {...undo,action_id:auto.id,command_id:randomUUID()})).restored_claims,2);
      const last=await visible('ru');
      assert.equal(last.length,1);
      assert.equal(last[0]!.year_from,2021);
      assert.equal(last[0]!.compatibility,undefined);
      assert.equal((await plan()).summary.ready,0);
    } finally {
      await client.close();
      if(bridge.listening) await new Promise<void>(resolve=>bridge.close(()=>resolve()));
      await new Promise<void>(resolve=>reader.close(()=>resolve()));
      await rmdir(dir);
    }
  });
  const actions='/api/specifications/actions/';
  const planSpecs=async(selection:Json)=>ok(await owner.request(actions+'preview','POST',selection));
  const applySpecs=(selection:Json,plan:Json,command_id=randomUUID())=>owner.request(actions+'apply','POST',
    {selection,command_id,token:plan.token,reason:'Проверка партии'});
  async function researched(batch:string,exact:boolean,pair=false) {
    const p=await part(),number=p.numbers[0].number;
    const url='https://catalog.example/test';
    const source={url,source_name:'Test',original_name:'Test',findings:'42',...(exact?{brand:p.brand_name,number}:{})};
    const attribute={parameter:'Высота',unit:'мм',value:'42',source_urls:[url],basis:'Таблица размеров'};
    const attributes=pair?[attribute,{...attribute,parameter:'Длина',value:'87654'}]:[attribute];
    const run=(await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,
      status,result,finished_at,batch_id,origin,import_key,prompt_version)
      VALUES($1,$2,$3,$4,'specifications','ru',$5,$6,'completed',$7,clock_timestamp(),$8,$9,$10,$11) RETURNING id`,
      [p.id,p.brand_id,p.brand_name,number,exact?'Codex (MCP)':'gpt-5.4-mini',ownerId,
        {attributes,sources:[source]},batch,exact?'codex_mcp':'api',exact?randomBytes(32).toString('hex'):null,exact?0:4])).rows[0].id;
    const imported={id:run,part_id:p.id,brand_id:p.brand_id,brand:p.brand_name,number,started_by:ownerId};
    const c=await pool.connect();
    try {
      await recordSources(c,imported,[source]);
      assert.equal((await draftValues(c,imported,attributes)).length,attributes.length);
    } finally {c.release();}
    const v=ok(await owner.request(specs(p))).values[0];
    return {p,v,run};
  }
  async function publicSpecs(p:Json,lang='ru') {
    const c=await pool.connect();
    try {return (await storefront(c,storeQuery.parse({part:p.id,lang})))!.card!.specifications;}
    finally {c.release();}
  }
  it('publishes explicitly selected text and identification values by exact own proof in one group review',async()=>{
    const batch=randomUUID(),a=await researched(batch,true),b=await researched(batch,true),blocked=await researched(batch,true);
    const add=async(entry:typeof a,name:string,value:string,condition?:string)=>{
      const url='https://catalog.example/test';
      const attribute={parameter:name,unit:'',value,source_urls:[url],basis:'Exact catalog page',...(condition?{condition}:{})};
      await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',result->'attributes'||$2::jsonb)
        WHERE id=$1`,[entry.run,JSON.stringify([attribute])]);
      const c=await pool.connect();
      try {
        assert.deepEqual(await draftValues(c,{id:entry.run,part_id:entry.p.id,brand_id:entry.p.brand_id,
          brand:entry.p.brand_name,number:entry.p.numbers[0].number,started_by:ownerId},[attribute]),[name]);
      } finally {c.release();}
      return ok(await owner.request(specs(entry.p))).values.find((v:Json)=>v.parameter_id!==entry.v.parameter_id);
    };
    const text=await add(a,'Исполнение','Прямое'),identity=await add(b,'Производитель','Synthetic maker'),conditional=await add(blocked,'Исполнение','Особое','Только для версии X');
    const fields=[{part_id:a.p.id,parameter_id:text.parameter_id},{part_id:b.p.id,parameter_id:identity.parameter_id},
      {part_id:blocked.p.id,parameter_id:conditional.parameter_id}];
    const route='/api/specifications/workbench/review';
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(route,'POST',{fields}),403);
    const preview=ok(await owner.request(route,'POST',{fields})).plan;
    assert.deepEqual(preview.counts,{parts:3,values:2,skipped:1});
    assert.deepEqual(await publicSpecs(a.p),[]);
    const command={fields,confirmation:preview.token};
    const result=ok(await owner.request(route,'POST',command));
    assert.equal(result.published,true);
    assert.deepEqual(result.counts,preview.counts);
    assert.deepEqual(ok(await owner.request(route,'POST',command)),result);
    const aValues=ok(await owner.request(specs(a.p))).values;
    assert.equal(aValues.find((v:Json)=>v.parameter_id===a.v.parameter_id).reviewed_at,null);
    assert.ok(aValues.find((v:Json)=>v.parameter_id===text.parameter_id).reviewed_at);
    assert.equal((await publicSpecs(a.p))[0]!.value,'Прямое');
    assert.ok(ok(await owner.request(specs(b.p))).values.find((v:Json)=>v.parameter_id===identity.parameter_id).reviewed_at);
    assert.equal(ok(await owner.request(specs(blocked.p))).values.find((v:Json)=>v.parameter_id===conditional.parameter_id).reviewed_at,null);
    const rollback={kind:'rollback',target:{scope:'stage',stage_id:result.stage_id}};
    assert.equal((await planSpecs(rollback)).summary.hidden,2);
    ok(await applySpecs(rollback,await planSpecs(rollback)));
    assert.deepEqual(await publicSpecs(a.p),[]);
    await db.query(`UPDATE specs.jobs SET attempts=3,finished_at=clock_timestamp(),applied=NULL WHERE part_id=$1`,[a.p.id]);
    const retry='/api/specifications/workbench/retry';
    status(await reader.request(retry,'POST',{}),403);
    assert.equal(ok(await owner.request(retry,'POST',{})).queued,1);
    assert.equal(ok(await owner.request(retry,'POST',{})).queued,0);
    assert.deepEqual((await db.query('SELECT attempts,finished_at FROM specs.jobs WHERE part_id=$1',[a.p.id])).rows,
      [{attempts:0,finished_at:null}]);
  });
  it('merges duplicate technical parameters only after value conflicts are resolved and keeps original revisions',async()=>{
    const suffix=randomUUID(),parameterPath='/api/specifications/parameters',mergePath='/api/specifications/directory/merge';
    const create=async(label:string,options:string[],common=false)=>ok(await owner.request(parameterPath,'POST',{
      name:label+' '+suffix,kind:'choice',options,common,
    })).parameter;
    const source=await create('Merge original',['A','B'],true),target=await create('Merge destination',['A','C']);
    const first=await part(),equal=await part(),conflict=await part(),cleared=await part();
    const ai=await researched(randomUUID(),true);
    const only=ok(await owner.request(tax+'/types','POST',{name:'Merge source '+suffix,category_ids:[],parameter_ids:[source.id]})).type;
    const shared=ok(await owner.request(tax+'/types','POST',{name:'Merge both '+suffix,category_ids:[],parameter_ids:[source.id,target.id]})).type;
    await db.query(`UPDATE specs.type_parameters SET sort_order=CASE WHEN type_id=$1 THEN 17 ELSE 21 END WHERE parameter_id=$2`,[only.id,source.id]);
    await db.query('UPDATE specs.type_parameters SET sort_order=3 WHERE type_id=$1 AND parameter_id=$2',[shared.id,target.id]);
    const label='Previously mapped '+suffix;
    await db.query(`INSERT INTO specs.type_terms(command_id,type_id,label,term_key,parameter_id,revision,actor_id,reason,request,result)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,1,$5,'Merge fixture','{}','{}')`,[only.id,label,label.toLowerCase(),source.id,ownerId]);
    const saveValue=async(p:Json,parameter_id:string,value:string,extra:Json={})=>
      ok(await owner.request(specs(p),'PUT',{...newValue(p),parameter_id,value,...extra}));
    const firstEvidence=await confirmed(first),equalEvidence=await confirmed(equal);
    const firstBefore=(await saveValue(first,source.id,'B',{sources:[{id:firstEvidence.id,revision:firstEvidence.revision}],finish:true})).values[0];
    await saveValue(equal,source.id,'A',{sources:[{id:equalEvidence.id,revision:equalEvidence.revision}],finish:true});
    await saveValue(equal,target.id,'A');
    const equalTarget=ok(await owner.request(specs(equal))).values.find((v:Json)=>v.parameter_id===target.id);
    await saveValue(conflict,source.id,'B');
    await saveValue(conflict,target.id,'C');
    await saveValue(cleared,source.id,'A');
    await saveValue(cleared,source.id,'',{revision:'1',state:'unknown'});
    const claim={parameter:source.name,unit:'',value:'A',source_urls:['https://catalog.example/test'],basis:'Каталог'};
    await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',result->'attributes'||$2::jsonb) WHERE id=$1`,
      [ai.run,JSON.stringify([claim])]);
    const c=await pool.connect();
    try {
      const imported={id:ai.run,part_id:ai.p.id,brand_id:ai.p.brand_id,brand:ai.p.brand_name,number:ai.p.numbers[0].number,started_by:ownerId};
      assert.deepEqual(await draftValues(c,imported,[claim]),[source.name]);
    } finally {c.release();}
    const stage={kind:'stage',parts:[ai.p.id]},stageBefore=await planSpecs(stage);
    assert.ok(stageBefore.items.some((item:Json)=>item.parameter_id===source.id && !item.skip));
    const body={source_id:source.id,target_id:target.id};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(mergePath,'POST',body),403);
    status(await owner.request(mergePath,'POST',body,{csrf:false}),403);
    status(await owner.request(mergePath,'POST',{...body,target_id:source.id}),400);
    const wrong=ok(await owner.request(parameterPath,'POST',{name:'Different format '+suffix,kind:'number',unit:'мм'})).parameter;
    status(await owner.request(mergePath,'POST',{...body,target_id:wrong.id}),400);
    const identity=ok(await owner.request(specs(first))).parameters.find((p:Json)=>p.name==='Производитель');
    status(await owner.request(mergePath,'POST',{...body,source_id:identity.id}),400);

    const previewMerge=async()=>ok(await owner.request(mergePath,'POST',body)).plan;
    const blocked=await previewMerge();
    assert.deepEqual(blocked.counts,{source_values:5,target_values:2,copy_values:3,matching_values:1,conflicts:1,
      source_types:2,target_types:1,added_types:1,source_confirmed_target_unconfirmed:1});
    assert.equal(blocked.conflicts[0].part_id,conflict.id);
    assert.equal(blocked.conflicts[0].brand,conflict.brand_name);
    assert.equal(blocked.conflicts[0].number,conflict.numbers[0].number);
    assert.equal(blocked.conflicts[0].source.value,'B');
    assert.equal(blocked.conflicts[0].target.value,'C');
    status(await owner.request(mergePath,'POST',{...body,confirmation:blocked.token}),409);
    assert.equal((await db.query('SELECT FROM specs.parameter_merges WHERE source_id=$1',[source.id])).rowCount,0);
    await saveValue(conflict,source.id,'A',{revision:'1'});
    await saveValue(conflict,target.id,'A',{revision:'1'});
    status(await owner.request(mergePath,'POST',{...body,confirmation:blocked.token}),409);
    const ready=await previewMerge();
    assert.equal(ready.counts.conflicts,0);
    assert.deepEqual(ready.options,['A','C','B']);
    assert.equal(ready.common,true);
    const oldHistory=ok(await owner.request(specs(first)+'/history/'+source.id)).versions;
    const merged=ok(await owner.request(mergePath,'POST',{...body,confirmation:ready.token}));
    assert.equal(merged.merged,true);
    assert.deepEqual(ok(await owner.request(specs(first)+'/history/'+source.id)).versions,oldHistory);
    const after=ok(await owner.request(specs(first))),copied=after.values.find((v:Json)=>v.parameter_id===target.id);
    assert.ok(!after.values.some((v:Json)=>v.parameter_id===source.id));
    assert.ok(!after.parameters.some((p:Json)=>p.id===source.id));
    assert.ok(after.parameters.find((p:Json)=>p.id===target.id).global_aliases.includes(source.name));
    assert.equal(copied.value,firstBefore.value);
    assert.equal(copied.reviewed_at,firstBefore.reviewed_at);
    assert.equal(copied.reviewed_by,firstBefore.reviewed_by);
    assert.deepEqual(copied.sources,firstBefore.sources);
    assert.deepEqual((await publicSpecs(first)).find((v:Json)=>v.name===target.name)?.value,'B');
    assert.ok(!(await publicSpecs(first)).some((v:Json)=>v.name===source.name));
    assert.deepEqual(ok(await owner.request(specs(equal))).values.find((v:Json)=>v.parameter_id===target.id),equalTarget);
    assert.equal(ok(await owner.request(specs(cleared))).values.find((v:Json)=>v.parameter_id===target.id).state,'unknown');
    const copiedDraft=ok(await owner.request(specs(ai.p))).values.find((v:Json)=>v.parameter_id===target.id);
    assert.equal(copiedDraft.reviewed_at,null);
    assert.equal((await db.query('SELECT run_id FROM specs.part_values WHERE part_id=$1 AND parameter_id=$2',[ai.p.id,target.id])).rows[0].run_id,null);
    status(await applySpecs(stage,stageBefore),409);
    const oldRun=await planSpecs({kind:'rollback',target:{scope:'run',run_id:ai.run}});
    assert.ok(!oldRun.items.some((v:Json)=>[source.id,target.id].includes(v.parameter_id)));
    const original=(await db.query('SELECT merged_into FROM specs.parameters WHERE id=$1',[source.id])).rows[0];
    assert.equal(original.merged_into,target.id);
    const links=(await db.query(`SELECT type_id,sort_order FROM specs.type_parameters WHERE parameter_id=$1 ORDER BY sort_order`,[target.id])).rows;
    assert.deepEqual(links,[{type_id:shared.id,sort_order:3},{type_id:only.id,sort_order:17}]);
    assert.equal((await db.query('SELECT FROM specs.type_parameters WHERE parameter_id=$1',[source.id])).rowCount,0);
    assert.equal((await db.query('SELECT parameter_id FROM specs.current_terms WHERE type_id=$1',[only.id])).rows[0].parameter_id,target.id);
    const provenance=(await db.query(`SELECT copied,source_revision,target_revision FROM specs.parameter_merge_items
      WHERE merge_id=$1 AND part_id=$2`,[merged.merge_id,first.id])).rows[0];
    assert.deepEqual(provenance,{copied:true,source_revision:firstBefore.revision,target_revision:copied.revision});
    assert.equal((await db.query('SELECT FROM specs.parameter_merge_items WHERE merge_id=$1',[merged.merge_id])).rowCount,5);
    await assert.rejects(pool.query('DELETE FROM specs.parameter_merge_items WHERE false'),{code:'42501'});
    await assert.rejects(pool.query('UPDATE specs.part_values SET revision=revision+1 WHERE part_id=$1 AND parameter_id=$2',[first.id,source.id]),{constraint:'active_parameter'});
    status(await owner.request(parameterPath,'POST',{name:source.name,kind:'choice',options:['A','B']}),409);

    const destination=await create('Merge final',['A','C','B']);
    const chainedBody={source_id:target.id,target_id:destination.id};
    const chained=ok(await owner.request(mergePath,'POST',chainedBody)).plan;
    ok(await owner.request(mergePath,'POST',{...chainedBody,confirmation:chained.token}));
    assert.equal((await db.query('SELECT merged_into FROM specs.parameters WHERE id=$1',[source.id])).rows[0].merged_into,destination.id);
    assert.equal((await db.query('SELECT parameter_id FROM specs.current_terms WHERE type_id=$1',[only.id])).rows[0].parameter_id,destination.id);
    assert.deepEqual(new Set(ok(await owner.request(specs(first))).parameters.find((p:Json)=>p.id===destination.id).global_aliases),
      new Set([source.name,target.name]));
    assert.equal(ok(await owner.request(specs(first))).values.find((v:Json)=>v.parameter_id===destination.id).reviewed_at,firstBefore.reviewed_at);
  });
  it('keeps mixed decisions private until a manager publishes the rechecked selection and withdraws only unchanged values',async()=>{
    const batch=randomUUID(),a=await researched(batch,true),b=await researched(batch,false),other=await researched(batch,true);
    const stage={kind:'stage',parts:[a.p.id,b.p.id,other.p.id]};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(actions+'preview','POST',stage),403);
    status(await owner.request(actions+'preview','POST',stage,{csrf:false}),403);
    status(await owner.request(actions+'preview','POST',{...stage,parts:[a.p.id,a.p.id]}),400);
    const first=await planSpecs(stage);
    assert.deepEqual(first.summary,{parts:3,changed:3,skipped:0,exact:2,legacy:1,shown:0,hidden:0});
    const key=randomUUID();
    const times=await Promise.all([applySpecs(stage,first,key),applySpecs(stage,first,key)]);
    assert.deepEqual(ok(times[0]!),ok(times[1]!));
    assert.equal((await planSpecs(stage)).summary.changed,0);
    status(await applySpecs(stage,first),409);
    assert.deepEqual(await publicSpecs(a.p),[]);
    assert.deepEqual(await publicSpecs(b.p,'uk'),[]);
    const publish={kind:'publish',stage_id:key};
    const before=await planSpecs(publish);
    assert.equal(before.summary.shown,3);
    status(await applySpecs(publish,before,key),409);
    const manual=(item:typeof a,revision:string,value:string)=>owner.request(specs(item.p),'PUT',{
      ...basis(item.p),revision,parameter_id:item.v.parameter_id,state:'known',value,sources:item.v.sources,finish:true});
    ok(await manual(other,'1','44'));
    status(await applySpecs(publish,before),409);
    assert.deepEqual(await publicSpecs(a.p),[]);
    const reviewed=await planSpecs(publish);
    assert.equal(reviewed.summary.shown,2);
    assert.equal(reviewed.summary.skipped,1);
    const released=ok(await applySpecs(publish,reviewed));
    assert.equal(released.summary.legacy,1);
    const log=ok(await owner.request(specs(b.p)+'/history/'+b.v.parameter_id));
    assert.equal(log.versions[0].operations[0].kind,'publish');
    assert.equal(log.versions[1].operations[0].kind,'stage');
    assert.equal(log.versions[1].operations[0].evidence_level,'legacy');
    assert.equal(log.versions[1].operations[0].id,key);
    assert.equal(ok(await owner.request(actions+'stages')).stages[0].id,key);
    assert.equal((await publicSpecs(a.p))[0]!.value,'42');
    assert.equal((await publicSpecs(b.p,'uk'))[0]!.value,'42');
    assert.equal((await planSpecs(publish)).summary.changed,0);
    ok(await manual(a,'2','42'));
    const rollback={kind:'rollback',target:{scope:'stage',stage_id:key}};
    const plan=await planSpecs(rollback);
    assert.equal(plan.summary.hidden,1);
    assert.equal(plan.summary.skipped,2);
    const cmd=randomUUID();
    const result=ok(await applySpecs(rollback,plan,cmd));
    assert.deepEqual(ok(await applySpecs(rollback,plan,cmd)),result);
    assert.deepEqual(await publicSpecs(b.p),[]);
    assert.equal((await publicSpecs(a.p))[0]!.value,'42');
    assert.equal(ok(await owner.request(specs(other.p))).values[0].value,'44');
    assert.equal(ok(await owner.request(specs(b.p))).values[0].value,'42');
    assert.equal((await planSpecs(rollback)).summary.changed,0);
  });

  it('rechecks sources, restores only safe drafts, and rolls back a failed audit atomically',async()=>{
    const {p,v}=await researched(randomUUID(),true);
    const stage={kind:'stage',parts:[p.id]};
    const staged=ok(await applySpecs(stage,await planSpecs(stage)));
    const publish={kind:'publish',stage_id:staged.command_id};
    const planned=await planSpecs(publish);
    await db.query('REVOKE INSERT ON staff.audit_events FROM partsmarket_app');
    try { status(await applySpecs(publish,planned),500); }
    finally {await db.query('GRANT INSERT ON staff.audit_events TO partsmarket_app');}
    assert.equal((await planSpecs(publish)).summary.shown,1);
    ok(await applySpecs(publish,planned));
    const field={part_id:p.id,parameter_id:v.parameter_id};
    const revoke={kind:'revoke',...field};
    const withdrawal=await planSpecs(revoke);
    assert.equal(withdrawal.summary.hidden,1);
    ok(await applySpecs(revoke,withdrawal));
    assert.deepEqual(await publicSpecs(p),[]);
    ok(await owner.request(specs(p),'PUT',{...basis(p),parameter_id:v.parameter_id,
      revision:'3',value:'',state:'unknown',sources:[],finish:false}));
    const restore={kind:'restore',...field,revision:'2'};
    ok(await applySpecs(restore,await planSpecs(restore)));
    const restored=ok(await owner.request(specs(p))).values[0];
    assert.equal(restored.value,'42');
    assert.equal(restored.revision,'5');
    assert.equal(restored.reviewed_at,null);
    assert.deepEqual(restored.sources,v.sources);
    const ref=v.sources[0];
    const earlier=await planSpecs(restore);
    ok(await owner.request(contentPath(p)+'/sources/'+ref.id+'/review','POST',
      {...basis(p),revision:ref.revision,decision:'rejected',review_note:'Исправление'}));
    status(await applySpecs(restore,earlier),409);
    assert.equal((await planSpecs(restore)).items[0].skip,'stale_version');
    assert.deepEqual(await publicSpecs(p),[]);
  });

  it('limits rollback to the specified block, run or batch and never clears later manual drafts',async()=>{
    const batch=randomUUID(),a=await researched(batch,true),b=await researched(batch,false),c=await researched(batch,true);
    const extra=await researched(batch,false);
    ok(await owner.request(specs(extra.p),'PUT',{...basis(extra.p),parameter_id:extra.v.parameter_id,
      revision:'1',value:'48',state:'known',sources:extra.v.sources,finish:false}));
    for(const [target,item] of [[{scope:'block',part_id:a.p.id},a],[{scope:'run',run_id:b.run},b],
      [{scope:'batch',batch_id:batch},c]] as const) {
      const undo={kind:'rollback',target};
      const plan=await planSpecs(undo);
      assert.equal(plan.summary.changed,1);
      ok(await applySpecs(undo,plan));
      const v=ok(await owner.request(specs(item.p))).values[0];
      assert.equal(v.state,'unknown');
      assert.deepEqual(v.sources,[]);
    }
    assert.equal(ok(await owner.request(specs(extra.p))).values[0].value,'48');
  });

  it('prevents publication after a source decision and limits a single rollback to one field',async()=>{
    const {p,v}=await researched(randomUUID(),true,true);
    const stage={kind:'stage',parts:[p.id]};
    const prepared=ok(await applySpecs(stage,await planSpecs(stage)));
    const publish={kind:'publish',stage_id:prepared.command_id};
    const before=await planSpecs(publish);
    const source=v.sources[0];
    ok(await owner.request(contentPath(p)+'/sources/'+source.id+'/review','POST',
      {...basis(p),revision:source.revision,decision:'rejected',review_note:'Другой номер'}));
    status(await applySpecs(publish,before),409);
    const check=await planSpecs(publish);
    assert.equal(check.summary.changed,0);
    assert.equal(check.summary.skipped,2);
    assert.deepEqual(await publicSpecs(p),[]);
    const single={kind:'rollback',target:{scope:'value',part_id:p.id,parameter_id:v.parameter_id}};
    const field=await planSpecs(single);
    assert.equal(field.summary.changed,1);
    ok(await applySpecs(single,field));
    const values=ok(await owner.request(specs(p))).values;
    assert.equal(values.find((i:Json)=>i.parameter_id===v.parameter_id).state,'unknown');
    assert.equal(values.find((i:Json)=>i.parameter_id!==v.parameter_id).state,'known');
  });

  it('rechecks 100 synthetic values across 68 parts without leaking staged facts into public filters',async()=>{
    const batch=randomUUID(),parts:string[]=[];
    for(let i=0;i<68;i++) {
      const {p}=await researched(batch,i<66,i<31 || i===66);
      parts.push(p.id);
    }
    const filter=async()=>{
      const c=await pool.connect();
      try {
        const q=storeQuery.parse({lang:'ru',spec:JSON.stringify(['Длина','87654','мм'])});
        return (await storefront(c,q))!.total;
      } finally {c.release();}
    };
    const stage={kind:'stage',parts};
    const first=await planSpecs(stage);
    assert.deepEqual(first.summary,{parts:68,changed:100,skipped:0,exact:97,legacy:3,shown:0,hidden:0});
    const stored=ok(await applySpecs(stage,first));
    const publish={kind:'publish',stage_id:stored.command_id};
    const plan=await planSpecs(publish);
    assert.equal(plan.summary.shown,100);
    assert.equal(await filter(),0);
    ok(await applySpecs(publish,plan));
    assert.equal(await filter(),32);
    const rollback={kind:'rollback',target:{scope:'batch',batch_id:batch}};
    const undo=await planSpecs(rollback);
    assert.equal(undo.summary.hidden,100);
    ok(await applySpecs(rollback,undo));
    assert.equal(await filter(),0);
  });
  it('groups terms without a dictionary, rematches earlier rows across batches of a confirmed type and withdraws the mapping',async()=>{
    const endpoint='/api/specifications/terms';
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const type=ok(await owner.request(tax+'/types','POST',{name:'Type '+randomUUID(),description:'',category_ids:[]})).type;
    const other=ok(await owner.request(tax+'/types','POST',{name:'Other '+randomUUID(),description:'',category_ids:[]})).type;
    const shared=await category('Shared '+randomUUID());
    const first=await researched(randomUUID(),false),second=await researched(randomUUID(),true);
    const third=await researched(randomUUID(),true),untyped=await researched(randomUUID(),true),outside=await researched(randomUUID(),false);
    const path=(item:typeof first)=>specs(item.p)+'/assessment';
    const label='Габарит по высоте';
    const parts=[first,second,third,untyped,outside];
    for(const [i,item] of parts.entries()) {
      const attribute={parameter:i===1?'ГАБАРИТ  по высоте':label,unit:i===1?'см':'мм',value:String(42+i),
        source_urls:['https://catalog.example/test'],basis:'Размер'};
      await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',
        result->'attributes'||$1::jsonb) WHERE id=$2`,[JSON.stringify([attribute]),item.run]);
    }
    const group=async()=>ok(await reader.request(endpoint,'POST',{parts:parts.slice(0,4).map(i=>i.p.id)})).groups;
    const unclassified=await group();
    assert.equal(unclassified[0].count,3);
    assert.equal(unclassified[0].type_id,null);
    assert.equal(unclassified[0].parameter_id,null);
    assert.equal(unclassified[0].unit,'мм');
    assert.equal(unclassified[1].unit,'см');
    for(const item of parts) ok(await classify(item.p,'0',item===untyped?null:item===third?other.id:type.id,[shared.id],shared.id));
    const change={type_id:type.id,label,parameter_id:first.v.parameter_id};
    status(await reader.request(endpoint+'/preview','POST',change),403);
    status(await owner.request(endpoint+'/preview','POST',{...change,label:'Высота'}),409);
    const before=ok(await owner.request(endpoint+'/preview','POST',change));
    assert.equal(before.summary.matching,3);
    const input={...change,command_id:randomUUID(),reason:'Измерение высоты',token:before.token};
    status(await owner.request(endpoint+'/apply','POST',input,{csrf:false}),403);
    const saved=ok(await owner.request(endpoint+'/apply','POST',input));
    assert.deepEqual(ok(await owner.request(endpoint+'/apply','POST',input)),saved);
    assert.equal(saved.revision,'1');
    const assess=async(item:typeof first)=>ok(await owner.request(path(item))).assessment.items;
    assert.equal((await assess(first)).length,1);
    assert.equal((await assess(first))[0].claims[1].original_parameter,label);
    assert.ok((await assess(second))[0].reasons.includes('unit'));
    assert.ok((await assess(outside))[0].reasons.includes('conflict'));
    assert.equal((await assess(untyped))[1].parameter_id,null);
    assert.equal((await assess(third))[1].parameter_id,null);
    const rematched=await group();
    assert.equal(rematched.filter((g:Json)=>g.parameter_id===first.v.parameter_id).length,2);
    const width=ok(await owner.request(specs(first.p))).parameters.find((p:Json)=>p.name==='Ширина');
    const reassign={...change,parameter_id:width.id};
    const previewRule=ok(await owner.request(endpoint+'/preview','POST',reassign));
    ok(await owner.request(endpoint+'/apply','POST',{...reassign,command_id:randomUUID(),
      token:previewRule.token,reason:'Другое определение'}));
    const oldRows=await assess(outside);
    assert.equal(oldRows[1].parameter_id,width.id);
    assert.equal(oldRows[1].claims[0].value,'46');
    assert.equal((await assess(first))[1].claims[0].value,'42');
    assert.ok(oldRows[1].reasons.includes('no_draft'));
    assert.equal(oldRows[1].would_enter_storefront,false);
    const undo={...change,parameter_id:null};
    const previewUndo=async()=>ok(await owner.request(endpoint+'/preview','POST',undo));
    const pending={...undo,reason:'Пересмотреть',command_id:randomUUID(),token:(await previewUndo()).token};
    ok(await classify(untyped.p,'1',type.id,[shared.id],shared.id));
    assert.equal((await assess(untyped))[1].parameter_id,width.id);
    status(await owner.request(endpoint+'/apply','POST',pending),409);
    const next=await previewUndo();
    assert.equal(next.summary.matching,4);
    ok(await owner.request(endpoint+'/apply','POST',{...pending,token:next.token}));
    assert.equal((await assess(first))[1].parameter_id,null);
    assert.deepEqual(ok(await owner.request(specs(first.p))).values,[first.v]);
    assert.deepEqual(await publicSpecs(first.p),[]);
  });
  it('shares only batch field spellings and defines a parameter without creating facts',async()=>{
    const batch=randomUUID(),a=await researched(batch,true),b=await researched(batch,false),foreign=await researched(batch,true);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Type '+randomUUID(),description:'',category_ids:[]})).type;
    for(const item of [a,b]) ok(await classify(item.p,'0',type.id,[]));
    const name='Высота борта',url='https://catalog.example/test';
    const claim={parameter:name,unit:'мм',value:'99887',basis:'internal',source_urls:[url]};
    for(const x of [a,foreign]) await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',
      result->'attributes'||$1::jsonb) WHERE id=$2`,[JSON.stringify([{...claim,parameter:x===a?name:'Чужой тип'},
      {...claim,parameter:'код 10023'}, {...claim,unit:'https://bad'}]),x.run]);
    const hints=async()=>{
      const parameters=await vocabulary(pool,b.p.id);
      return searchVocabulary(parameters,await batchHints(pool,{id:b.run,part_id:b.p.id,batch_id:batch},parameters));
    };
    assert.deepEqual((await hints()).draft_fields,[{name,unit:'мм'}]);
    const path='/api/specifications/parameters',definition={name:'Высота кромки',kind:'number',unit:'мм'};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(path,'POST',definition),403);
    status(await owner.request(path,'POST',{...definition,kind:'text'}),400);
    const param=ok(await owner.request(path,'POST',definition)).parameter;
    status(await owner.request(path,'POST',definition),409);
    const change={type_id:type.id,label:name,parameter_id:param.id},terms='/api/specifications/terms/';
    const {token}=ok(await owner.request(terms+'preview','POST',change));
    ok(await owner.request(terms+'apply','POST',{...change,command_id:randomUUID(),token,reason:'Название'}));
    status(await owner.request(path,'POST',{...definition,name}),409);
    const rework=ok(await reader.request('/api/specifications/rework','POST',{type_id:type.id}));
    assert.equal(rework.items.length,0);
    assert.equal(rework.suggestions.find((s:Json)=>s.id===param.id).mapped,true);
    const after=await hints();
    assert.equal(after.draft_fields,undefined);
    assert.deepEqual(after.fields.find(p=>p.name===param.name)?.aliases,[name]);
    assert.equal((await vocabulary(pool,foreign.p.id)).find(p=>p.id===param.id)?.aliases,undefined);
    assert.deepEqual(ok(await owner.request(specs(a.p))).values,[a.v]);
    assert.deepEqual(ok(await owner.request(specs(b.p))).values,[b.v]);
  });
  it('adds selected rework suggestions to the type set without changing existing values',async()=>{
    const batch=randomUUID(),a=await researched(batch,true,true),b=await researched(batch,true);
    const parameters=ok(await owner.request(specs(a.p))).parameters;
    const field=(name:string)=>parameters.find((p:Json)=>p.name===name).id;
    const width=field('Ширина'),height=field('Высота'),length=field('Длина');
    const root=await category('Rework suggestion root'),leaf=await category('Rework suggestion leaf',root.id);
    const type=ok(await owner.request(tax+'/types','POST',{name:'Add suggestions '+randomUUID(),description:'Keep this',
      category_ids:[root.id,leaf.id],category_rule_joint:true,parameter_ids:[width]})).type;
    for(const item of [a,b]) ok(await classify(item.p,'0',type.id,[]));
    const values=async()=>Promise.all([a,b].map(async item=>ok(await owner.request(specs(item.p))).values));
    const initial=await values(),read=async()=>ok(await owner.request('/api/specifications/rework','POST',{type_id:type.id}));
    const current=async()=>ok(await owner.request(tax)).types.find((t:Json)=>t.id===type.id);
    const before=await current();
    assert.deepEqual(new Set((await read()).suggestions.map((s:Json)=>s.id)),new Set([height,length]));
    const path='/api/specifications/rework/type-parameters',body={type_id:type.id,parameter_ids:[height,length]};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(path,'POST',body),403);
    status(await owner.request(path,'POST',body,{csrf:false}),403);
    status(await owner.request(path,'POST',{...body,parameter_ids:[height,randomUUID()]}),400);
    status(await owner.request(path,'POST',{...body,parameter_ids:[height,field('Производитель')]}),400);
    assert.deepEqual(await current(),before);
    assert.deepEqual(ok(await owner.request(path,'POST',body)),{added:2});
    const updated=await current();
    assert.deepEqual(new Set(updated.parameter_ids),new Set([width,height,length]));
    assert.deepEqual({...updated,parameter_ids:before.parameter_ids,revision:before.revision},before);
    assert.equal(BigInt(updated.revision),BigInt(before.revision)+1n);
    assert.deepEqual(await values(),initial);
    const report=await read();
    assert.deepEqual(report.suggestions,[]);
    assert.deepEqual(new Set(report.items.find((p:Json)=>p.id===a.p.id).gaps.map((g:Json)=>g.parameter_id)),new Set([width]));
    assert.deepEqual(new Set(report.items.find((p:Json)=>p.id===b.p.id).gaps.map((g:Json)=>g.parameter_id)),new Set([width,length]));
    assert.deepEqual(ok(await owner.request(path,'POST',body)),{added:0});
    assert.deepEqual(await current(),updated);
    status(await owner.request(tax+'/types/'+type.id,'PUT',{name:type.name,description:type.description,
      category_ids:type.category_ids,parameter_ids:[],revision:before.revision}),409);
  });
  it('uses the global characteristic order and per-type override on public cards',async()=>{
    const {p,v}=await researched(randomUUID(),true);
    const {rows:parameters}=await db.query(`INSERT INTO specs.parameters(name,kind,unit,sort_order)
      VALUES('Order test A','number','мм',5),('Order test B','number','мм',10) RETURNING id,name`);
    const [a,b]=parameters;
    const type=ok(await owner.request(tax+'/types','POST',{name:'Characteristic order '+randomUUID(),
      category_ids:[],parameter_ids:parameters.map(row=>row.id)})).type;
    ok(await classify(p,'0',type.id,[]));
    for(const parameter of parameters) ok(await owner.request(specs(p),'PUT',{...newValue(p),
      parameter_id:parameter.id,value:'12.5',sources:v.sources,finish:true}));
    assert.deepEqual((await publicSpecs(p)).map((row:Json)=>row.name),[a.name,b.name]);
    await db.query('UPDATE specs.type_parameters SET sort_order=1 WHERE type_id=$1 AND parameter_id=$2',[type.id,b.id]);
    assert.deepEqual((await publicSpecs(p)).map((row:Json)=>row.name),[b.name,a.name]);
    assert.deepEqual((await preview(p)).card.specifications.map((row:Json)=>row.name),[b.name,a.name]);
    const ordered=ok(await owner.request(specs(p))).parameters.filter((row:Json)=>parameters.some(p=>p.id===row.id));
    assert.deepEqual(ordered.map((row:Json)=>row.name),[b.name,a.name]);
  });
  it('lists only approved type gaps and rematches exact own evidence with reversible drafts',async()=>{
    const batch=randomUUID(),a=await researched(batch,true),b=await researched(batch,true),
      empty=await researched(batch,true),changed=await researched(batch,true),legacy=await researched(batch,false),
      rejected=await researched(batch,true),other=await researched(batch,true),conflict=await researched(batch,true);
    const fields=ok(await owner.request(specs(a.p))).parameters;
    const width=fields.find((p:Json)=>p.name==='Ширина').id;
    const type=ok(await owner.request(tax+'/types','POST',{name:'Rework '+randomUUID(),category_ids:[],parameter_ids:[width]})).type;
    const label='Ширина корпуса',terms='/api/specifications/terms/',items=[a,b,empty,changed,legacy,rejected,conflict];
    for(const [i,x] of items.entries()) {
      ok(await classify(x.p,'0',type.id,[]));
      if(x===empty) continue;
      const attr={parameter:label,value:String(21+i),unit:'мм',source_urls:['https://catalog.example/test'],basis:'Размер'};
      await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',
        result->'attributes'||$1::jsonb) WHERE id=$2`,[JSON.stringify(x===conflict?[attr,{...attr,value:'55'}]:[attr]),x.run]);
    }
    const untouched=await part();
    ok(await classify(untouched,'0',type.id,[]));
    await db.query('UPDATE enrichment.runs SET dismissed_at=now(),dismissed_by=$1 WHERE id=$2',[ownerId,rejected.run]);
    const change={type_id:type.id,label,parameter_id:width};
    const {token}=ok(await owner.request(terms+'preview','POST',change));
    ok(await owner.request(terms+'apply','POST',{...change,command_id:randomUUID(),token,reason:'Размер корпуса'}));
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    const read=async(extra:Json={})=>ok(await reader.request('/api/specifications/rework','POST',{type_id:type.id,...extra}));
    const summary=async()=>ok(await reader.request('/api/specifications/rework/types')).types.find((t:Json)=>t.id===type.id);
    assert.deepEqual(await summary(),{id:type.id,name:type.name,processed:7,incomplete:7,suggestions:1});
    const first=await read();
    assert.deepEqual(first.counts,{research:1,saved:3,review:2,protected:1});
    assert.deepEqual(first.suggestions.map((s:Json)=>s.name),['Высота']);
    assert.deepEqual(first.fields.map((f:Json)=>f.name),['Ширина']);
    const filtered=await read({parameter_ids:[a.v.parameter_id]});
    assert.equal(filtered.items.length,0);
    assert.equal(filtered.fields.length,0);
    assert.deepEqual(filtered.available_fields.map((f:Json)=>f.id),[width]);
    assert.deepEqual((await read({parts:[empty.p.id,other.p.id]})).items[0].gaps,[{parameter_id:width,state:'research'}]);
    const paged=[];
    let after;
    do {
      const result=await read({limit:1,after});
      after=result.next;
      paged.push(...result.items);
    } while(after);
    assert.deepEqual(paged,first.items);
    const selection={kind:'rematch',type_id:type.id,parts:items.map(i=>i.p.id),parameter_ids:[width]};
    const plan=await planSpecs(selection);
    assert.equal(plan.summary.changed,3);
    assert.equal(plan.summary.shown,0);
    const source=ok(await owner.request(specs(changed.p))).sources[0];
    ok(await owner.request(contentPath(changed.p)+'/sources/'+source.id+'/review','POST',
      {...basis(changed.p),revision:source.revision,decision:'accepted',review_note:'Changed'}));
    status(await applySpecs(selection,plan),409);
    // Reuse a URL from a previous run. A fresh observation at that URL
    // cannot borrow the older page's revision if its contents changed.
    const repeat=await db.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by,
      status,result,finished_at,batch_id,origin,import_key,prompt_version)
      SELECT part_id,brand_id,brand,number,block,language,model,started_by,status,
        jsonb_set(result,'{sources,0,findings}','"Changed observation"'),clock_timestamp(),batch_id,origin,$2,prompt_version
      FROM enrichment.runs WHERE id=$1 RETURNING id`,[b.run,randomBytes(32).toString('hex')]);
    assert.equal((await planSpecs(selection)).summary.changed,1);
    await db.query('UPDATE enrichment.runs SET result=(SELECT result FROM enrichment.runs WHERE id=$1) WHERE id=$2',
      [b.run,repeat.rows[0].id]);
    b.run=repeat.rows[0].id;
    const next=await planSpecs(selection),id=randomUUID();
    assert.equal(next.summary.changed,2);
    const saved=ok(await applySpecs(selection,next,id));
    assert.deepEqual(ok(await applySpecs(selection,next,id)),saved);
    assert.equal((await planSpecs(selection)).summary.changed,0);
    for(const [i,x] of items.entries()) {
      const values=ok(await owner.request(specs(x.p))).values;
      const value=values.find((v:Json)=>v.parameter_id===width);
      if(i>1) {assert.equal(value,undefined);continue;}
      assert.equal(value.value,String(21+i));
      assert.equal(value.reviewed_at,null);
      assert.deepEqual(value.sources,x.v.sources);
      const log=ok(await owner.request(specs(x.p)+'/history/'+width)).versions[0];
      assert.equal(log.operations[0].kind,'rematch');
      assert.equal(log.run_id,x.run);
      assert.deepEqual(await publicSpecs(x.p),[]);
    }
    ok(await owner.request(specs(a.p),'PUT',{...newValue(a.p),revision:'1',parameter_id:width,value:'35'}));
    const undo={kind:'rollback',target:{scope:'rematch',rematch_id:id}};
    const back=await planSpecs(undo);
    assert.equal(back.summary.changed,1);
    ok(await applySpecs(undo,back));
    assert.equal((await read({parts:[a.p.id,b.p.id]})).items.length,0);
    assert.equal(ok(await owner.request(specs(a.p))).values.find((v:Json)=>v.parameter_id===width).value,'35');
    assert.equal(ok(await owner.request(specs(b.p))).values.find((v:Json)=>v.parameter_id===width).state,'unknown');
    assert.equal((await planSpecs(selection)).summary.changed,0);
    ok(await owner.request(specs(empty.p),'PUT',{...newValue(empty.p),parameter_id:width,state:'na',value:''}));
    assert.equal((await read({parts:[empty.p.id]})).items.length,0);
    assert.equal((await summary()).incomplete,4);
  });
  it('shows unsaved conflicts and excludes a selected field from the entire approval lifecycle',async()=>{
    const {p,run}=await researched(randomUUID(),true,true);
    const empty=await part();
    const url='https://catalog.example/test';
    const width={parameter:'Ширина',unit:'мм',value:'42',source_urls:[url],basis:'Таблица'};
    const proposals=[width,{...width,value:'43'},{...width,parameter:'Ширина крепёжного ушка'}];
    await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',
      result->'attributes'||$1::jsonb) WHERE id=$2`,[JSON.stringify(proposals),run]);
    const stage={kind:'stage',parts:[p.id,empty.id]};
    const first=await planSpecs(stage);
    assert.equal(first.summary.changed,2);
    const unsaved=first.extra.find((r:Json)=>r.name===width.parameter);
    assert.ok(unsaved.reasons.includes('conflict'));
    assert.deepEqual(unsaved.claims.map((r:Json)=>r.value),['42','43']);
    assert.equal(unsaved.sources[0].url,url);
    assert.ok(first.extra.some((r:Json)=>r.status==='no_research' && r.part_id===empty.id));
    assert.ok(first.extra.some((r:Json)=>r.reasons?.includes('unknown_parameter')));
    const excluded={part_id:p.id,parameter_id:first.items.find((r:Json)=>r.name==='Длина').parameter_id};
    const selection={...stage,exclude:[excluded]};
    status(await owner.request(actions+'preview','POST',{...stage,exclude:[excluded,excluded]}),400);
    status(await owner.request(actions+'preview','POST',{...stage,exclude:[{...excluded,part_id:randomUUID()}]}),400);
    status(await applySpecs(selection,first),409);
    const plan=await planSpecs(selection);
    assert.equal(plan.summary.changed,1);
    assert.equal(plan.items.find((r:Json)=>r.name==='Длина').skip,'excluded');
    const saved=ok(await applySpecs(selection,plan));
    const current=async()=>ok(await owner.request(actions+'stages')).stages.find((s:Json)=>s.id===saved.command_id);
    assert.equal((await current()).pending,1);
    assert.equal((await current()).released,0);
    assert.deepEqual(await publicSpecs(p),[]);
    const publish={kind:'publish',stage_id:saved.command_id};
    const check=await planSpecs(publish);
    assert.equal(check.items.length,1);
    ok(await applySpecs(publish,check));
    assert.equal((await current()).pending,0);
    assert.equal((await current()).released,1);
    assert.deepEqual((await publicSpecs(p)).map(v=>v.value),['42']);
    const cancel={kind:'rollback',target:{scope:'stage',stage_id:saved.command_id}};
    ok(await applySpecs(cancel,await planSpecs(cancel)));
    assert.equal((await current()).released,0);
    assert.deepEqual(await publicSpecs(p),[]);
    assert.equal((await planSpecs(stage)).summary.changed,1);
  });

  it('keeps hybrid conditions on the base model and consolidates only redundant annual links',async()=>{
    const p=await part(),path='/api/fitment/parts/'+p.id;
    const claim={...vehicleClaim,make:'Honda',model:'Accord Hybrid',generation:'',modification:'',engine:'',trim:'EX'};
    const base={...basis(p),revision:'0',decision:'confirmed',url:'https://example.org/example-hybrid',claim};
    const result=ok(await owner.request(path,'PUT',base));
    const first=result.claims[0];
    assert.equal(first.model,'Accord');
    assert.equal(first.details.engine,'Hybrid');
    assert.equal(ok(await owner.request('/api/fitment/vehicles','POST',
      {make:'Honda',model:'Accord Hybrid',model_year:2023})).id,first.vehicle_id);
    status(await owner.request(path,'PUT',{...base,whole_year:true,url:'https://example.org/all',
      claim:{...claim,trim:'',note:'',market:'',production_from:'',production_to:''}}),400);
    const q=ok(await owner.request(path,'PUT',{...base,url:'https://example.org/q7',
      claim:{...claim,make:'Audi',model:'Q7 4M'}}));
    assert.ok(q.claims.some((r:Json)=>r.model==='Q7' && r.details.generation==='4M'));
    await db.query('BEGIN');
    try {
      const legacy=(await db.query("SELECT vehicles.register('Honda','Accord Hybrid',2023,$1) AS id",[ownerId])).rows[0].id;
      await db.query('INSERT INTO fitment.part_links VALUES ($1,$2)',[p.id,legacy]);
      await db.query(`UPDATE fitment.claims SET model='Accord Hybrid',vehicle_id=$1,details=details-'engine',
        proposal_key='["honda","accordhybrid",2023,"old"]',revision=2 WHERE id=$2`,[legacy,first.id]);
      assert.deepEqual(await consolidateModels(db),{claims:1,cars:1,links:1});
      assert.deepEqual(await consolidateModels(db),{claims:0,cars:0,links:0});
      const moved=(await db.query('SELECT * FROM fitment.claims WHERE id=$1',[first.id])).rows[0];
      assert.equal(moved.vehicle_id,first.vehicle_id);
      assert.equal(moved.decision,'confirmed');
      assert.equal(moved.details.engine,'Hybrid');
      assert.equal(moved.details.trim,'EX');
      assert.equal(moved.revision,'3');
    } finally {await db.query('ROLLBACK');}
  });

  it('groups saved specification proposals and resolves names, exact values and scoped ignores with revocable rules',async()=>{
    const root='/api/specifications/workbench',suffix=randomUUID();
    const first=await researched(suffix,true),second=await researched(suffix,true);
    const firstType=ok(await owner.request(tax+'/types','POST',{name:'Workbench A '+suffix,category_ids:[]})).type;
    const secondType=ok(await owner.request(tax+'/types','POST',{name:'Workbench B '+suffix,category_ids:[]})).type;
    ok(await classify(first.p,'0',firstType.id,[]));
    ok(await classify(second.p,'0',secondType.id,[]));
    const create=async(name:string,kind:string,unit='',options:string[]=[])=>ok(await owner.request(
      '/api/specifications/parameters','POST',{name:name+' '+suffix,kind,unit,options})).parameter;
    const length=await create('Workbench size','number','мм');
    const location=await create('Workbench place','choice','',['Спереди','Сзади']);
    const assembly=await create('Workbench assembly','text');
    const unknown='Размер крепления '+suffix;
    const observed='Крепление узла';
    const claim=(parameter:string,value:string,unit='')=>({parameter,value,unit,source_urls:['https://catalog.example/test'],basis:'Каталог'});
    const attributes=[claim(unknown,'42','мм'),claim(location.name,observed),claim(location.name,'Спереди')];
    for(const {run} of [first,second]) await db.query(`UPDATE enrichment.runs SET result=jsonb_set(result,'{attributes}',
      result->'attributes'||$2::jsonb) WHERE id=$1`,[run,JSON.stringify(attributes)]);
    const proposals=async()=>ok(await owner.request(root)).proposals;
    const group=async(type_id:string,label:string)=>(await proposals()).find((g:Json)=>g.type_id===type_id && g.label===label);
    const decide=async(body:Json)=>{
      const plan=ok(await owner.request(root+'/decision','POST',body)).plan;
      const applied=ok(await owner.request(root+'/decision','POST',{...body,confirmation:plan.token}));
      assert.equal(applied.applied,true);
      return plan;
    };
    const nameGroup=await group(firstType.id,unknown);
    assert.equal(nameGroup.parts_count,1);
    assert.equal(nameGroup.examples[0].part_id,first.p.id);
    assert.deepEqual(nameGroup.examples[0].source_urls,['https://catalog.example/test']);
    assert.equal((await decide({group_id:nameGroup.id,action:'map_global',parameter_id:length.id})).affected_parts,2);
    assert.equal(await group(firstType.id,unknown),undefined);
    assert.equal(await group(secondType.id,unknown),undefined);
    assert.ok((await vocabulary(pool,first.p.id)).find(p=>p.id===length.id)?.recommended);
    assert.ok((await vocabulary(pool,second.p.id)).find(p=>p.id===length.id)?.recommended);
    const format=await group(firstType.id,location.name);
    assert.deepEqual(format.values,[{value:observed,count:1}]);
    assert.equal((await decide({group_id:format.id,action:'map_value',parameter_id:assembly.id,value:observed})).affected_parts,1);
    const firstAssessment=ok(await owner.request(specs(first.p)+'/assessment')).assessment;
    assert.deepEqual(firstAssessment.items.find((r:Json)=>r.parameter_id===assembly.id).claims.map((r:Json)=>r.value),[observed]);
    assert.deepEqual(firstAssessment.items.find((r:Json)=>r.parameter_id===location.id).claims.map((r:Json)=>r.value),['Спереди']);
    assert.equal(await group(firstType.id,location.name),undefined);
    const otherFormat=await group(secondType.id,location.name);
    assert.equal(otherFormat.parts_count,1);
    await decide({group_id:otherFormat.id,action:'ignore',value:observed});
    assert.equal(await group(secondType.id,location.name),undefined);
    const current=ok(await owner.request('/api/research/parts/'+second.p.id));
    assert.ok(!current.latest_spec.result.attributes.some((r:Json)=>r.value===observed));
    assert.ok(current.runs.find((r:Json)=>r.id===second.run).result.attributes.some((r:Json)=>r.value===observed));
    const rules=ok(await owner.request(root+'/rules')).rules.filter((r:Json)=>[firstType.id,secondType.id].includes(r.type_id));
    assert.deepEqual(new Set(rules.map((r:Json)=>r.kind)),new Set(['map_value','ignore']));
    for(const rule of rules) {
      const path=root+'/rules/'+rule.id+'/revoke';
      const plan=ok(await owner.request(path,'POST',{})).plan;
      assert.equal(ok(await owner.request(path,'POST',{confirmation:plan.token})).revoked,true);
    }
    assert.equal((await group(firstType.id,location.name)).parts_count,1);
    assert.equal((await group(secondType.id,location.name)).parts_count,1);
    assert.ok(ok(await owner.request(root+'/rules')).rules.filter((r:Json)=>rules.some((old:Json)=>old.id===r.id))
      .every((r:Json)=>r.revoked_at));
  });

  it('excludes deleted labels from current research, progress, MCP, and later processing while keeping the original run',async()=>{
    const path='/api/specifications/directory',batch=randomUUID();
    const first=await researched(batch,true),mixed=await researched(batch,true);
    const side=(await vocabulary(pool,first.p.id)).find(p=>p.name==='Сторона')!;
    const type=ok(await owner.request(tax+'/types','POST',{name:'Deleted research '+batch,category_ids:[],parameter_ids:[side.id]})).type;
    for(const {p} of [first,mixed]) ok(await classify(p,'0',type.id,[]));
    const typedLabel='Специальная сторона';
    const formerLabel='Монтажная сторона';
    await db.query(`INSERT INTO specs.type_terms(command_id,type_id,label,term_key,parameter_id,revision,actor_id,reason,request,result)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,1,$5,'Retired field fixture','{}','{}')`,
      [type.id,typedLabel,typedLabel.toLowerCase(),side.id,ownerId]);
    await db.query('INSERT INTO specs.parameter_aliases(term_key,label,parameter_id) VALUES($1,$2,$3)',
      [formerLabel.toLowerCase(),formerLabel,side.id]);
    const deletedLabels=[side.name,'Сторона установки',typedLabel,formerLabel];
    const claims=deletedLabels.map(parameter=>({parameter,value:'Левая',unit:'',source_urls:['https://catalog.example/test'],basis:'Каталог'}));
    for(const {p,run} of [first,mixed]) {
      const attributes=claims.slice();
      if(p.id===mixed.p.id) attributes.push({parameter:'Высота',value:'42',unit:'мм',source_urls:['https://catalog.example/test'],basis:'Таблица размеров'});
      await db.query(`UPDATE enrichment.runs SET result=result||jsonb_build_object('attributes',$2::jsonb,'drafted',$3::jsonb)
        WHERE id=$1`,[run,JSON.stringify(attributes),JSON.stringify(deletedLabels)]);
    }
    const research=(p:Json)=>owner.request('/api/research/parts/'+p.id);
    assert.equal(ok(await research(first.p)).latest_spec.result.attributes.length,4);
    const stage=await planSpecs({kind:'stage',parts:[first.p.id]});
    const preview=ok(await owner.request(path+'/delete','POST',{parameter_id:side.id})).plan;
    ok(await owner.request(path+'/delete','POST',{parameter_id:side.id,confirmation:preview.token}));
    status(await applySpecs({kind:'stage',parts:[first.p.id]},stage),409);
    assert.equal(ok(await research(first.p)).latest_spec,null);
    assert.deepEqual(ok(await research(first.p)).runs.find((r:Json)=>r.id===first.run).result.attributes,claims);
    const current=ok(await research(mixed.p)).latest_spec.result;
    assert.deepEqual(current.attributes.map((a:Json)=>a.parameter),['Высота']);
    assert.deepEqual(current.drafted,[]);
    const assessment=(p:Json)=>owner.request(specs(p)+'/assessment');
    assert.deepEqual(ok(await assessment(first.p)).assessment.items,[]);
    assert.deepEqual(ok(await assessment(mixed.p)).assessment.items.map((item:Json)=>item.parameter),['Высота']);
    const progress=await db.query('SELECT part_id,spec_review,needs_review FROM enrichment.research_progress WHERE part_id=ANY($1::uuid[])',
      [[first.p.id,mixed.p.id]]);
    assert.equal(progress.rows.find(row=>row.part_id===first.p.id).spec_review,false);
    assert.equal(progress.rows.find(row=>row.part_id===first.p.id).needs_review,false);
    assert.equal(progress.rows.find(row=>row.part_id===mixed.p.id).spec_review,true);
    for(const name of deletedLabels)
      status(await owner.request('/api/specifications/parameters','POST',{name,kind:'text'}),409);
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      const card=await mcpCard(client,first.p.id,false);
      assert.equal(card.spec_review,false);
      assert.deepEqual(card.latest?.attributes,[]);
      assert.ok(!card.values.some((v:Json)=>v.parameter_id===side.id));
      assert.deepEqual(await draftValues(client,{id:first.run,part_id:first.p.id,brand_id:first.p.brand_id,
        brand:first.p.brand_name,number:first.p.numbers[0].number,started_by:ownerId},claims),[]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    assert.ok(!(await batchHints(pool,{id:first.run,part_id:first.p.id,batch_id:batch},await vocabulary(pool,first.p.id)))
      .some(field=>deletedLabels.includes(field.name)));
  });
  it('defers and restores a card without changing its data, excluding it from work queues and the storefront',async()=>{
    const p=await part(undefined,'DEFER-001','Deferred private identity',['DEFER-ALT']);
    const a=await part(p.brand_id,'DEFER-002'),b=await part(p.brand_id,'DEFER-003');
    const root=await category('Deferred private category');
    const type=ok(await owner.request(tax+'/types','POST',{name:'Deferred private type',category_ids:[root.id]})).type;
    ok(await classify(p,'0',type.id,[root.id],root.id));
    const source=await confirmed(p);
    ok(await owner.request(contentPath(p)+'/texts/ru','PUT',{...translation(p,[source]),finish:true,name:'Deferred public copy'}));
    ok(await owner.request(contentPath(a)+'/texts/ru','PUT',translation(a)));
    ok(await owner.request(contentPath(b)+'/texts/ru','PUT',translation(b)));
    ok(await owner.request(relationPath(a),'PUT',{...relationBody(a,p,'alternative'),
      relation:{...relationBody(a,p,'alternative').relation,number:'DEFER-ALT'}}));
    ok(await owner.request(relationPath(p),'PUT',relationBody(p,b,'alternative')));
    ok(await owner.request('/api/fitment/parts/'+p.id,'PUT',{...basis(p),revision:'0',decision:'confirmed',
      url:'https://example.org/'+randomUUID(),whole_year:true,claim:{...vehicleClaim,make:'Deferred auto',model:'Deferred model',
        generation:'',modification:'',market:'',engine:'',note:'',production_from:'',production_to:''}}));
    const base='/api/media/parts/'+p.id;
    const file=await sharp({create:{width:220,height:150,channels:3,background:'blue'}}).png().toBuffer();
    const {id:photo}=ok(await owner.request(base+'/upload?'+new URLSearchParams({...basis(p),caption:'Фото',kind:'photo'}),'POST',file));
    ok(await owner.request(base,'PUT',{...basis(p),id:photo,revision:'1',kind:'photo',caption:'Фото',
      decision:'exact',rights:'allowed',rights_note:'Allowed for test'}));
    const publicRead=async(params:Json)=>{
      const c=await pool.connect();
      try { await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); return await storefront(c,storeQuery.parse(params)); }
      finally { await c.query('ROLLBACK'); c.release(); }
    };
    const initial=await publicRead({part:p.id});
    assert.ok(initial?.card?.copy);
    assert.equal((await publicRead({q:p.brand_name}))?.total,3);
    assert.equal((await publicRead({cat:root.id}))?.total,1);
    const car=(await publicRead({q:'DEFER-001'}))?.cars?.find(row=>row.make==='Deferred auto');
    assert.ok(car);
    assert.equal((await publicRead({car:car.id}))?.total,1);
    assert.ok((await publicRead({part:b.id}))?.card?.relations.some(r=>r.part_id===p.id));
    const drafts=ok(await owner.request(contentPath(p)));
    const original=await detail(p.id);
    const filter={brand_id:p.brand_id,counts:1};
    const deferral='/api/catalog/parts/'+p.id+'/deferral';
    const body={deferred:true,reason:'Нужна дополнительная идентификация',revision:'0'};
    const reader=(await employee(['admin.access','catalog.read'])).browser;
    status(await reader.request(deferral,'PUT',body),403);
    status(await owner.request(deferral,'PUT',body,{csrf:false}),403);
    status(await owner.request(deferral,'PUT',{...body,reason:'a'.repeat(501)}),400);
    const held=ok(await owner.request(deferral,'PUT',body)).part;
    assert.equal(held.revision,original.revision);
    assert.equal(held.deferral_revision,'1');
    assert.equal(held.deferred_reason,body.reason);
    assert.equal(held.deferred_by,ownerId);
    assert.equal(held.deferred_by_name,'Synthetic catalog owner');
    assert.ok(held.deferred_at);
    assert.equal((await detail(p.id)).deferred_at,held.deferred_at);
    status(await owner.request(deferral,'PUT',body),409);
    assert.equal(ok(await owner.request(deferral,'PUT',{...body,revision:'1'})).part.deferral_revision,'1');
    assert.equal((await list(filter)).total,2);
    assert.equal((await list(filter)).progress_counts.deferred,1);
    assert.equal((await list(filter)).progress_counts.all,2);
    assert.deepEqual((await list({...filter,progress:'deferred'})).parts.map((r:Json)=>r.id),[p.id]);
    assert.equal((await list({brand_id:p.brand_id,include_deferred:1})).total,3);
    assert.deepEqual(new Set((await list({...filter,progress:'working'})).parts.map((r:Json)=>r.id)),new Set([a.id,b.id]));
    const neighbor=await list({brand_id:p.brand_id,progress:'working',around:a.id});
    assert.equal((neighbor.previous??neighbor.next).id,b.id);

    const adminPreview=await preview(p);
    assert.equal(adminPreview.deferred_at,held.deferred_at);
    assert.equal(adminPreview.deferred_reason,held.deferred_reason);
    assert.equal(adminPreview.card.media.length,1);
    assert.deepEqual(ok(await owner.request(contentPath(p))),drafts);
    assert.equal(await publicRead({part:p.id}),undefined);
    const searched=await publicRead({q:'DEFER-ALT'});
    assert.equal(searched?.total,0);
    assert.deepEqual(searched?.brands,[]);
    assert.deepEqual(searched?.types,[]);
    assert.deepEqual(searched?.categories,[]);
    assert.equal((await publicRead({q:p.brand_name}))?.total,2);
    assert.equal((await publicRead({cat:root.id}))?.total,0);
    assert.equal((await publicRead({car:car.id}))?.total,0);
    assert.ok(!(await publicRead({}))?.cars?.some(row=>row.id===car.id));
    const out=(await publicRead({part:a.id}))?.card?.relations[0];
    assert.equal(out?.number,'DEFER-ALT');
    assert.equal(out?.part_id,null);
    assert.ok(!(await publicRead({part:b.id}))?.card?.relations.length);

    const c=await pool.connect();
    try {
      assert.equal(await publicImage(c,p.id,photo,false),undefined);
      assert.equal(await publicImage(c,p.id,photo,true),undefined);
      assert.equal((await mcpList(c,{brand:p.brand_name,block:'media'},true)).items.some(row=>row.id===p.id),false);
      assert.equal((await mcpList(c,{brand:p.brand_name,number:'DEFER-001'},false)).items[0]?.deferred,true);
      await c.query('BEGIN');
      assert.ok((await mcpCard(c,p.id,false)).deferred_at);
      await c.query('ROLLBACK');
    } finally { c.release(); }

    // The already selected article is not sent to the research service after deferral.
    // The test provider uses only in-memory mock credentials and responses.
    researchKey='sk-test-only';
    await db.query("UPDATE enrichment.settings SET enabled=true,model='gpt-5.4-mini',daily_limit=1000000");
    const settings=ok(await owner.request('/api/research/settings'));
    const requestsBefore=researchRequests.length;
    const queued=ok(await owner.request('/api/research/batch','POST',{block:'relations',
      settings_revision:settings.revision,parts:[{id:p.id,...basis(p)}]}));
    assert.equal(queued.count,0);
    assert.match(queued.skipped[0].reason,/отложена/);
    assert.equal(researchRequests.length,requestsBefore);

    const restored=ok(await owner.request(deferral,'PUT',{deferred:false,revision:'1',reason:'Проверено'})).part;
    assert.equal(restored.deferred_at,null);
    assert.equal(restored.deferred_by,null);
    assert.equal(restored.deferred_reason,null);
    assert.equal(restored.deferral_revision,'2');
    assert.equal(restored.revision,original.revision);
    assert.deepEqual(await publicRead({part:p.id}),initial);
    assert.equal((await publicRead({cat:root.id}))?.total,1);
    assert.equal((await list(filter)).total,3);
    assert.equal((await list({...filter,progress:'deferred'})).total,0);
    assert.equal((await preview(p)).deferred_at,null);
    const history=(await db.query("SELECT event_code,actor_user_id,details FROM staff.audit_events WHERE resource_id=$1 AND event_code IN ('catalog.part.deferred','catalog.part.restored') ORDER BY occurred_at",[p.id])).rows;
    assert.deepEqual(history.map(row=>row.event_code),['catalog.part.deferred','catalog.part.restored']);
    assert.equal(history[0].actor_user_id,ownerId);
    assert.equal(history[1].details.reason,'Проверено');
  });

});
