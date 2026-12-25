import { relation, relationGuidance } from '../relations/claims.js';
import { optionalGuidance, proposed } from '../fitment/claims.js';
import { typeTemplateDraft } from '../content/template-copy.js';
import { z } from 'zod';
import { dirname, resolve } from 'node:path';
import { snapshotInput } from '../taxonomy/snapshots/contract.js';
import { rubricUpdateResult } from '../taxonomy/snapshots/rubric-update-contract.js';

export const socketPath = resolve('tmp/mcp/catalog.sock');
const field = (max:number) => z.string().trim().min(1).max(max).refine(x=>!x.includes('\0'));
const id = z.uuid();
export function partSocket(path:string,partId:string) {
  return resolve(dirname(path),id.parse(partId)+'.sock');
}
export function typeSocket(path:string,typeId:string) {
  return resolve(dirname(path),'type-'+id.parse(typeId).toLowerCase()+'.sock');
}
export function snapshotSocket(path:string,snapshotId:string) {
  return resolve(dirname(path),'snapshot-'+id.parse(snapshotId).toLowerCase()+'.sock');
}
export function rubricUpdateSocket(path:string,updateId:string) {
  return resolve(dirname(path),'rubric-'+id.parse(updateId).toLowerCase()+'.sock');
}
const revision = z.string().regex(/^[1-9]\d{0,18}$/);
const paging = { limit:z.int().min(1).max(20).optional(), after:id.optional() };
const filters = {brand:field(200).optional(), type_id:id.optional(), ...paging};
const source = z.strictObject({
  url:field(2048), source_name:field(200), original_name:field(500),
  origin:z.enum(['manufacturer','catalog','dealer','other']),
  accessed_on:z.iso.date(), findings:field(2000),
  brand:field(200), number:field(200),
});
const attribute = z.strictObject({
  parameter:field(120), value:field(500), unit:z.string().trim().max(24).refine(x=>!x.includes('\0')),
  source_urls:z.array(field(2048)).min(1).max(12), basis:field(300),
  condition:field(200).optional(),
});
const block=z.enum(['specifications','text','classification','media','fitment','relations']);
const blank=(max:number)=>z.string().trim().max(max).refine(s=>!s.includes('\0')).default('');
const copy=z.strictObject({
  language:z.enum(['ru','uk']), name:field(500), aliases:z.array(field(200)).max(50),
  short_description:field(1000), description:z.string().trim().max(6000).refine(s=>!s.includes('\0')),
});
const classification=z.strictObject({
  part_type:field(200), category_paths:z.array(z.array(field(200)).min(1).max(12)).min(1).max(8),
  basis:z.string().trim().max(600).refine(v=>!v.includes('\0')).optional(),
  source_url:z.string().trim().max(2048).refine(v=>!v.includes('\0')).optional(),
  certainty:z.enum(['confirmed','uncertain']).optional(),
  snapshot_references:z.array(z.strictObject({snapshot_id:id,path:z.array(field(200)).min(1).max(12)})).max(12).optional(),
});
const material=z.strictObject({
  kind:z.enum(['photo','marking','installed','packaging','diagram','crop','location']),
  source_url:field(2048),caption:field(400),view:blank(100),group_name:blank(160),title:blank(240),
  code:blank(100),configuration:blank(300),callout:blank(60),note:blank(1000),
}).refine(m=>['diagram','crop'].includes(m.kind) || !(m.group_name || m.title || m.code || m.callout));
const vehicle=proposed.extend({
  ...optionalGuidance,
  source_url:field(2048),make:field(100),model:field(100),note:blank(1200),
  generation:blank(100),modification:blank(160),year_from:blank(4),year_to:blank(4),
  market:blank(100),production_from:blank(10),production_to:blank(10),engine:blank(160),
  body:blank(120),trim:blank(160),transmission:blank(100),drive:blank(100),equipment:blank(400),
});
const related=relation.extend({...relationGuidance,source_url:field(2048),reason:field(1000)});
const payloads={
  attributes:z.array(attribute).max(30).optional(), text:copy.optional(), classification:classification.optional(),
  materials:z.array(material).min(1).max(16).optional(), vehicles:z.array(vehicle).min(1).max(64).optional(),
  relations:z.array(related).min(1).max(24).optional(),
};
const payloadFor={specifications:'attributes', text:'text',classification:'classification',media:'materials',
  fitment:'vehicles',relations:'relations'} as const;
const selection=z.array(id).min(1).max(20).refine(a=>new Set(a.map(s=>s.toLowerCase())).size===a.length);
const reportPage={limit:paging.limit,after:z.string().regex(/^[0-9a-f]{64}\.[1-9][0-9]{0,5}$/).optional()};
export const inputs = {
  get_rubric_update:z.strictObject({update_id:id,kind:z.enum(['project','catalog','references','changes']).optional(),offset:z.int().min(0).max(1000000).optional(),detail:z.boolean().optional(),status_only:z.boolean().optional()}),
  save_rubric_update:rubricUpdateResult.safeExtend({update_id:id,revision}),
  get_taxonomy_snapshot:z.strictObject({snapshot_id:id,offset:z.int().min(0).max(1000000).optional(),scope:z.array(field(200)).max(12).optional(),include_sections:z.boolean().optional(),status_only:z.boolean().optional()}),
  save_taxonomy_snapshot_section:snapshotInput,
  get_taxonomy_references:z.strictObject({query:field(1000),limit:z.int().min(1).max(20).optional(),detail:z.boolean().optional()}),
  get_fitment_notes:z.strictObject({parts:selection,unresolved_only:z.boolean().optional(),...reportPage}),
  get_specification_terms:z.strictObject({parts:selection,...reportPage}),
  get_specification_assessment:z.strictObject({part_id:id,...reportPage}),
  get_specification_rework:z.strictObject({
    type_id:id.optional(),parts:selection.optional(),parameter_ids:selection.optional(),...paging,
  }).refine(q=>!!q.type_id || !!q.parts),
  search_parts:z.strictObject({...filters,number:field(200).optional(),name:field(200).optional()}),
  get_pending_parts:z.strictObject({...filters,block:block.optional(),state:z.enum(['empty','review','stale']).optional()}),
  get_part:z.strictObject({part_id:id}),
  get_catalog_dictionaries:z.strictObject({kind:z.enum(['types','categories','parameters','vehicles']),part_id:id.optional(), ...paging}),
  get_type_template:z.strictObject({type_id:id}),
  save_type_template_draft:typeTemplateDraft.extend({type_id:id}),
  save_research_draft:z.strictObject({
    part_id:id, brand:field(200), number:field(200), part_revision:revision, brand_revision:revision,
    snapshot:z.string().regex(/^[a-f0-9]{64}$/), block,
    sources:z.array(source).min(1).max(12), ...payloads,
    unknown:z.array(field(200)).max(30), uncertainty:field(1000).optional(),
  }).refine(input=>Object.keys(payloads).every(key=>
    (input[key as keyof typeof payloads]!==undefined)===(key===payloadFor[input.block])),
    'Передайте только данные выбранного блока.'),
};
export type Tool = keyof typeof inputs;
export type Input<K extends Tool> = z.infer<(typeof inputs)[K]>;
export class Refusal extends Error {}
