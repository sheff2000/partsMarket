import type pg from 'pg';
import { applyClassificationRun } from './automation.js';

const maxAttempts = 3;

/** Evaluate a saved observation. The worker has no provider client or credentials. */
export async function processClassificationJob(pool:pg.Pool):Promise<boolean> {
  const c=await pool.connect();
  try {
    if(!(await c.query("SELECT to_regclass('taxonomy.jobs') IS NOT NULL AS ready")).rows[0].ready) return false;
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='30s'; SET LOCAL jit=off");
      const job=(await c.query<{run_id:string}>(`SELECT j.run_id FROM taxonomy.jobs j JOIN enrichment.runs r ON r.id=j.run_id
        WHERE j.finished_at IS NULL AND j.attempts<$1 AND j.retry_at<=now()
          AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
        ORDER BY j.retry_at,j.created_at,j.run_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,[maxAttempts])).rows[0];
      if(!job) {
        await c.query('COMMIT');
        return false;
      }
      // Release the classification changes but retain the job lock on
      // failure, including a deferred constraint error.
      await c.query('SAVEPOINT apply_classification');
      try {
        const applied=await applyClassificationRun(c,job.run_id);
        if(applied===null) { await c.query('COMMIT'); return false; }
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        await c.query(`UPDATE taxonomy.jobs SET attempts=attempts+1,applied=$2,
          finished_at=clock_timestamp() WHERE run_id=$1`,[job.run_id,applied]);
      } catch(error) {
        await c.query('ROLLBACK TO SAVEPOINT apply_classification');
        if((error as {code?:string}).code==='55P03') { await c.query('COMMIT'); return false; }
        await c.query(`UPDATE taxonomy.jobs SET attempts=attempts+1,applied=NULL,
          retry_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '10 seconds' ELSE interval '1 minute' END,
          finished_at=CASE WHEN attempts+1 >= $2 THEN clock_timestamp() END WHERE run_id=$1`,[job.run_id,maxAttempts]);
        console.error('Не удалось применить классификацию. Изменения отменены.');
      }
      await c.query('COMMIT');
      return true;
    } catch(error) {
      await c.query('ROLLBACK');
      throw error;
    }
  } finally {c.release();}
}

export function startClassificationWorker(pool:pg.Pool) {
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  async function tick() {
    let delay=2000;
    try {
      if(await processClassificationJob(pool)) delay=0;
    } catch {
      console.error('Очередь классификации временно недоступна.');
      delay=10000;
    }
    if(!stopped) {
      timer=setTimeout(()=>{running=tick();},delay);
      timer.unref();
    }
  }
  let running=tick();
  return async()=>{
    stopped=true;
    if(timer) clearTimeout(timer);
    await running;
  };
}
