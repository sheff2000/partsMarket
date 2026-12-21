import { z } from 'zod';
import { resolve } from 'node:path';

export const socketPath = resolve('tmp/mcp/catalog.sock');
const field = (max:number) => z.string().trim().min(1).max(max).refine(x=>!x.includes('\0'));
const id = z.uuid();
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
export const inputs = {
  search_parts:z.strictObject({...filters,number:field(200).optional(),name:field(200).optional()}),
  get_pending_parts:z.strictObject({...filters,state:z.enum(['empty','review','stale']).optional()}),
  get_part:z.strictObject({part_id:id}),
  get_catalog_dictionaries:z.strictObject({kind:z.enum(['types','categories','parameters']),part_id:id.optional(), ...paging}),
  save_research_draft:z.strictObject({
    part_id:id, brand:field(200), number:field(200), part_revision:revision, brand_revision:revision,
    snapshot:z.string().regex(/^[a-f0-9]{64}$/), block:z.literal('specifications'),
    sources:z.array(source).min(1).max(12), attributes:z.array(attribute).max(30),
    unknown:z.array(field(200)).max(30), uncertainty:field(1000).optional(),
  }),
};
export type Tool = keyof typeof inputs;
export type Input<K extends Tool> = z.infer<(typeof inputs)[K]>;
export class Refusal extends Error {}
