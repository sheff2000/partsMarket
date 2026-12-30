import type pg from 'pg';
import { applyRelationRun, attachRelationMatches } from './automation.js';
import { relationRule } from './assessment.js';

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
      const versioned=(await c.query("SELECT to_regclass('relations.latest_pending_runs') IS NOT NULL AS ready")).rows[0].ready;
      const nextJob=async()=>(await c.query<Job>(`SELECT kind,id,generation FROM (
        SELECT 'run' AS kind,j.run_id AS id,NULL::text AS generation,j.retry_at,j.created_at
        FROM relations.jobs j JOIN enrichment.runs r ON r.id=j.run_id
        WHERE j.finished_at IS NULL AND j.attempts<$1 AND j.retry_at<=now()
          AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
        UNION ALL
        SELECT 'match',part_id,generation::text,retry_at,created_at FROM relations.match_jobs j
        WHERE finished_at IS NULL AND attempts<$1 AND retry_at<=now()
          AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=j.part_id AND d.deferred_at IS NOT NULL)
      ) q ORDER BY retry_at,created_at,kind,id LIMIT 1`,[maxAttempts])).rows[0];
      let job=await nextJob();
      // Old processes can finish their pre-upgrade jobs without a rule tag.
      // Reopen only current, still untouched observations, including after
      // the migration was applied while an older server was still running.
      const requeued=!job && versioned?(await c.query('SELECT relations.requeue_latest_pending() AS queued')).rows[0].queued:0;
      if(requeued) job=await nextJob();
      if(!job) {
        await c.query('COMMIT');
        // retry_at is written at clock_timestamp(); the transaction's now()
        // can be earlier. Return work so the next iteration starts promptly.
        return requeued>0;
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
          const tagged=job.kind==='run' && versioned;
          const args=job.kind==='run'?(tagged?[job.id,applied,relationRule]:[job.id,applied]):[job.id,applied,job.generation];
          const updated=await c.query(`UPDATE ${table} SET attempts=attempts+1,applied=$2,
            finished_at=clock_timestamp()${tagged?',evaluated_rule=$3':''} WHERE ${key}`,args);
          if(updated.rowCount!==1) throw new Error('Relation job changed');
        }
      } catch(error) {
        // Undo every claim and journal row before recording a local retry.
        await c.query('ROLLBACK TO SAVEPOINT relation_work');
        if((error as {code?:string}).code==='55P03') { await c.query('COMMIT'); return false; }
        const tagged=job.kind==='run' && versioned;
        const args=job.kind==='run'?(tagged?[job.id,maxAttempts,relationRule]:[job.id,maxAttempts]):[job.id,maxAttempts,job.generation];
        await c.query(`UPDATE ${table} SET attempts=attempts+1,applied=NULL,
          retry_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '10 seconds' ELSE interval '1 minute' END,
          finished_at=CASE WHEN attempts+1 >= $2 THEN clock_timestamp() END
          ${tagged?',evaluated_rule=CASE WHEN attempts+1 >= $2 THEN $3 END':''} WHERE ${key}`,args);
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

// Explicit local backfill takes the same graph/identity locks as the worker.
// It does not depend on which process marked a pre-upgrade queue job finished.
export async function applyRelationBacklog(pool:pg.Pool) {
  const ids=(await pool.query<{run_id:string}>(`SELECT run_id FROM relations.latest_pending_runs r
    WHERE NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=r.part_id AND d.deferred_at IS NOT NULL)
    ORDER BY run_id`)).rows;
  let applied=0;
  const failed:string[]=[];
  for(const {run_id} of ids) {
    const c=await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL jit=off");
      await c.query('SELECT pg_advisory_xact_lock(742001,19)');
      const count=await applyRelationRun(c,run_id);
      if(count===null) { await c.query('COMMIT'); continue; }
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      await c.query(`INSERT INTO relations.jobs(run_id,attempts,finished_at,applied,evaluated_rule)
        VALUES($1,1,clock_timestamp(),$2,$3)
        ON CONFLICT(run_id) DO UPDATE SET attempts=relations.jobs.attempts+1,
          finished_at=clock_timestamp(),applied=excluded.applied,evaluated_rule=excluded.evaluated_rule`,
        [run_id,count,relationRule]);
      await c.query('COMMIT');
      applied+=count;
    } catch {
      await c.query('ROLLBACK');
      failed.push(run_id);
    } finally {
      c.release();
    }
  }
  return {runs:ids.length,applied,failed};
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
