import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

export const relationKind=z.enum(['original','replaced_by','replaces','alternative','pair','hardware','required_with',
  'optional_with','same_assembly','service_kit','repair_related']);
const text=(max:number)=>z.string().trim().max(max).refine(s=>!s.includes('\0'));
export const relation=z.strictObject({
  kind:relationKind,brand:text(200).refine(Boolean),number:text(200).refine(Boolean),name:text(500),
  conditions:text(1200),reason:text(1000),quantity:z.union([z.literal(''),z.string().regex(/^[1-9]\d{0,3}$|^10000$/)]),
});
export const proposal=z.strictObject({
  kind:relationKind,brand:z.string(),number:z.string(),name:z.string(),conditions:z.string(),reason:z.string(),
  quantity:z.string(),source_url:z.string(),
});
type Run={id:string;part_id:string;brand_id:string;brand:string;number:string;started_by:string};
export async function saveRelations(c:pg.PoolClient,run:Run,rows:z.infer<typeof proposal>[]) {
  let saved=0;
  for (const item of rows) {
    // Editorial wording may vary between searches. Keep differences in direction, scope and quantity.
    const key=createHash('sha256').update(JSON.stringify([item.kind,item.brand,item.number,item.conditions,item.quantity]).toLowerCase()).digest('hex');
    const inserted=await c.query(`INSERT INTO relations.claims(part_id,source_id,source_revision,run_id,proposal_key,kind,
      brand,number,name,conditions,reason,quantity,updated_by)
      SELECT s.part_id,s.id,s.revision,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 FROM evidence.part_sources s
      WHERE s.part_id=$1 AND s.url=$2 AND s.decision<>'rejected' AND s.brand_id=$13
        AND catalog.strict_key(s.brand_name)=catalog.strict_key($14) AND catalog.strict_key(s.number)=catalog.strict_key($15)
        AND NOT EXISTS (SELECT FROM catalog.part_numbers n WHERE n.part_id=$1
          AND n.strict_key=catalog.strict_key($7) AND catalog.strict_key($6)=catalog.strict_key($14))
      ON CONFLICT DO NOTHING`,[run.part_id,item.source_url,run.id,key,item.kind,item.brand,item.number,item.name,
      item.conditions,item.reason,item.quantity||null,run.started_by,run.brand_id,run.brand,run.number]);
    saved+=inserted.rowCount??0;
  }
  return saved;
}
