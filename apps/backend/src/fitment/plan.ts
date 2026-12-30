import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { Fail } from '../catalog/routes.js';
import { buyerHint, checkedGuidance, type ReviewedNote } from './guidance.js';
import { reminder } from './notes.js';
import { assessFitment, classifyNote, fitmentRule } from './assessment.js';
import { fitmentPage } from './report.js';
import { buyerFitment } from './wording.js';

export const fitmentSelection=z.strictObject({
  parts:z.array(z.uuid().transform(id=>id.toLowerCase())).min(1).max(100)
    .refine(ids=>new Set(ids).size===ids.length).transform(ids=>ids.sort()),
});

// Planning and eventual execution must see the whole annual pair, including
// rows that will never be selected. The caller controls transaction and locks.
export async function planFitment(c:pg.PoolClient,ids:string[],fail:Fail,runId?:string,reviewed?:ReadonlyMap<string,ReviewedNote>) {
  const parts=(await c.query(`SELECT p.id,p.revision,p.brand_id,b.name AS brand,b.revision AS brand_revision,n.number
    FROM catalog.parts p JOIN catalog.brands b ON b.id=p.brand_id
    JOIN catalog.part_numbers n ON n.id=p.primary_number_id WHERE p.id=ANY($1::uuid[]) ORDER BY p.id`,[ids])).rows;
  if(parts.length!==ids.length) fail(404,'Состав выборки изменился. Проверьте выбранные детали.');
  const {groups:original,rows,suspect}=await fitmentPage(c,ids);
  let groups=original;
  if(reviewed) {
    // A review is scoped to exact claim IDs. It cannot bring along a ready
    // neighbour or resolve a blocker other than an old free-form note and
    // the explicitly reviewed model-year provenance of that observation.
    const eligible=new Set(original.filter(g=>g.outcome==='review' &&
      g.reasons.length===2 && g.reasons.includes('note') && g.reasons.includes('findings')).map(g=>g.first));
    const targets=new Set<string>();
    for(const r of rows) if(reviewed.has(r.id)) {
      if(r.page!=='exact' || classifyNote(r)!=='unresolved' || Object.keys(r.guidance??{}).length ||
        !reviewed.get(r.id)!.year_basis)
        fail(409,'Изменилось основание для разбора заметки.');
      targets.add(r.id);
    }
    groups=assessFitment(rows,suspect,reviewed).filter(g=>eligible.has(g.first)
      && g.conditions.some(b=>b.claims.some(id=>targets.has(id))));
    const matched=new Set(groups.filter(g=>g.outcome==='ready').flatMap(g=>g.conditions.flatMap(b=>b.claims)));
    if(runId || matched.size!==targets.size || targets.size!==reviewed.size || [...targets].some(id=>!matched.has(id)))
      fail(409,'Не все заметки проверены или изменилась применяемость.');
  }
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
    // Automatic jobs may only apply their own evidence. Other runs can
    // veto the group, but their drafts must not ride along with this job.
    const bundles=g.conditions.map(b=>({...b,claims:b.claims.filter(id=>!runId || byId.get(id)?.run_id===runId)}))
      .filter(b=>b.claims.length>0);
    if(!bundles.length) continue;
    if(!g.existing) cars.add(JSON.stringify([g.make,g.model,g.year]));
    if(g.make.startsWith('name:')) makes.add(g.make);
    if(g.model.startsWith('name:')) models.add(JSON.stringify([g.make,g.model]));
    const selected=bundles.flatMap(b=>b.claims.map(id=>byId.get(id)!));
    const check=runId?reminder(selected.map(classifyNote)):g.reminder;
    const texts=bundles.map(b=>{
      const hints=b.claims.map(id=>reviewed?.get(id)??checkedGuidance(byId.get(id)!)!);
      const details={...b.details};
      // For reviewed historical data these two templates replace the full
      // equipment description, including a private attribution or instruction.
      if(reviewed && details.equipment) {
        const equipment=details.equipment;
        const hook=/^С буксировочным крюком по данным [\p{L}\d.-]+$/u.test(equipment);
        const tow=equipment==='Проверить буксировочный пакет и комплектацию Platinum';
        if(hints.every(h=>(hook && h.restriction==='tow_hook') || (tow && h.restriction==='tow_package_platinum')))
          delete details.equipment;
      }
      return buyerFitment(details,check,buyerHint(hints));
    });
    candidates.push({...identity,vehicle_id:first.matched_vehicle,certainty:'check' as const,
      sources:new Set(selected.map(r=>r.source_id)).size,copy_review:texts.some(t=>t.needs_review),
      ru:texts.map(t=>t.ru),uk:texts.map(t=>t.uk),reminder:check,
      claims:bundles.flatMap((b,i)=>b.claims.map(id=>({id,copy:texts[i]!})))});
  }
  const summary={parts:parts.length,ready:candidates.length,exceptions:exceptions.length,
    existing:candidates.filter(item=>item.vehicle_id!==null).length,
    new_makes:makes.size,new_models:models.size,new_cars:cars.size};
  const token=createHash('sha256').update(JSON.stringify([fitmentRule,parts,rows,candidates,exceptions,reviewed && [...reviewed]])).digest('hex');
  const items=candidates.map(({claims,...item})=>item);
  return {preview:{rule:fitmentRule,token,summary,items,exceptions},candidates};
}
