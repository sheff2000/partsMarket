import { latestFailures } from '../enrichment/failures.js';
import { insertPart, updatePart, DuplicatePartNumberError } from './store.js';
import type { Request, Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { partLinkSummaries } from '../suppliers/link-summary.js';

type Actor = { id: string; sessionId: string; permissions: string[]; login: string; display_name: string; superAdmin: boolean };
type Action = (c: pg.PoolClient, req: Request, res: Response, actor: Actor) => Promise<unknown>;
export type Route = (method: 'get' | 'post' | 'put' | 'delete', path: string, permission: string, action: Action) => void;
export type Fail = (status: number, message?: string) => never;
export type Audit = (c: pg.PoolClient, actor: Actor, event: string, resource: string, id: string,
  outcome?: string, details?: Record<string, string>) => Promise<void>;
const uuid = z.uuid();
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n);
const text = (max: number) => z.string().max(max).refine(v => v.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '').length > 0);
const paging = { page: z.coerce.number().int().min(1).max(1_000_000).default(1), page_size: z.coerce.number().int().min(1).max(100).default(50) };
const partFields = { brand_id: uuid, name: text(500), number: text(200), variants: z.array(text(200)).max(99) };

export function registerCatalog(route: Route, fail: Fail, audit: Audit) {
  function write(method: 'post' | 'put' | 'delete', path: string, action: Action) {
    route(method, '/api/catalog' + path, 'catalog.manage', async (c, req, res, actor) => {
      if (!actor.permissions.includes('catalog.read')) fail(403);
      try { return await action(c, req, res, actor); }
      catch (error) {
        if (error instanceof DuplicatePartNumberError) fail(400, 'Основной номер и варианты не должны повторяться без учёта регистра и крайних пробелов.');
        throw error;
      }
    });
  }
  const checkRevision = (actual: string, supplied: string) => {
    if (actual !== supplied) fail(409, 'Запись изменена другим действием. Перезагрузите данные перед сохранением.');
  };
  async function lockBrands(c: pg.PoolClient, ids: string[]) {
    // Every catalog writer takes brand locks before part/number locks.
    const result = await c.query('SELECT id FROM catalog.brands WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE', [[...new Set(ids)]]);
    if (result.rowCount !== new Set(ids).size) fail(400, 'Выбранный бренд не найден.');
  }
  async function lockPart(c: pg.PoolClient, id: string, supplied: string, newBrand?: string) {
    const hint = (await c.query('SELECT brand_id FROM catalog.parts WHERE id=$1', [id])).rows[0];
    if (!hint) fail(404, 'Деталь не найдена.');
    await lockBrands(c, [hint.brand_id, ...(newBrand ? [newBrand] : [])]);
    const row = (await c.query('SELECT * FROM catalog.parts WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!row) fail(404, 'Деталь не найдена.');
    checkRevision(row.revision, supplied);
    if (row.brand_id !== hint.brand_id) fail(409, 'Бренд детали изменился. Перезагрузите данные.');
    return row;
  }
  async function detail(c: pg.PoolClient, id: string) {
    const row = (await c.query(`SELECT p.*,b.name AS brand_name,b.revision AS brand_revision,
      u.display_name AS creator_name,
      COALESCE((SELECT json_agg(json_build_object('id',n.id,'number',n.number,
        'strict_key',n.strict_key,'search_key',n.search_key,'is_primary',n.id=p.primary_number_id)
        ORDER BY (n.id=p.primary_number_id) DESC,n.strict_key,n.id)
        FROM catalog.part_numbers n WHERE n.part_id=p.id),'[]') AS numbers
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
      JOIN staff.users u ON u.id=p.created_by WHERE p.id=$1`, [id])).rows[0];
    if (!row) fail(404, 'Деталь не найдена.');
    return { part: row };
  }
  async function record(c: pg.PoolClient, actor: Actor, event: string, id: string, details: Record<string, string> = {}) {
    await audit(c, actor, event, 'catalog.parts', id, 'success', details);
    return detail(c, id);
  }

  route('get', '/api/catalog/brands', 'catalog.read', async (c, req) => {
    const q = z.strictObject({ name: z.string().max(200).default(''), ...paging }).parse(req.query);
    const params = [q.name];
    const total = (await c.query('SELECT count(*)::int AS total FROM catalog.brands WHERE strpos(lower(name),lower($1))>0', params)).rows[0].total;
    const brands = (await c.query(`SELECT id,name,revision FROM catalog.brands WHERE strpos(lower(name),lower($1))>0
      ORDER BY catalog.strict_key(name) COLLATE "C",id LIMIT $2 OFFSET $3`, [...params, q.page_size, (q.page - 1) * q.page_size])).rows;
    return { brands, total, page: q.page, page_size: q.page_size };
  });
  route('get', '/api/catalog/brands/:id', 'catalog.read', async (c, req) => {
    const brand = (await c.query('SELECT * FROM catalog.brands WHERE id=$1', [uuid.parse(req.params.id)])).rows[0];
    if (!brand) fail(404, 'Бренд не найден.');
    return { brand };
  });
  write('post', '/brands', async (c, req, _res, actor) => {
    const d = z.strictObject({ name: text(200) }).parse(req.body);
    const brand = (await c.query('INSERT INTO catalog.brands(name) VALUES($1) RETURNING *', [d.name])).rows[0];
    await audit(c, actor, 'catalog.brand.created', 'catalog.brands', brand.id, 'success', { name: brand.name });
    return { brand };
  });
  write('put', '/brands/:id', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), d = z.strictObject({ name: text(200), revision }).parse(req.body);
    const before = (await c.query('SELECT * FROM catalog.brands WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!before) fail(404, 'Бренд не найден.');
    checkRevision(before.revision, d.revision);
    const brand = (await c.query('UPDATE catalog.brands SET name=$2 WHERE id=$1 RETURNING *', [id, d.name])).rows[0];
    await audit(c, actor, 'catalog.brand.updated', 'catalog.brands', id, 'success', { before: before.name, after: d.name });
    return { brand };
  });

  route('get', '/api/catalog/parts', 'catalog.read', async (c, req, _res, actor) => {
    // Compiling the nested progress views costs more than executing these short admin reads.
    await c.query('SET LOCAL jit=off');
    const q = z.strictObject({ ...paging, name: z.string().max(500).default(''), brand_id: uuid.optional(),
      type_id: uuid.optional(), category_id: uuid.optional(), vehicle_id:uuid.optional(),vehicle_engine:z.string().trim().min(1).max(160).optional(),
      vehicle_certainty:z.enum(['exact','check']).optional(),
      model_year:z.coerce.number().int().min(1886).max(2200).optional(),vehicle_market:z.string().trim().min(1).max(100).optional(),
      progress: z.enum(['working','running','review','draft','mine','ready','stale','failed','done','empty']).optional(),
      related:z.enum(['replacement','alternative','original','other','pending']).optional(),
      classification: z.enum(['none','no_type','no_categories']).optional(),
      number: z.string().max(200).default(''), number_mode: z.enum(['strict', 'candidate']).default('strict') }).parse(req.query);
    const params: (string | number)[] = [], conditions: string[] = [];
    const bind = (v: string | number) => { params.push(v); return `$${params.length}`; };
    const scope:string[]=[];
    if (q.vehicle_id) scope.push('a.vehicle_id='+bind(q.vehicle_id));
    if (q.model_year) scope.push('a.model_year='+bind(q.model_year));
    if (q.vehicle_market) scope.push('vehicles.market_key(a.market)=vehicles.market_key('+bind(q.vehicle_market)+')');
    if (q.vehicle_engine) scope.push("strpos(catalog.strict_key(a.engine),catalog.strict_key("+bind(q.vehicle_engine)+"))>0");
    if (q.vehicle_certainty) scope.push('a.certainty='+bind(q.vehicle_certainty));
    const vehicleParams=params.slice();
    const vehicleMatch=scope.join(' AND ');
    if (q.brand_id) conditions.push(`p.brand_id=${bind(q.brand_id)}`);
    const linked='SELECT DISTINCT part_id FROM fitment.part_links';
    const candidates=[];
    if(q.vehicle_id) candidates.push('model_id=coalesce((SELECT model_id FROM vehicles.scopes WHERE id=$1),$1::uuid)');
    if(q.model_year) candidates.push('model_year=$'+(q.vehicle_id?2:1));
    const narrowed=linked+(candidates.length?' WHERE '+candidates.join(' AND '):'');
    if(vehicleMatch) conditions.push(`p.id IN (SELECT l.part_id FROM (${narrowed}) l
      CROSS JOIN LATERAL fitment.lookup(l.part_id) a WHERE ${vehicleMatch})`);
    const rechecks=`p.id IN (SELECT l.part_id FROM (${linked}) l
      CROSS JOIN LATERAL fitment.lookup(l.part_id) a WHERE a.derived)`;
    if (q.related) {
      const scope={
        replacement:"r.kind IN ('replaces','replaced_by')",alternative:"r.kind IN ('alternative','original')",
        original:"r.kind='original' AND r.part_id=p.id",
        other:"r.kind NOT IN ('replaces','replaced_by','alternative','original')",pending:"r.decision='pending' OR r.stale",
      }[q.related];
      const state=q.related==='pending' ? "r.decision<>'rejected'" : "r.decision='confirmed' AND NOT r.stale";
      conditions.push(`EXISTS(SELECT FROM relations.checked_claims r WHERE (r.part_id=p.id OR r.target_id=p.id)
        AND ${state} AND (${scope}))`);
    }
    if (q.type_id) conditions.push(`EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id AND a.type_id=${bind(q.type_id)})`);
    if (q.category_id) conditions.push(`p.id IN (
      WITH RECURSIVE branch AS (
        SELECT id FROM taxonomy.categories WHERE id=${bind(q.category_id)}
        UNION ALL SELECT c.id FROM taxonomy.categories c JOIN branch b ON b.id=c.parent_id
      ) SELECT pc.part_id FROM taxonomy.part_categories pc JOIN branch b ON b.id=pc.category_id)`);
    if (q.classification === 'none' || q.classification === 'no_type')
      conditions.push('NOT EXISTS(SELECT FROM taxonomy.part_type_assignments a WHERE a.part_id=p.id AND a.type_id IS NOT NULL)');
    if (q.classification === 'none' || q.classification === 'no_categories')
      conditions.push('NOT EXISTS(SELECT FROM taxonomy.part_categories pc WHERE pc.part_id=p.id)');
    for (const fragment of q.name.trim().split(/\s+/).filter(Boolean)) conditions.push(`strpos(lower(p.name),lower(${bind(fragment)}))>0`);
    if (q.number) {
      const placeholder = bind(q.number);
      const key = q.number_mode === 'candidate' ? `translate(catalog.strict_key(${placeholder}),E'- \\t\\n\\r\\f\\013','')` : `catalog.strict_key(${placeholder})`;
      conditions.push(`EXISTS(SELECT 1 FROM catalog.part_numbers n WHERE n.part_id=p.id
        AND n.${q.number_mode === 'candidate' ? 'search_key' : 'strict_key'}=${key} COLLATE "C" AND length(${key})>0)`);
    }
    const drafts = `SELECT part_id,language,updated_at,updated_by,name,'text' AS block FROM content.part_texts
      WHERE reviewed_at IS NULL AND language IN ('ru','uk')
      UNION ALL SELECT part_id,NULL AS language,max(updated_at),updated_by,NULL AS name,'specifications'
      FROM specs.part_values WHERE reviewed_at IS NULL AND state<>'unknown' GROUP BY part_id,updated_by
      UNION ALL SELECT part_id,NULL,max(updated_at),updated_by,NULL,'media'
      FROM media.items WHERE decision='pending' GROUP BY part_id,updated_by
      UNION ALL SELECT part_id,NULL,finished_at,started_by,NULL,'media' FROM media.pending_locations
      UNION ALL SELECT part_id,NULL,updated_at,updated_by,NULL,'classification' FROM taxonomy.pending
      UNION ALL SELECT part_id,NULL,max(updated_at),updated_by,NULL,'fitment'
      FROM fitment.claims WHERE decision='pending' GROUP BY part_id,updated_by
      UNION ALL SELECT part_id,NULL,max(updated_at),updated_by,NULL,'relations'
      FROM relations.claims WHERE decision='pending' GROUP BY part_id,updated_by`;
    const mine = q.progress === 'mine';
    const personalJoin = mine ? ` JOIN (
      SELECT part_id, max(updated_at) AS saved_at FROM (${drafts}) draft
      WHERE updated_by=${bind(actor.id)} GROUP BY part_id
    ) personal ON personal.part_id=p.id ` : '';
    if (q.progress && !mine) {
      const filters: Record<string, string> = {
        working: "progress.state NOT IN ('empty','ready')", draft: 'progress.has_draft',
        ready: 'progress.texts_ready', review: 'progress.needs_review', stale: '(progress.stale OR '+rechecks+')',
      };
      conditions.push(filters[q.progress] ?? 'progress.state=' + bind(q.progress));
    }
    const progressJoin = ' JOIN enrichment.progress progress ON progress.part_id=p.id ' + personalJoin;
    const order = mine ? 'personal.saved_at DESC,' : q.progress ? 'progress.last_at DESC NULLS LAST,' : '';
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const total = (await c.query(`SELECT count(*)::int AS total FROM catalog.parts p ${q.progress ? progressJoin : ''} ${where}`, params)).rows[0].total;
    const parts = (await c.query(`SELECT p.id,p.brand_id,p.name,p.primary_number_id,
      p.revision,p.updated_at,b.name AS brand_name,b.revision AS brand_revision,n.number AS primary_number,
      progress.state,progress.has_draft,progress.last_at,progress.source_count,progress.ru_ready,progress.uk_ready,progress.run_count,progress.text_states,progress.spec_review,
      progress.spec_count,progress.spec_draft,progress.spec_stale,progress.media_count,progress.media_review,progress.media_stale,progress.tax_review,progress.fitment_count,progress.fitment_review,progress.fitment_stale,
      progress.relation_count,progress.relation_review,progress.relation_stale,
      (SELECT t.name FROM taxonomy.part_type_assignments a JOIN taxonomy.part_types t ON t.id=a.type_id WHERE a.part_id=p.id) AS type_name,
      (SELECT count(*)::int FROM taxonomy.part_categories pc WHERE pc.part_id=p.id) AS category_count
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
      JOIN catalog.part_numbers n ON n.id=p.primary_number_id ${progressJoin} ${where}
      ORDER BY ${order}p.id LIMIT ${bind(q.page_size)} OFFSET ${bind((q.page - 1) * q.page_size)}`, params)).rows;
    if(parts.length) {
      const matched=await c.query(`SELECT l.part_id,
        count(DISTINCT (a.vehicle_id,a.model_year,a.engine)) FILTER(WHERE a.derived)::int AS recheck_count,
        ${vehicleMatch?`bool_and(a.certainty='exact') FILTER(WHERE ${vehicleMatch})`:'NULL'} AS exact_match
        FROM (SELECT DISTINCT part_id FROM fitment.part_links WHERE part_id=ANY($${vehicleParams.length+1}::uuid[])) l
        CROSS JOIN LATERAL fitment.lookup(l.part_id) a GROUP BY l.part_id`,
        [...vehicleParams,parts.map(p=>p.id)]);
      const byPart=new Map(matched.rows.map(r=>[r.part_id,r]));
      for(const p of parts) {
        const match=byPart.get(p.id);
        p.fitment_rechecks=match?.recheck_count??0;
        if(vehicleMatch) p.vehicle_match=match?.exact_match?'exact':'check';
      }
    }
    const failures=await latestFailures(c,parts.filter(p=>['failed','running'].includes(p.state)).map(p=>p.id));
    for(const part of parts) part.failures=failures.get(part.id)??[];
    if (actor.permissions.includes('suppliers.read')) {
      const summaries = await partLinkSummaries(c, parts.map(part => part.id));
      for (const part of parts) Object.assign(part, summaries.get(part.id));
    }
    const recent = !q.progress && !conditions.length && q.page === 1 ? (await c.query(`
      SELECT p.id,b.name AS brand_name,n.number AS primary_number,coalesce(nullif(t.name,''),p.name) AS name,
        t.language,t.block,t.updated_at FROM (
          SELECT part_id,language,block,updated_at,name FROM (${drafts}) draft
          WHERE updated_by=$1 ORDER BY updated_at DESC,part_id,language LIMIT 3
        ) t JOIN catalog.parts p ON p.id=t.part_id JOIN catalog.brands b ON b.id=p.brand_id
        JOIN catalog.part_numbers n ON n.id=p.primary_number_id ORDER BY t.updated_at DESC,p.id,t.language`, [actor.id])).rows : [];
    return { parts, total, page: q.page, page_size: q.page_size, recent_drafts: recent };
  });
  route('get', '/api/catalog/parts/:id', 'catalog.read', (c, req) => detail(c, uuid.parse(req.params.id)));
  write('post', '/parts', async (c, req, _res, actor) => {
    const d = z.strictObject({ ...partFields, variants: partFields.variants.default([]) }).parse(req.body);
    await lockBrands(c, [d.brand_id]);
    const id = await insertPart(c, d, actor.id);
    return record(c, actor, 'catalog.part.created', id, { brand_id: d.brand_id, name: d.name, number: d.number, variants: JSON.stringify(d.variants) });
  });
  write('put', '/parts/:id', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), d = z.strictObject({ ...partFields, revision }).parse(req.body);
    const old = await lockPart(c, id, d.revision, d.brand_id);
    const numbers = await updatePart(c, old, d);
    return record(c, actor, 'catalog.part.updated', id, {
      before: JSON.stringify({ name: old.name, brand_id: old.brand_id, numbers: numbers.map(n => n.number) }),
      after: JSON.stringify({ name: d.name, brand_id: d.brand_id, number: d.number, variants: d.variants }),
    });
  });
}
