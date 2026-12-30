import type pg from 'pg';
import { applySavedSpecifications } from './automation.js';

const maxAttempts=3;

/** Evaluate saved observations locally, without a provider or web search. */
export async function processSpecificationJob(pool:pg.Pool):Promise<boolean> {
  const c=await pool.connect();
  try {
    if(!(await c.query("SELECT to_regclass('specs.jobs') IS NOT NULL AS ready")).rows[0].ready) return false;
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='30s'; SET LOCAL jit=off; SET LOCAL partsmarket.specification_worker='on'");
      // No queue row is locked until catalogue and dictionary locks have
      // been acquired. A concurrent requeue increments the generation.
      const lock=(await c.query<{locked:boolean}>('SELECT pg_try_advisory_xact_lock(742001,61) AS locked')).rows[0];
      if(!lock?.locked) {
        await c.query('COMMIT');
        return false;
      }
      const job=(await c.query<{part_id:string;generation:string}>(`SELECT part_id,generation::text FROM specs.jobs j
        WHERE finished_at IS NULL AND attempts<$1 AND retry_at<=now()
          AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)
        ORDER BY retry_at,created_at,part_id LIMIT 1`,[maxAttempts])).rows[0];
      if(!job) {
        await c.query('COMMIT');
        return false;
      }
      await c.query('SAVEPOINT apply_specification');
      try {
        const result=await applySavedSpecifications(c,job.part_id);
        if(result===null) { await c.query('COMMIT'); return false; }
        await c.query('SET CONSTRAINTS ALL IMMEDIATE');
        const done=await c.query(`UPDATE specs.jobs SET attempts=attempts+1,
          applied=$2,finished_at=clock_timestamp(),last_run_id=$4,needs_review=$5
          WHERE part_id=$1 AND generation=$3`,
          [job.part_id,result.applied,job.generation,result.last_run_id,result.needs_review]);
        if(done.rowCount!==1) throw new Error('Specification request changed');
      } catch(error) {
        await c.query('ROLLBACK TO SAVEPOINT apply_specification');
        if((error as {code?:string}).code==='55P03') { await c.query('COMMIT'); return false; }
        const retry=await c.query(`UPDATE specs.jobs SET attempts=attempts+1,applied=NULL,
          retry_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '10 seconds' ELSE interval '1 minute' END,
          finished_at=CASE WHEN attempts+1 >= $2 THEN clock_timestamp() END
          WHERE part_id=$1 AND generation=$3`,[job.part_id,maxAttempts,job.generation]);
        if(retry.rowCount) console.error('Не удалось применить характеристики. Изменения отменены.');
      }
      await c.query('COMMIT');
      return true;
    } catch(error) {
      await c.query('ROLLBACK');
      throw error;
    }
  } finally {c.release();}
}

export function startSpecificationWorker(pool:pg.Pool) {
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  async function tick() {
    let delay=2000;
    try {
      if(await processSpecificationJob(pool)) delay=0;
    } catch {
      console.error('Очередь характеристик временно недоступна.');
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
