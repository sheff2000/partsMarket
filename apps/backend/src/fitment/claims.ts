import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

const text=(n:number)=>z.string().trim().max(n).refine(v=>!v.includes('\0')).transform(s=>s.replace(/\s+/g,' '));
const year=z.union([z.literal(''),z.string().regex(/^\d{4}$/).refine(v=>Number(v)>=1886 && Number(v)<=2200)]);
const production=z.union([z.literal(''),z.iso.date(),z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)]);
export const vehicleName=text(100).refine(v=>/[\p{L}\p{N}]/u.test(v));
export const claimFields={
  make:vehicleName,model:vehicleName,generation:text(100),modification:text(160),
  year_from:year,year_to:year,market:text(100),verdict:z.enum(['fits','excluded','uncertain']),note:text(1200),
  production_from:production,production_to:production,engine:text(160),body:text(120),trim:text(160),
  transmission:text(100),drive:text(100),equipment:text(400),
};
export const claim=z.strictObject(claimFields).refine(d=>
  (!d.year_from || !d.year_to || (d.year_from<=d.year_to && +d.year_to- +d.year_from<60)) &&
  (!d.production_from || !d.production_to || d.production_from<=d.production_to.padEnd(10,'9')));
export type Claim=z.infer<typeof claim>;

// Provider schema only uses required strings. Validate rows separately to keep valid siblings.
export const proposed=z.strictObject({
  make:z.string(),model:z.string(),generation:z.string(),modification:z.string(),
  year_from:z.string(),year_to:z.string(),market:z.string(),verdict:claimFields.verdict,note:z.string(),
  production_from:z.string(),production_to:z.string(),engine:z.string(),body:z.string(),trim:z.string(),
  transmission:z.string(),drive:z.string(),equipment:z.string(),source_url:z.string(),
});
export function conditions(d:Claim) {
  const {make,model,year_from,year_to,verdict,note,...details}=d;
  return Object.fromEntries(Object.entries(details).filter(([,value])=>value));
}

type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
export async function saveLeads(c:pg.PoolClient,run:Run,rows:(Claim & {source_url:string})[]) {
  let saved=0;
  for(const {source_url,...d} of rows) {
    const details=conditions(d);
    // Overlapping source intervals must not reopen an already reviewed year.
    const key=createHash('sha256').update(JSON.stringify([d.verdict,details,d.note]).toLowerCase()).digest('hex');
    const result=await c.query(`INSERT INTO fitment.claims(part_id,source_id,source_revision,make,model,model_year,
      source_year_from,source_year_to,verdict,note,details,run_id,proposal_key,updated_by)
      SELECT part_id,id,revision,$3,$4,yr,$5,$6,$7,$8,$9,$10,
        jsonb_build_array(vehicles.name_key($3),vehicles.name_key($4),yr,$11::text)::text,$12
      FROM evidence.part_sources LEFT JOIN LATERAL generate_series($5::int,$6::int) yr ON true
      WHERE part_id=$1 AND url=$2 AND decision<>'rejected' AND brand_id=$13
        AND catalog.strict_key(brand_name)=catalog.strict_key($14) AND catalog.strict_key(number)=catalog.strict_key($15)
      ON CONFLICT DO NOTHING`,[run.part_id,source_url,d.make,d.model,d.year_from||null,d.year_to||null,
        d.verdict,d.note,details,run.id,key,run.started_by,run.brand_id,run.brand,run.number]);
    saved+=result.rowCount??0;
  }
  return saved;
}
