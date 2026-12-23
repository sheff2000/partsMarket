import type pg from 'pg';
import { z } from 'zod';
import type { Fail } from '../catalog/routes.js';

const name=z.string().trim().min(1).max(200).refine(value=>!value.includes('\0'));
export const groupRuleInput=z.strictObject({
  proposed_type:name,
  type_id:z.uuid().nullable(),
  type_name:name.optional(),
  category_id:z.uuid().nullable(),
  category_path:z.array(name).min(1).max(12).optional(),
}).refine(d=>Boolean(d.type_id)!==Boolean(d.type_name) && Boolean(d.category_id)!==Boolean(d.category_path));

export async function acceptGroupRule(c:pg.PoolClient,d:z.infer<typeof groupRuleInput>,actor:string,fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock(742001,8)');
  const count=(await c.query(`SELECT count(*)::int AS n FROM taxonomy.pending p
    JOIN enrichment.runs r ON r.id=p.run_id
    WHERE catalog.strict_key(r.result->>'part_type')=catalog.strict_key($1)`,[d.proposed_type])).rows[0].n;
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
  let category=d.category_id;
  if(category) {
    if(!(await c.query('SELECT FROM taxonomy.categories WHERE id=$1',[category])).rowCount) fail(404,'Рубрика не найдена.');
  } else {
    for(const label of d.category_path!) {
      const found=(await c.query<{id:string}>(`SELECT id FROM taxonomy.categories WHERE parent_id IS NOT DISTINCT FROM $1::uuid
        AND catalog.strict_key(name)=catalog.strict_key($2)`,[category,label])).rows[0];
      category=found?.id??(await c.query<{id:string}>(`INSERT INTO taxonomy.categories(parent_id,name,created_by)
        VALUES($1,$2,$3) RETURNING id`,[category,label,actor])).rows[0]!.id;
    }
  }
  const current=(await c.query<{category_id:string}>(`SELECT category_id FROM taxonomy.type_categories
    WHERE type_id=$1 ORDER BY category_id`,[type.id])).rows;
  if(current.length && (current.length!==1 || current[0]!.category_id!==category))
    fail(409,'У типа уже есть другие рекомендации. Сначала согласуйте их в редакторе типа.');
  if(!current.length) {
    await c.query('INSERT INTO taxonomy.type_categories(type_id,category_id) VALUES($1,$2)',[type.id,category]);
    await c.query('UPDATE taxonomy.part_types SET updated_at=clock_timestamp() WHERE id=$1',[type.id]);
  }
  if(!existing.length && (await c.query('SELECT catalog.strict_key($1)<>catalog.strict_key($2) AS differs',
    [d.proposed_type,type.name])).rows[0].differs) {
    await c.query('INSERT INTO taxonomy.type_aliases(name,type_id,created_by) VALUES($1,$2,$3)',[d.proposed_type,type.id,actor]);
  }
  const result={type_id:type.id,category_id:category,parts:count};
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'taxonomy.group_rule.accepted','success','taxonomy.part_types',$2,$3)`,[actor,type.id,{input:d,result}]);
  return result;
}
