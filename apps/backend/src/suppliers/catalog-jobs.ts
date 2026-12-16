import type pg from 'pg';
import { processRow } from './part-links.js';

export const linkPermissions = ['admin.access', 'suppliers.read', 'suppliers.import', 'catalog.read', 'catalog.manage'];
const retryable = (error: unknown) => ['23505', '40P01', '40001', '55P03'].includes((error as { code?: string }).code ?? '');

export async function jobSummary(c: pg.PoolClient, id: string) {
  const job = (await c.query('SELECT * FROM supply.catalog_jobs WHERE id=$1', [id])).rows[0];
  if (!job) return null;
  const grouped = (await c.query(`SELECT outcome,count(*)::int AS count FROM supply.catalog_job_items
    WHERE job_id=$1 GROUP BY outcome`, [id])).rows;
  const counts: Record<string, number> = {};
  let total = 0;
  for (const row of grouped) { counts[row.outcome] = row.count; total += row.count; }
  return { job, counts, total };
}

async function audit(c: pg.PoolClient, author: string, event: string, id: string, details: Record<string, string> = {}) {
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,$2,'success','supply.catalog_jobs',$3,$4)`, [author, event, id, details]);
}

/** One durable item per transaction. A crash rolls back just this item. */
export async function processNextCatalogJob(pool: pg.Pool): Promise<boolean> {
  const c = await pool.connect();
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await c.query('BEGIN');
        await c.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='15s'");
        // Order credential changes against work performed on behalf of the author.
        await c.query('SELECT pg_advisory_xact_lock_shared(742001,2)');
        const job = (await c.query(`SELECT * FROM supply.catalog_jobs WHERE status IN ('queued','running')
          ORDER BY updated_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
        if (!job) { await c.query('COMMIT'); return false; }
        const author = (await c.query(`SELECT u.id,COALESCE(array_agg(DISTINCT gp.permission_code)
          FILTER(WHERE gp.permission_code IS NOT NULL),'{}') AS permissions
          FROM staff.users u LEFT JOIN staff.user_groups ug ON ug.user_id=u.id
          LEFT JOIN staff.group_permissions gp ON gp.group_id=ug.group_id
          WHERE u.id=$1 AND u.status='active' AND u.deleted_at IS NULL GROUP BY u.id`, [job.created_by])).rows[0];
        if (!author || !linkPermissions.every(permission => author.permissions.includes(permission))) {
          await c.query(`UPDATE supply.catalog_jobs SET status='failed',error='У автора больше нет необходимых прав.',
            updated_at=clock_timestamp() WHERE id=$1`, [job.id]);
          await audit(c, job.created_by, 'supply.catalog_job.stopped', job.id, { reason: 'permissions' });
          await c.query('COMMIT'); return true;
        }
        const item = (await c.query(`SELECT * FROM supply.catalog_job_items WHERE job_id=$1 AND outcome='pending'
          ORDER BY draft_row_id LIMIT 1 FOR UPDATE`, [job.id])).rows[0];
        if (!item) {
          await c.query(`UPDATE supply.catalog_jobs SET status='completed',updated_at=clock_timestamp() WHERE id=$1`, [job.id]);
          await audit(c, job.created_by, 'supply.catalog_job.completed', job.id);
          await c.query('COMMIT'); return true;
        }
        await c.query('SAVEPOINT row_work');
        let result: { outcome: string; part_id?: string; reason?: string };
        try {
          result = await processRow(c, item.draft_row_id, job.created_by, { mode: job.mode, expected: item.expected });
          // Flush deferred part/number FKs inside the item savepoint.
          await c.query('SET CONSTRAINTS ALL IMMEDIATE');
          await c.query('SET CONSTRAINTS ALL DEFERRED');
        } catch (error) {
          if (retryable(error) && attempt < 2) throw error;
          await c.query('ROLLBACK TO SAVEPOINT row_work');
          result = { outcome: 'failed', reason: 'Не удалось обработать строку. Повторите после проверки данных.' };
        }
        await c.query(`UPDATE supply.catalog_job_items SET outcome=$3,part_id=$4,reason=$5
          WHERE job_id=$1 AND draft_row_id=$2`, [job.id, item.draft_row_id, result.outcome, result.part_id ?? null, result.reason ?? null]);
        await c.query(`UPDATE supply.catalog_jobs SET status=CASE WHEN EXISTS(
          SELECT 1 FROM supply.catalog_job_items WHERE job_id=$1 AND outcome='pending') THEN 'running' ELSE 'completed' END,
          updated_at=clock_timestamp() WHERE id=$1`, [job.id]);
        const finished = (await c.query('SELECT status FROM supply.catalog_jobs WHERE id=$1', [job.id])).rows[0].status === 'completed';
        if (finished) await audit(c, job.created_by, 'supply.catalog_job.completed', job.id);
        await c.query('COMMIT'); return true;
      } catch (error) {
        await c.query('ROLLBACK');
        if (retryable(error) && attempt < 2) continue;
        throw error;
      }
    }
  } finally { c.release(); }
}

/** Server-owned loop; UI polling only reads progress and does not drive work. */
export function startCatalogJobWorker(pool: pg.Pool) {
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, running: Promise<void> = Promise.resolve();
  async function tick() {
    try {
      for (let i = 0; i < 25 && !stopped; i++) if (!await processNextCatalogJob(pool)) break;
    } catch { console.error('Не удалось продолжить обработку каталога; будет повторная попытка.'); }
    finally {
      if (!stopped) { timer = setTimeout(() => { running = tick(); }, 500); timer.unref(); }
    }
  }
  running = tick();
  return async () => { stopped = true; if (timer) clearTimeout(timer); await running; };
}
