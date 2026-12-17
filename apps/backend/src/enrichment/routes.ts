import type pg from 'pg';
import { z } from 'zod';
import type { Route, Fail, Audit } from '../catalog/routes.js';
import type { Credentials } from './credentials.js';
import { searchPart, SearchError, type SearchInput } from './search.js';

export type ResearchOptions = { credentials: Credentials; request?: typeof fetch };
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/);
const settings = z.strictObject({
  revision, model: z.string().trim().regex(/^gpt-[a-zA-Z0-9.-]{1,76}$/),
  enabled: z.boolean(), daily_limit: z.int().min(1).max(1000),
  key: z.string().trim().regex(/^sk-[a-zA-Z0-9_-]{12,500}$/).optional(),
});
const launch = z.strictObject({
  block: z.enum(['text','classification']), language: z.enum(['uk','ru','en']),
  part_revision: revision, brand_revision: revision, settings_revision: revision,
});

async function execute(pool: pg.Pool, run: SearchInput & { id: string }, key: string, request?: typeof fetch) {
  try {
    const { result, usage } = await searchPart(run, key, request);
    await pool.query(`UPDATE enrichment.runs SET result=$2,usage=$3,status='completed',finished_at=clock_timestamp()
      WHERE id=$1 AND status='running'`, [run.id,result,usage]);
  } catch (error) {
    // Never persist raw provider errors, HTTP headers or credentials.
    const message = error instanceof SearchError ? error.message : error instanceof Error && error.name === 'TimeoutError'
      ? 'Превышено время ожидания OpenAI.' : 'Не удалось получить или проверить ответ OpenAI.';
    await pool.query(`UPDATE enrichment.runs SET error=$2,status='failed',finished_at=clock_timestamp()
      WHERE id=$1 AND status='running'`, [run.id,message]);
  }
}

const today = `SELECT count(*)::int AS used FROM enrichment.runs WHERE started_at>=date_trunc('day',now(),'Europe/Kyiv')`;
const authorize = (permissions: string[]) => permissions.includes('catalog.read') && permissions.includes('catalog.manage');
export function registerResearch(route: Route, fail: Fail, audit: Audit, pool: pg.Pool, options: ResearchOptions) {
  const { credentials } = options;
  const base = '/api/research';
  route('get', base + '/settings', 'catalog.read', async (c,_req,_res,actor) => {
    const row = (await c.query('SELECT * FROM enrichment.settings')).rows[0];
    return { model: row.model, daily_limit: row.daily_limit, enabled: row.enabled, revision: row.revision,
      configured: Boolean(await credentials.read()), editable_key: Boolean(credentials.save),
      used: (await c.query(today)).rows[0].used, admin: actor.superAdmin && authorize(actor.permissions) };
  });
  route('put', base + '/settings', 'catalog.manage', async (c,req,_res,actor) => {
    if (!actor.superAdmin || !authorize(actor.permissions)) fail(403);
    const d = settings.parse(req.body);
    const row = (await c.query('SELECT revision FROM enrichment.settings FOR UPDATE')).rows[0];
    if (row.revision !== d.revision) fail(409, 'Настройки изменились. Обновите страницу.');
    if (d.key && !credentials.save) fail(400, 'Ключ задан в окружении сервера.');
    if (d.enabled && !d.key && !await credentials.read()) fail(400, 'Для включения нужен ключ OpenAI.');
    await c.query('UPDATE enrichment.settings SET enabled=$1,model=$2,daily_limit=$3,revision=revision+1',
      [d.enabled,d.model,d.daily_limit]);
    await audit(c,actor,'enrichment.settings.updated','enrichment.settings','default','success',
      { model: d.model, daily_limit: String(d.daily_limit), enabled: String(d.enabled), key_changed: String(!!d.key) });
    if (d.key) await credentials.save!(d.key);
    return { ok: true };
  });

  const path = base + '/parts/:id';
  route('get', path, 'catalog.read', async (c,req) => {
    const id = z.uuid().parse(req.params.id);
    const { page } = z.strictObject({ page: z.coerce.number().int().min(1).max(1000000).default(1) }).parse(req.query);
    const rows = (await c.query(`SELECT r.*,u.display_name AS author,
      (r.brand_id<>p.brand_id OR catalog.strict_key(r.brand)<>catalog.strict_key(b.name)
       OR catalog.strict_key(r.number)<>n.strict_key) AS stale,
      (r.status='running' AND r.started_at<now()-interval '3 minutes') AS expired
      FROM enrichment.runs r JOIN staff.users u ON u.id=r.started_by JOIN catalog.parts p ON p.id=r.part_id
      JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE r.part_id=$1 ORDER BY r.started_at DESC, r.id DESC LIMIT 11 OFFSET $2`, [id,(page-1)*10])).rows;
    return { runs: rows.slice(0,10), more: rows.length > 10 };
  });
  route('post', path, 'catalog.manage', async (c,req,res,actor) => {
    if (!authorize(actor.permissions)) fail(403);
    const id = z.uuid().parse(req.params.id), d = launch.parse(req.body);
    const config = (await c.query('SELECT * FROM enrichment.settings FOR UPDATE')).rows[0];
    if (config.revision !== d.settings_revision) fail(409, 'Настройки ИИ изменились. Обновите страницу.');
    const key = await credentials.read();
    if (!config.enabled || !key) fail(400, 'Настройте и включите поиск ИИ.');
    const row = (await c.query(`SELECT p.brand_id,p.revision,b.name AS brand,b.revision AS brand_revision,n.number
      FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
      WHERE p.id=$1`, [id])).rows[0];
    if (!row) fail(404, 'Запчасть не найдена.');
    if (row.revision !== d.part_revision || row.brand_revision !== d.brand_revision) fail(409, 'Данные детали изменились.');
    if ((await c.query(today)).rows[0].used >= config.daily_limit) fail(429, 'Достигнут дневной лимит запусков.');
    await c.query(`UPDATE enrichment.runs SET status='failed',error='Запуск прерван.',finished_at=clock_timestamp()
      WHERE status='running' AND started_at<now()-interval '3 minutes'`);
    const run = (await c.query(`INSERT INTO enrichment.runs(part_id,brand_id,brand,number,block,language,model,started_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING *`,
      [id,row.brand_id,row.brand,row.number,d.block,d.block === 'classification' ? 'ru' : d.language,config.model,actor.id])).rows[0];
    if (!run) fail(409, 'Поиск в этом блоке уже выполняется.');
    await audit(c,actor,'enrichment.run.started','enrichment.runs',run.id,'success',{ part_id: id, block: d.block, model: config.model });
    // Dispatch only once, after committing the quota reservation and releasing row locks.
    res.locals.afterCommit = () => execute(pool,run,key,options.request);
    return { id: run.id };
  });
  route('post', path + '/:run/dismiss', 'catalog.manage', async (c,req,_res,actor) => {
    if (!authorize(actor.permissions)) fail(403);
    const id = z.uuid().parse(req.params.id), run = z.uuid().parse(req.params.run);
    const result = await c.query(`UPDATE enrichment.runs SET dismissed_by=$3,dismissed_at=clock_timestamp()
      WHERE id=$1 AND part_id=$2 AND status='completed' AND dismissed_by IS NULL`, [run,id,actor.id]);
    if (!result.rowCount) fail(409, 'Результат недоступен или уже отклонён.');
    await audit(c,actor,'enrichment.run.dismissed','enrichment.runs',run,'success',{ part_id: id });
    return { ok: true };
  });
}
