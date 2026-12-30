import type pg from 'pg';
import { applyRun } from './actions.js';

const maxAttempts = 3;

/** Consume an existing result only. No search or provider credentials are needed. */
export async function processFitmentJob(pool: pg.Pool): Promise<boolean> {
  const c = await pool.connect();
  try {
    if (!(await c.query("SELECT to_regclass('fitment.jobs') IS NOT NULL AS ready")).rows[0].ready) return false;
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='30s'; SET LOCAL jit=off");
      const job = (await c.query<{run_id:string}>(`SELECT j.run_id FROM fitment.jobs j
        JOIN enrichment.runs r ON r.id=j.run_id
        WHERE j.finished_at IS NULL AND j.attempts<$1 AND j.retry_at<=now()
          AND r.block='fitment' AND r.status='completed' AND r.origin IN ('api','codex_mcp')
          AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
        ORDER BY j.retry_at,j.created_at,j.run_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`, [maxAttempts])).rows[0];
      if (!job) {
        await c.query('COMMIT');
        return false;
      }
      // Keep the job lock while undoing a failed application, including deferred checks.
      await c.query('SAVEPOINT apply_fitment');
      try {
        const applied = await applyRun(c, job.run_id);
        if(applied===null) { await c.query('COMMIT'); return false; }
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        await c.query(`UPDATE fitment.jobs SET attempts=attempts+1,applied=$2,
          finished_at=clock_timestamp() WHERE run_id=$1`, [job.run_id,applied]);
      } catch(error) {
        await c.query('ROLLBACK TO SAVEPOINT apply_fitment');
        if((error as {code?:string}).code==='55P03') { await c.query('COMMIT'); return false; }
        await c.query(`UPDATE fitment.jobs SET attempts=attempts+1,applied=NULL,
          retry_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '10 seconds' ELSE interval '1 minute' END,
          finished_at=CASE WHEN attempts+1 >= $2 THEN clock_timestamp() END WHERE run_id=$1`,
          [job.run_id,maxAttempts]);
        console.error('Не удалось применить результаты подбора автомобилей. Изменения отменены.');
      }
      await c.query('COMMIT');
      return true;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    }
  } finally {
    c.release();
  }
}

export function startFitmentWorker(pool: pg.Pool) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function tick() {
    let delay = 2000;
    try {
      if (await processFitmentJob(pool)) delay = 0;
    } catch {
      console.error('Очередь подбора автомобилей временно недоступна.');
      delay = 10000;
    }
    if (!stopped) {
      timer = setTimeout(() => { running = tick(); }, delay);
      timer.unref();
    }
  }
  let running = tick();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await running;
  };
}
