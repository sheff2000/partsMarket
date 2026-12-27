import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Fail } from '../catalog/routes.js';
import { ruleVersion } from './assessment.js';
import { ids, inspectRework } from './rework.js';

const sorted=ids.transform(a=>a.sort());
export const rematch=z.strictObject({
  kind:z.literal('rematch'),type_id:z.uuid().transform(s=>s.toLowerCase()),
  parts:sorted,parameter_ids:sorted.optional(),
});

export async function planRematch(c:pg.PoolClient,d:z.infer<typeof rematch>,fail:Fail) {
  const ready=await c.query(`SELECT FROM pg_constraint WHERE conrelid='specs.action_items'::regclass
    AND conname='rematch_first_revision'`);
  if(!ready.rowCount) fail(409,'Для создания черновиков по словарю нужна миграция 0043.');
  await c.query(`SELECT p.id FROM specs.parameters p JOIN specs.type_parameters t ON t.parameter_id=p.id
    WHERE t.type_id=$1 AND p.merged_into IS NULL AND p.deleted_at IS NULL ORDER BY p.id FOR SHARE OF p`,[d.type_id]);
  const {matches,skipped}=await inspectRework(c,{...d,limit:100});
  const items=[...matches,...skipped];
  const summary={parts:d.parts.length,changed:matches.length,skipped:skipped.length,
    exact:matches.length,legacy:0,shown:0,hidden:0};
  const token=createHash('sha256').update(JSON.stringify([ruleVersion,d,items])).digest('hex');
  return {kind:d.kind,rule:ruleVersion,token,summary,items,matches};
}

type RematchValues={matches:{part_id:string;parameter_id:string;value_after:string;run_id:string;
  sources:({id?:string;revision:string|null}|null)[]}[]};
export async function saveRematched(c:pg.PoolClient,plan:RematchValues,
    actor:string,action:string,fail:Fail) {
  const data=JSON.stringify(plan.matches.map(i=>({part_id:i.part_id,parameter_id:i.parameter_id,
    value:i.value_after,run_id:i.run_id,sources:i.sources.map(s=>({id:s!.id,revision:s!.revision}))})));
  const input=`WITH input AS (SELECT * FROM jsonb_to_recordset($1::jsonb)
    AS i(part_id uuid,parameter_id uuid,value text,run_id uuid,sources jsonb))`;
  const inserted=await c.query(`${input} INSERT INTO specs.part_values
    (part_id,parameter_id,kind,state,value,brand_id,brand_name,number,updated_by,run_id)
    SELECT i.part_id,i.parameter_id,f.kind,'known',i.value,r.brand_id,r.brand,r.number,$2,i.run_id
    FROM input i JOIN specs.active_parameters f ON f.id=i.parameter_id
    JOIN enrichment.runs r ON r.id=i.run_id AND r.part_id=i.part_id
    ON CONFLICT DO NOTHING`,[data,actor]);
  if(inserted.rowCount!==plan.matches.length) fail(409,'Состав черновиков изменился. Повторите расчёт.');
  const sources=await c.query(`${input} INSERT INTO specs.value_sources(part_id,parameter_id,source_id,source_revision)
    SELECT i.part_id,i.parameter_id,s.id,s.revision FROM input i
    CROSS JOIN LATERAL jsonb_to_recordset(i.sources) AS ref(id uuid,revision bigint)
    JOIN evidence.part_sources s ON s.id=ref.id AND s.part_id=i.part_id AND s.revision=ref.revision
      AND s.decision<>'rejected'`,[data]);
  if(sources.rowCount!==plan.matches.reduce((n,i)=>n+i.sources.length,0))
    fail(409,'Источники изменились. Повторите расчёт.');
  await c.query(`${input} INSERT INTO specs.action_items
    (action_id,kind,part_id,parameter_id,revision_before,revision_after,evidence_level,run_id)
    SELECT $2,'rematch',part_id,parameter_id,NULL,1,'exact',run_id FROM input`,[data,action]);
}
