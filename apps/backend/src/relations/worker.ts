import type pg from 'pg';
import { applyRelationRun, attachRelationMatches } from './automation.js';

const maxAttempts=3;
type Job =
  | {kind:'run';id:string;generation:null}
  | {kind:'match';id:string;generation:string};

/** Process only results and identities already in the database. */
export async function processRelationJob(pool:pg.Pool):Promise<boolean> {
  const c=await pool.connect();
  try {
    if(!(await c.query("SELECT to_regclass('relations.jobs') IS NOT NULL AS ready")).rows[0].ready) return false;
    await c.query('BEGIN');
    try {
      await c.query("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='30s'; SET LOCAL jit=off");
      // Serialize graph operations even when several workers are started.
      // In particular, never hold a match job while acquiring catalogue locks.
      const lock=(await c.query<{locked:boolean}>('SELECT pg_try_advisory_xact_lock(742001,19) AS locked')).rows[0];
      if(!lock?.locked) {
        await c.query('COMMIT');
        return false;
      }
      const job=(await c.query<Job>(`SELECT kind,id,generation FROM (
        SELECT 'run' AS kind,run_id AS id,NULL::text AS generation,retry_at,created_at
        FROM relations.jobs WHERE finished_at IS NULL AND attempts<$1 AND retry_at<=now()
        UNION ALL
        SELECT 'match',part_id,generation::text,retry_at,created_at FROM relations.match_jobs
        WHERE finished_at IS NULL AND attempts<$1 AND retry_at<=now()
      ) q ORDER BY retry_at,created_at,kind,id LIMIT 1`,[maxAttempts])).rows[0];
      if(!job) {
        await c.query('COMMIT');
        return false;
      }
      if(job.kind==='run' && !(await c.query(`SELECT FROM relations.jobs
        WHERE run_id=$1 AND finished_at IS NULL AND attempts<$2 AND retry_at<=now()
        FOR UPDATE SKIP LOCKED`,[job.id,maxAttempts])).rowCount) {
        await c.query('COMMIT');
        return false;
      }
      await c.query('SAVEPOINT relation_work');
      const table=job.kind==='run'?'relations.jobs':'relations.match_jobs';
      const key=job.kind==='run'?'run_id=$1':'part_id=$1 AND generation=$3';
      try {
        const applied=job.kind==='run'?await applyRelationRun(c,job.id):
          await attachRelationMatches(c,job.id,job.generation);
        if(applied!==null) {
          await c.query('SET CONSTRAINTS ALL IMMEDIATE');
          const args=job.kind==='run'?[job.id,applied]:[job.id,applied,job.generation];
          const updated=await c.query(`UPDATE ${table} SET attempts=attempts+1,applied=$2,
            finished_at=clock_timestamp() WHERE ${key}`,args);
          if(updated.rowCount!==1) throw new Error('Relation job changed');
        }
      } catch {
        // Undo every claim and journal row before recording a local retry.
        await c.query('ROLLBACK TO SAVEPOINT relation_work');
        const args=job.kind==='run'?[job.id,maxAttempts]:[job.id,maxAttempts,job.generation];
        await c.query(`UPDATE ${table} SET attempts=attempts+1,applied=NULL,
          retry_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '10 seconds' ELSE interval '1 minute' END,
          finished_at=CASE WHEN attempts+1 >= $2 THEN clock_timestamp() END WHERE ${key}`,args);
        console.error('Не удалось применить результаты связей запчастей. Изменения отменены.');
      }
      await c.query('COMMIT');
      return true;
    } catch(error) {
      await c.query('ROLLBACK');
      throw error;
    }
  } finally {c.release();}
}

export function startRelationWorker(pool:pg.Pool) {
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  async function tick() {
    let delay=2000;
    try {
      if(await processRelationJob(pool)) delay=0;
    } catch {
      console.error('Очередь связей запчастей временно недоступна.');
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
