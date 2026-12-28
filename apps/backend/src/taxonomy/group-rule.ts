import type pg from 'pg';
import { z } from 'zod';
import type { Fail } from '../catalog/routes.js';
import { referencePaths,uniqueReferences } from './snapshots/references.js';
import { loadRubricHints,rankRubricHints } from './snapshots/rubric-hints.js';

const name=z.string().trim().min(1).max(200).refine(value=>!value.includes('\0'));
const categoryInput=z.strictObject({
  category_id:z.uuid().nullable(),
  category_path:z.array(name).min(1).max(12).optional(),
}).refine(d=>Boolean(d.category_id)!==Boolean(d.category_path));
const typeInput=z.strictObject({proposed_type:name,type_id:z.uuid().nullable(),type_name:name.optional()});
export const groupRuleInput=z.union([
  typeInput.extend(categoryInput.shape).refine(d=>Boolean(d.category_id)!==Boolean(d.category_path)),
  typeInput.extend({categories:z.array(categoryInput).min(1).max(8)}),
]).refine(d=>Boolean(d.type_id)!==Boolean(d.type_name));
export type GroupRule=z.infer<typeof groupRuleInput>;

export async function acceptGroupRule(c:pg.PoolClient,d:GroupRule,actor:string,fail:Fail,preview=false) {
  await c.query('SELECT pg_advisory_xact_lock_shared(742001,12)');
  await c.query('SELECT pg_advisory_xact_lock(742001,8)');
  const count=(await c.query(`SELECT count(*)::int AS n FROM taxonomy.pending p
    JOIN enrichment.runs r ON r.id=p.run_id
    WHERE catalog.strict_key(r.result->>'part_type')=catalog.strict_key($1)
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.part_id AND d.deferred_at IS NOT NULL)`,[d.proposed_type])).rows[0].n;
  if(!count) fail(409,'Группа предложений изменилась. Обновите список.');
  const existing=(await c.query(`SELECT t.id,t.name FROM taxonomy.part_types t
    WHERE catalog.strict_key(t.name)=catalog.strict_key($1)
       OR EXISTS(SELECT FROM taxonomy.type_aliases a WHERE a.type_id=t.id AND a.alias_key=catalog.strict_key($1))
    ORDER BY id`,[d.proposed_type])).rows;
  if(existing.length && (existing.length!==1 || existing[0].id!==d.type_id))
    fail(409,'Это название уже связано с другим типом. Выберите его.');
  let type;
  if(d.type_id) {
    type=(await c.query('SELECT id,name FROM taxonomy.part_types WHERE id=$1',[d.type_id])).rows[0];
    if(!type) fail(404,'Тип не найден.');
  } else {
    const duplicate=(await c.query(`SELECT FROM taxonomy.part_types WHERE catalog.strict_key(name)=catalog.strict_key($1)
      UNION ALL SELECT FROM taxonomy.type_aliases WHERE alias_key=catalog.strict_key($1)`,[d.type_name])).rowCount;
    if(duplicate) fail(409,'Это название уже существует. Выберите готовый тип.');
    type=(await c.query('INSERT INTO taxonomy.part_types(name,created_by) VALUES($1,$2) RETURNING id,name',[d.type_name,actor])).rows[0];
  }
  const multiple='categories' in d;
  const requested=multiple?d.categories:[d];
  const categories:string[]=[];
  for(const selection of requested) {
    let category=selection.category_id;
    if(category) {
      if(!(await c.query('SELECT FROM taxonomy.categories WHERE id=$1',[category])).rowCount) fail(404,'Рубрика не найдена.');
    } else {
      for(const label of selection.category_path!) {
        const found=(await c.query<{id:string}>(`SELECT id FROM taxonomy.categories WHERE parent_id IS NOT DISTINCT FROM $1::uuid
          AND catalog.strict_key(name)=catalog.strict_key($2)`,[category,label])).rows[0];
        category=found?.id??(await c.query<{id:string}>(`INSERT INTO taxonomy.categories(parent_id,name,created_by)
          VALUES($1,$2,$3) RETURNING id`,[category,label,actor])).rows[0]!.id;
      }
    }
    if(category&&!categories.includes(category)) categories.push(category);
  }
  const current=(await c.query<{category_id:string}>(`SELECT category_id FROM taxonomy.type_categories
    WHERE type_id=$1 ORDER BY category_id`,[type.id])).rows.map(row=>row.category_id);
  if(current.some(id=>!categories.includes(id)))
    fail(409,'У типа уже есть другие рекомендации. Сначала согласуйте их в редакторе типа.');
  for(const category of categories.filter(id=>!current.includes(id)))
    await c.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[type.id,category]);
  const jointCreated=multiple&&categories.length>1&&(await c.query(
    'INSERT INTO taxonomy.type_category_rules(type_id,updated_by) VALUES($1,$2) ON CONFLICT DO NOTHING',[type.id,actor])).rowCount;
  if(categories.some(id=>!current.includes(id))||jointCreated)
    await c.query('UPDATE taxonomy.part_types SET updated_at=clock_timestamp() WHERE id=$1',[type.id]);
  if(!existing.length && (await c.query('SELECT catalog.strict_key($1)<>catalog.strict_key($2) AS differs',
    [d.proposed_type,type.name])).rows[0].differs) {
    await c.query('INSERT INTO taxonomy.type_aliases(name,type_id,created_by) VALUES($1,$2,$3)',[d.proposed_type,type.id,actor]);
  }
  const result={type_id:type.id,category_id:categories[0]!,parts:count,...(multiple&&{category_ids:categories})};
  if(preview) return result;
  const proposalPaths=(await c.query(`SELECT r.result->'category_paths' AS paths,r.result->'snapshot_context' AS snapshot_context FROM taxonomy.pending p
      JOIN enrichment.runs r ON r.id=p.run_id WHERE catalog.strict_key(r.result->>'part_type')=catalog.strict_key($1)
      AND NOT EXISTS(SELECT FROM catalog.part_deferrals d WHERE d.part_id=p.part_id AND d.deferred_at IS NOT NULL) LIMIT 50`,
    [d.proposed_type])).rows;
  const query=[d.proposed_type,...proposalPaths.flatMap(row=>row.paths??[]).flat()].join(' ');
  const references=await referencePaths(c,query,12);
  const recommended_paths=rankRubricHints(await loadRubricHints(c),query);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'taxonomy.group_rule.accepted','success','taxonomy.part_types',$2,$3)`,[actor,type.id,{input:d,result,references,recommended_paths,input_references:uniqueReferences(proposalPaths.flatMap(row=>Array.isArray(row.snapshot_context)?row.snapshot_context:[])).slice(0,30)}]);
  return result;
}
