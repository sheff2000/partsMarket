import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Fail } from '../catalog/routes.js';
import { fitmentRule } from './assessment.js';
import { fitmentPage } from './report.js';
import { buyerFitment } from './wording.js';

export const fitmentSelection=z.strictObject({
  parts:z.array(z.uuid().transform(id=>id.toLowerCase())).min(1).max(100)
    .refine(ids=>new Set(ids).size===ids.length).transform(ids=>ids.sort()),
});

// Planning and eventual execution must see the whole annual pair, including
// rows that will never be selected. The caller controls transaction and locks.
export async function planFitment(c:pg.PoolClient,ids:string[],fail:Fail,runId?:string) {
  const parts=(await c.query(`SELECT p.id,p.revision,p.brand_id,b.name AS brand,b.revision AS brand_revision,n.number
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE p.id=ANY($1::uuid[]) ORDER BY p.id`,[ids])).rows;
  if(parts.length!==ids.length) fail(404,'Состав выборки изменился. Проверьте выбранные детали.');
  const {groups,rows}=await fitmentPage(c,ids);
  const byId=new Map(rows.map(r=>[r.id,r]));
  const cars=new Set<string>(),models=new Set<string>(),makes=new Set<string>();
  const candidates=[],exceptions=[];
  for(const g of groups) {
    const first=byId.get(g.first)!;
    const identity={part_id:g.part,make:first.display_make,model:first.display_model,model_year:g.year};
    if(g.outcome!=='ready') {
      exceptions.push({...identity,outcome:g.outcome,reasons:g.reasons});
      continue;
    }
    if(!g.existing) cars.add(JSON.stringify([g.make,g.model,g.year]));
    if(g.make.startsWith('name:')) makes.add(g.make);
    if(g.model.startsWith('name:')) models.add(JSON.stringify([g.make,g.model]));
    // Automatic jobs may only apply their own evidence. Other runs can
    // veto the group, but their drafts must not ride along with this job.
    const bundles=g.conditions.map(b=>({...b,claims:b.claims.filter(id=>!runId || byId.get(id)?.run_id===runId)}))
      .filter(b=>b.claims.length>0);
    if(!bundles.length) continue;
    const texts=bundles.map(b=>buyerFitment(b.details,g.reminder));
    candidates.push({...identity,vehicle_id:first.matched_vehicle,certainty:'check' as const,
      sources:new Set(bundles.flatMap(b=>b.sources)).size,copy_review:texts.some(t=>t.needs_review),
      ru:texts.map(t=>t.ru),uk:texts.map(t=>t.uk),reminder:g.reminder,
      claims:bundles.flatMap((b,i)=>b.claims.map(id=>({id,copy:texts[i]!})))});
  }
  const summary={parts:parts.length,ready:candidates.length,exceptions:exceptions.length,
    existing:candidates.filter(item=>item.vehicle_id!==null).length,
    new_makes:makes.size,new_models:models.size,new_cars:cars.size};
  const token=createHash('sha256').update(JSON.stringify([fitmentRule,parts,rows,candidates,exceptions])).digest('hex');
  const items=candidates.map(({claims,...item})=>item);
  return {preview:{rule:fitmentRule,token,summary,items,exceptions},candidates};
}
