import type pg from 'pg';
import { applyGeneratedJob } from './generated.js';

const maxAttempts=3;

/** Only a local calculation with existing evidence; no provider or network. */
export async function processGeneratedJob(pool:pg.Pool):Promise<boolean> {
  const c=await pool.connect();
  try {
    if(!(await c.query("SELECT to_regclass('content.generation_jobs') IS NOT NULL AS ready")).rows[0].ready) return false;
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='30s'; SET LOCAL jit=off");
      // The taxonomy/part/queue lock order is also used by generated apply.
      // Never lock a job while its producer can hold the part row.
      await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
      if(!(await c.query('SELECT pg_try_advisory_xact_lock(742001,48) AS locked')).rows[0].locked) {
        await c.query('COMMIT');
        return false;
      }
      const job=(await c.query<{part_id:string;generation:string;research_pending:boolean}>(`SELECT part_id,generation,research_pending FROM content.generation_jobs j
        WHERE (research_pending OR (finished_at IS NULL AND attempts<$1 AND retry_at<=now()))
          AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)
        ORDER BY research_pending DESC,retry_at,created_at,part_id LIMIT 1`,[maxAttempts])).rows[0];
      if(!job) {
        await c.query('COMMIT');
        return false;
      }
      await c.query('SAVEPOINT apply_generated_copy');
      try {
        const applied=await applyGeneratedJob(c,job.part_id,job.generation,job.research_pending);
        if(applied!==null) {
          await c.query('SET CONSTRAINTS ALL IMMEDIATE');
          const updated=await c.query(`UPDATE content.generation_jobs SET attempts=attempts+1,applied=$2,
            finished_at=clock_timestamp(),research_pending=false WHERE part_id=$1 AND generation=$3`,[job.part_id,applied,job.generation]);
          if(updated.rowCount!==1) throw new Error('Generation job changed');
        }
      } catch(error) {
        await c.query('ROLLBACK TO SAVEPOINT apply_generated_copy');
        if((error as {code?:string}).code==='55P03') { await c.query('COMMIT'); return false; }
        await c.query(`UPDATE content.generation_jobs SET attempts=CASE WHEN research_pending THEN 1 ELSE attempts+1 END,applied=NULL,
          research_pending=false,
          retry_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '10 seconds' ELSE interval '1 minute' END,
          finished_at=CASE WHEN NOT research_pending AND attempts+1 >= $2 THEN clock_timestamp() END
          WHERE part_id=$1 AND generation=$3`,[job.part_id,maxAttempts,job.generation]);
        console.error('Не удалось сформировать описание запчасти. Изменения отменены.');
      }
      await c.query('COMMIT');
      return true;
    } catch(error) {
      await c.query('ROLLBACK');
      throw error;
    }
  } finally {c.release();}
}

export function startGeneratedWorker(pool:pg.Pool) {
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  async function tick() {
    let delay=2000;
    try {
      if(await processGeneratedJob(pool)) delay=0;
    } catch {
      console.error('Очередь формирования описаний временно недоступна.');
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
