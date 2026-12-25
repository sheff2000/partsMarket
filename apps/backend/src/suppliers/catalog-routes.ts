import type { Request, Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';
import { inspectRow, processRow, removeLink } from './part-links.js';
import { rowFilterSchema, rowConditions } from './row-filters.js';
import { jobSummary, linkPermissions } from './catalog-jobs.js';
import { partLinkSummaries } from './link-summary.js';

type Actor = { id: string; sessionId: string; permissions: string[]; login: string; display_name: string; superAdmin: boolean };
type Action = (c: pg.PoolClient, req: Request, res: Response, actor: Actor) => Promise<unknown>;
type Route = (method: 'get' | 'post' | 'put' | 'delete', path: string, permission: string, action: Action) => void;
type Fail = (status: number, message?: string) => never;
const uuid = z.uuid();
const snapshot = z.strictObject({ brand: z.string().nullable(), article: z.string().nullable(),
  article_with_separators: z.string().nullable(), name: z.string().nullable() });
const pageQuery = { page: z.coerce.number().int().min(1).max(1_000_000).default(1), page_size: z.coerce.number().int().min(1).max(100).default(50) };
const outcomes = ['pending','linked','created','already_linked','not_found','unknown_brand','conflict','candidate','changed','unavailable','invalid','failed'] as const;

export function registerSupplierCatalog(route: Route, fail: Fail) {
  function endpoint(method: 'get' | 'post' | 'delete', path: string, write: boolean, action: Action) {
    route(method, path, 'suppliers.read', async (...args) => {
      const actor = args[3];
      const required = write ? linkPermissions : ['catalog.read'];
      if (!required.every(permission => actor.permissions.includes(permission))) fail(403);
      return action(...args);
    });
  }
  async function source(c: pg.PoolClient, id: string) {
    const row = (await c.query('SELECT * FROM supply.sources WHERE id=$1 FOR SHARE', [id])).rows[0];
    if (!row) fail(404, 'Прайс не найден.');
    return row;
  }
  endpoint('get', '/api/supplier-rows/:id/catalog', false, async (c, req) => {
    const result = await inspectRow(c, uuid.parse(req.params.id));
    if (!result) fail(404, 'Строка не найдена.');
    return result;
  });
  endpoint('post', '/api/supplier-rows/:id/part-link', true, async (c, req, _res, actor) => {
    const body = z.strictObject({ part_id: uuid, expected: snapshot }).parse(req.body);
    return processRow(c, uuid.parse(req.params.id), actor.id, { mode: 'link', partId: body.part_id, expected: body.expected });
  });
  endpoint('delete', '/api/supplier-rows/:id/part-link', true, async (c, req, _res, actor) => {
    const body = z.strictObject({ part_id: uuid, expected: snapshot }).parse(req.body);
    return removeLink(c, uuid.parse(req.params.id), actor.id, body.expected, body.part_id);
  });
  endpoint('post', '/api/supplier-rows/:id/catalog-part', true, async (c, req, _res, actor) => {
    const body = z.strictObject({ expected: snapshot, brand_id: uuid.optional() }).parse(req.body);
    return processRow(c, uuid.parse(req.params.id), actor.id, { mode: 'create', expected: body.expected, brandId: body.brand_id });
  });
  endpoint('get', '/api/catalog/parts/:id/supplier-rows', false, async (c, req) => {
    const id = uuid.parse(req.params.id), q = z.strictObject(pageQuery).parse(req.query);
    if (!(await c.query('SELECT 1 FROM catalog.parts WHERE id=$1', [id])).rowCount) fail(404, 'Деталь не найдена.');
    const summary = (await partLinkSummaries(c, [id])).get(id)!;
    const rows = (await c.query(`SELECT d.*,s.name AS source_name,s.supplier_id,s.warehouse_id,s.stock_semantics,s.stock_note,
      p.name AS supplier_name,state.warehouse_code,state.warehouse_name,state.blocked_by,
      (state.blocked_by IS NULL AND d.active) AS eligible,
      l.method,l.created_at AS linked_at,l.created_by AS linked_by,l.basis,
      author.display_name AS linked_by_name,author.login AS linked_by_login FROM supply.part_links l
      JOIN supply.draft_rows d ON d.id=l.draft_row_id JOIN supply.sources s ON s.id=d.source_id
      JOIN supply.suppliers p ON p.id=s.supplier_id JOIN supply.source_state state ON state.id=s.id
      JOIN staff.users author ON author.id=l.created_by
      WHERE l.part_id=$1 ORDER BY d.source_id,d.id LIMIT $2 OFFSET $3`, [id, q.page_size, (q.page - 1) * q.page_size])).rows;
    return { rows, total: summary.link_count, summary, ...q };
  });
  endpoint('post', '/api/supplier-sources/:id/catalog-jobs', true, async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id);
    const body = z.strictObject({
      mode: z.enum(['link','create']), filters: rowFilterSchema.prefault({}),
      row_ids: z.array(uuid).min(1).max(500).optional(),
    }).parse(req.body);
    const selectedIds = body.row_ids ? [...new Set(body.row_ids)] : undefined;
    // Bound the work done before returning a persisted job to the browser.
    await c.query("SET LOCAL statement_timeout='60s'; SET LOCAL jit=off");
    await source(c, id);
    if (!(await c.query('SELECT 1 FROM supply.source_state WHERE id=$1 AND blocked_by IS NULL', [id])).rowCount) fail(409, 'Прайс отключён.');
    // Serializes enqueue with another enqueue/cancel/worker for this source, not catalog editing.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,742007))', [id]);
    if ((await c.query("SELECT 1 FROM supply.catalog_jobs WHERE source_id=$1 AND status IN ('queued','running')", [id])).rowCount) fail(409, 'Для прайса уже выполняется обработка.');
    const job = (await c.query(`INSERT INTO supply.catalog_jobs(source_id,created_by,mode,filters)
      VALUES($1,$2,$3,$4) RETURNING *`, [id, actor.id, body.mode,
      { ...body.filters, ...(selectedIds ? { selected_count: selectedIds.length } : {}) }])).rows[0];
    const { where, values } = rowConditions(id, body.filters);
    const selection = selectedIds ? ` AND d.id=ANY($${values.push(selectedIds)}::uuid[])` : '';
    values.push(job.id);
    const inserted = await c.query(`INSERT INTO supply.catalog_job_items(job_id,draft_row_id,expected)
      SELECT $${values.length},d.id,jsonb_build_object('brand',d.data->>'brand','article',d.data->>'article',
        'article_with_separators',d.data->>'article_with_separators','name',d.data->>'name')
      FROM supply.draft_rows d WHERE ${where}${selection}`, values);
    if (selectedIds && inserted.rowCount !== selectedIds.length) {
      fail(409, 'Некоторые выбранные позиции больше не соответствуют фильтрам или принадлежат другому прайсу. Обновите список и повторите выбор.');
    }
    // Supplier aliases are proposed input, not permission to merge chains of
    // different main codes. Flag every conflicting target before any creation.
    if (body.mode === 'create') await c.query(`WITH keys AS MATERIALIZED (
      SELECT i.draft_row_id,b.id AS brand_id,catalog.strict_key(i.expected->>'article') COLLATE "C" AS main,
        k.key COLLATE "C" AS key
      FROM supply.catalog_job_items i JOIN catalog.brands b ON
        (catalog.strict_key(b.name) COLLATE "C")=(catalog.strict_key(i.expected->>'brand') COLLATE "C")
      CROSS JOIN LATERAL (SELECT DISTINCT catalog.strict_key(value) AS key FROM unnest(
        ARRAY[i.expected->>'article',i.expected->>'article_with_separators']) value
        WHERE length(catalog.strict_key(value))>0) k WHERE i.job_id=$1
    ), conflicts AS (
      SELECT brand_id,key FROM keys GROUP BY brand_id,key HAVING count(DISTINCT main)>1
    ), new_conflicts AS MATERIALIZED (
      SELECT k.draft_row_id FROM keys k JOIN conflicts x USING(brand_id,key)
      EXCEPT
      SELECT k.draft_row_id FROM keys k JOIN catalog.part_numbers n
        ON n.brand_id=k.brand_id AND n.strict_key=k.key
    ) UPDATE supply.catalog_job_items i SET outcome='conflict',
      reason='Пересечение кодов разных основных артикулов в выбранном наборе. Требуется проверка.'
      FROM new_conflicts x WHERE i.job_id=$1 AND i.draft_row_id=x.draft_row_id
        AND NOT EXISTS(SELECT 1 FROM supply.part_links l WHERE l.draft_row_id=i.draft_row_id)`, [job.id]);
    await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
      VALUES($1,'supply.catalog_job.created','success','supply.catalog_jobs',$2,$3)`, [actor.id, job.id, { source_id: id, mode: body.mode }]);
    return jobSummary(c, job.id);
  });
  endpoint('get', '/api/supplier-sources/:id/catalog-jobs', false, async (c, req) => {
    const id = uuid.parse(req.params.id); await source(c, id);
    const jobs = (await c.query('SELECT id FROM supply.catalog_jobs WHERE source_id=$1 ORDER BY created_at DESC,id DESC LIMIT 10', [id])).rows;
    const summaries = [];
    for (const job of jobs) summaries.push(await jobSummary(c, job.id));
    return { jobs: summaries.map(summary => ({ ...summary!.job, counts: summary!.counts, total: summary!.total })) };
  });
  endpoint('get', '/api/catalog-jobs/:id', false, async (c, req) => {
    const id = uuid.parse(req.params.id), q = z.strictObject({ ...pageQuery, outcome: z.enum(outcomes).optional() }).parse(req.query);
    const result = await jobSummary(c, id); if (!result) fail(404, 'Задание не найдено.');
    const condition = q.outcome ? ' AND outcome=$2' : '', values: unknown[] = q.outcome ? [id, q.outcome] : [id];
    const itemsTotal = Number((await c.query(`SELECT count(*) FROM supply.catalog_job_items WHERE job_id=$1${condition}`, values)).rows[0].count);
    const items = (await c.query(`SELECT * FROM supply.catalog_job_items WHERE job_id=$1${condition}
      ORDER BY draft_row_id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`, [...values, q.page_size, (q.page - 1) * q.page_size])).rows;
    return { ...result, items, items_total: itemsTotal, page: q.page, page_size: q.page_size };
  });
  endpoint('post', '/api/catalog-jobs/:id/cancel', true, async (c, req, _res, actor) => {
    z.strictObject({}).parse(req.body);
    const id = uuid.parse(req.params.id);
    const job = (await c.query('SELECT * FROM supply.catalog_jobs WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!job) fail(404, 'Задание не найдено.');
    if (['queued','running'].includes(job.status)) {
      await c.query("UPDATE supply.catalog_jobs SET status='cancelled',updated_at=clock_timestamp() WHERE id=$1", [id]);
      await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id)
        VALUES($1,'supply.catalog_job.cancelled','success','supply.catalog_jobs',$2)`, [actor.id, id]);
    }
    return jobSummary(c, id);
  });
}
