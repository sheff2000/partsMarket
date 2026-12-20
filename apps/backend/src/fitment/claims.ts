import { matchVehicles } from './vocabulary.js';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

const text=(n:number)=>z.string().trim().max(n).refine(v=>!v.includes('\0')).transform(s=>s.replace(/\s+/g,' '));
const year=z.union([z.literal(''),z.string().regex(/^\d{4}$/).refine(v=>Number(v)>=1886 && Number(v)<=2200)]);
const production=z.union([z.literal(''),z.iso.date(),z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)]);
export const claimFields={
  make:text(100).refine(Boolean),model:text(100).refine(Boolean),generation:text(100),modification:text(160),
  year_from:year,year_to:year,market:text(100),verdict:z.enum(['fits','excluded','uncertain']),note:text(1200),
  production_from:production,production_to:production,engine:text(160),body:text(120),trim:text(160),
  transmission:text(100),drive:text(100),equipment:text(400),
};
export const claim=z.strictObject(claimFields).refine(d=>
  (!d.year_from || !d.year_to || d.year_from<=d.year_to) &&
  (!d.production_from || !d.production_to || d.production_from<=d.production_to.padEnd(10,'9')));
export type Claim=z.infer<typeof claim>;

// Provider schema only uses required strings. Validate rows separately to keep valid siblings.
export const proposed=z.strictObject({
  make:z.string(),model:z.string(),generation:z.string(),modification:z.string(),
  year_from:z.string(),year_to:z.string(),market:z.string(),verdict:claimFields.verdict,note:z.string(),
  production_from:z.string(),production_to:z.string(),engine:z.string(),body:z.string(),trim:z.string(),
  transmission:z.string(),drive:z.string(),equipment:z.string(),source_url:z.string(),
});
export function claimValues(d:Claim) {
  const {make,model,generation,modification,year_from,year_to,market,verdict,note,...details}=d;
  return [make,model,generation,modification,year_from||null,year_to||null,market,verdict,note,details];
}
// Split only explicit comma lists of short factory codes. A slash can be part
// of a trim, a comma can be decimal, and free text needs the manual split.
export function prepareTrims<T extends Claim>(row:T):T[] {
  const names=row.trim.split(',').map(n=>n.trim());
  if(names.length<2 || names.length>8 || new Set(names).size!==names.length ||
    !names.every(n=>/^[A-Z][A-Z0-9-]{0,7}$/.test(n))) return [row];
  return names.map(trim=>({...row,trim,modification:row.modification.replace(row.trim,trim)}));
}

type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
export async function saveLeads(c:pg.PoolClient,run:Run,rows:(Claim & {source_url:string})[]) {
  let saved=0;
  for(const {lead:{source_url,...d},market_key,trim_key} of await matchVehicles(c,rows.flatMap(prepareTrims))) {
    const values=claimValues(d);
    // The spelling used for display can change when the directory grows.
    const identity=claimValues({...d,market:market_key,trim:trim_key});
    const key=createHash('sha256').update(JSON.stringify([...identity.slice(0,8),identity[9]]).toLowerCase()).digest('hex');
    const range=!!d.year_from && !!d.year_to && d.year_from!==d.year_to;
    const result=await c.query(`INSERT INTO fitment.claims(part_id,source_id,source_revision,make,model,generation,modification,
      year_from,year_to,market,verdict,note,details,run_id,proposal_key,updated_by,source_year_from,source_year_to)
      SELECT part_id,id,revision,$3,$4,$5,$6,coalesce(yr,$7::int),coalesce(yr,$8::int),$9,$10,$11,$12,$13,
        CASE WHEN $19 THEN $14::text||':'||yr ELSE $14 END,$15,
        CASE WHEN $19 THEN $7::int END,CASE WHEN $19 THEN $8::int END
      FROM evidence.part_sources LEFT JOIN LATERAL generate_series($7::int,$8::int) yr ON true
      WHERE part_id=$1 AND url=$2 AND decision<>'rejected' AND brand_id=$16
        AND catalog.strict_key(brand_name)=catalog.strict_key($17) AND catalog.strict_key(number)=catalog.strict_key($18)
      ON CONFLICT DO NOTHING`,[run.part_id,source_url,...values,run.id,key,run.started_by,run.brand_id,run.brand,run.number,range]);
    saved+=result.rowCount??0;
  }
  return saved;
}
