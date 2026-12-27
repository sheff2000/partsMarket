import type pg from 'pg';
import { z } from 'zod';
import { applyClassification, planClassification, undoClassification, classificationHistory,
  previewGroupClassification,applyGroupClassification } from './automation.js';
import { acceptGroupRule, groupRuleInput } from './group-rule.js';
import { classificationGroups,classificationRecommendations } from './report.js';
import { categoryTree,fingerprint,type Category } from './tree.js';
import { mergePlan, applyMerge } from './merge.js';
import { reviewDraft } from './review.js';
import { dictionary } from '../enrichment/drafts.js';
import { loadRubricHints,rankRubricHints } from './snapshots/rubric-hints.js';
import { referencePaths } from './snapshots/references.js';
import { lockEvidence } from '../content/routes.js';
import type { Route, Fail, Audit } from '../catalog/routes.js';

const uuid = z.uuid();
const revision = z.string().regex(/^[1-9][0-9]{0,18}$/);
const ids = z.array(uuid).refine(values => new Set(values.map(v => v.toLowerCase())).size === values.length);
const entry = {
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(''),
};
const category = z.strictObject({
  ...entry, parent_id: uuid.nullable(), sort_order: z.int().min(0).max(2147483647).default(0),
  unpublished: z.boolean().optional(),
});
const partType = z.strictObject({ ...entry, category_ids: ids, parameter_ids: ids.optional(),category_rule_joint:z.boolean().optional() });
const proposedName = entry.name.refine(v=>!v.includes('\0'));
const token = z.string().regex(/^[a-f0-9]{64}$/);
const proposal = z.strictObject({
  review_token:token.optional(), existing_ids:ids.optional(),
  run_id:uuid, brand_revision:revision, type_name:proposedName.optional(),
  anchors:z.array(z.object({id:uuid,names:z.array(proposedName).min(1)})).max(3).optional(),
  paths:z.array(z.array(proposedName).min(1).max(10)).max(3),
}).refine(d=>d.type_name || d.paths.length || d.existing_ids?.length);
const assignment = z.strictObject({
  revision: z.union([z.literal('0'), revision]), part_revision: revision,
  type_id: uuid.nullable(), category_ids: ids, primary_id: uuid.nullable(), proposal:proposal.optional(),
}).refine(d => !d.primary_id || d.category_ids.includes(d.primary_id));

async function classification(c: pg.PoolClient, id: string) {
  return (await c.query(`SELECT p.revision AS part_revision, coalesce(a.revision,0) AS revision, a.type_id,
    ARRAY(SELECT category_id FROM taxonomy.part_categories WHERE part_id=p.id ORDER BY category_id) AS category_ids,
    (SELECT category_id FROM taxonomy.part_categories WHERE part_id=p.id AND is_primary) AS primary_id
    FROM catalog.parts p LEFT JOIN taxonomy.part_type_assignments a ON a.part_id=p.id WHERE p.id=$1`, [id])).rows[0];
}

async function reviewWithRecommendations(c:pg.PoolClient,tree:Category[],draft:Parameters<typeof reviewDraft>[2],partId:string) {
  const review=await reviewDraft(c,tree,draft,partId);
  const query=[draft.part_type,...review.paths.flatMap(path=>path.names)].join(' ');
  const recommended_paths=rankRubricHints(await loadRubricHints(c,tree),query);
  const external_references=await referencePaths(c,query,12);
  return {...review,recommended_paths,external_references,
    token:fingerprint([review.token,recommended_paths,external_references])};
}

export function registerTaxonomy(route: Route, fail: Fail, audit: Audit) {
  const check = (actual: string, expected: string) => {
    if (actual !== expected) fail(409, 'Данные изменились. Загрузите актуальную версию перед сохранением.');
  };
  function write(method: 'post' | 'put', path: string, action: Parameters<Route>[3]) {
    route(method, '/api/taxonomy' + path, 'catalog.manage', async (c, req, res, actor) => {
      if (!actor.permissions.includes('catalog.read')) fail(403);
      try { return await action(c, req, res, actor); }
      catch (error) {
        const { code, constraint } = error as pg.DatabaseError;
        if (constraint === 'categories_acyclic') fail(400, 'Категорию нельзя перенести в собственную ветвь.');
        if (constraint === 'categories_sibling_name_unique') fail(409, 'На этом уровне уже есть категория с таким названием.');
        if (constraint === 'part_types_name_unique') fail(409, 'Тип с таким названием уже есть.');
        if (code === '23503') fail(400, 'Выбранная запись справочника не найдена.');
        throw error;
      }
    });
  }

  route('get', '/api/taxonomy', 'catalog.read', async (c,req) => {
    const runId = uuid.optional().parse(req.query.run_id);
    if (runId) await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    const tree = await categoryTree(c);
    const categories = tree.map(({names, name_key, ...node}) => node);
    let review;
    if (runId) {
      const run = (await c.query(`SELECT result,part_id FROM enrichment.runs WHERE id=$1
        AND block='classification' AND status='completed' AND dismissed_at IS NULL`, [runId])).rows[0];
      if (!run) fail(409,'Предложение больше недоступно. Обновите карточку.');
      review = await reviewWithRecommendations(c,tree,run.result,run.part_id);
    }
    const types = (await c.query(`SELECT id,name,description,revision,
      ARRAY(SELECT name FROM taxonomy.type_aliases WHERE type_id=t.id ORDER BY name) AS aliases,
      ARRAY(SELECT category_id FROM taxonomy.type_categories WHERE type_id=t.id ORDER BY category_id) AS category_ids,
      EXISTS(SELECT FROM taxonomy.type_category_rules WHERE type_id=t.id) AS category_rule_joint,
      ARRAY(SELECT parameter_id FROM specs.type_parameters WHERE type_id=t.id ORDER BY parameter_id) AS parameter_ids
      FROM taxonomy.part_types t ORDER BY lower(name),id`)).rows;
    const parameters = (await c.query('SELECT id,name,unit,sort_order FROM specs.active_parameters ORDER BY sort_order,lower(name),id')).rows;
    return { categories, types, parameters, review };
  });

  write('post', '/categories/:id/merge', async (c,req,_res,actor) => {
    const id = uuid.parse(req.params.id).toLowerCase();
    const {target_id,confirmation} = z.strictObject({target_id:uuid,confirmation:token.optional()}).parse(req.body);
    const plan = await mergePlan(c,id,target_id.toLowerCase(),fail);
    if (!confirmation) return {plan};
    if (confirmation !== plan.token) fail(409,'Ветки или привязки изменились. Проверьте новый результат объединения.');
    await applyMerge(c,plan);
    await audit(c,actor,'taxonomy.category.merged','taxonomy.categories',target_id,'success',
      {source_id:id,source:plan.source,target:plan.target,merged:JSON.stringify(plan.merged),
        moved:JSON.stringify(plan.moves),parts:String(plan.parts),types:String(plan.types)});
    return {merged:plan.merged.length, moved:plan.moves.length, parts:plan.parts};
  });

  for (const method of ['post', 'put'] as const) {
    const edit = method === 'put';
    write(method, edit ? '/categories/:id' : '/categories', async (c, req, _res, actor) => {
      const d = (edit ? category.extend({ revision, expected_path:z.array(proposedName).optional(), expected_parent:z.array(proposedName).optional() }) : category).parse(req.body);
      const id = edit ? uuid.parse(req.params.id) : null;
      await c.query('SELECT pg_advisory_xact_lock(742001,8)');
      const before = id ? (await c.query('SELECT * FROM taxonomy.categories WHERE id=$1 FOR UPDATE', [id])).rows[0] : null;
      if (id && !before) fail(404, 'Категория не найдена.');
      if (edit) check(before.revision, req.body.revision);
      if (edit && 'expected_path' in d && d.expected_path) {
        const {nodes}=await dictionary(c);
        const current=(key:string|null)=>key ? nodes.find(n=>n.id===key)?.names : [];
        check(JSON.stringify(current(id)),JSON.stringify(d.expected_path));
        check(JSON.stringify(current(d.parent_id)),JSON.stringify('expected_parent' in d ? d.expected_parent : null));
      }
      const values = [d.name, d.description, d.parent_id, d.sort_order, d.unpublished ?? before?.unpublished ?? false];
      const row = (await c.query(edit
        ? 'UPDATE taxonomy.categories SET name=$1,description=$2,parent_id=$3,sort_order=$4,unpublished=$5 WHERE id=$6 RETURNING *'
        : 'INSERT INTO taxonomy.categories(name,description,parent_id,sort_order,unpublished,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [...values, id ?? actor.id])).rows[0];
      await audit(c, actor, edit ? 'taxonomy.category.updated' : 'taxonomy.category.created', 'taxonomy.categories', row.id,
        'success', { before: JSON.stringify(before), after: JSON.stringify(row) });
      const {effectively_unpublished}=(await c.query(`SELECT NOT EXISTS (
        SELECT FROM taxonomy.published_categories WHERE id=$1) AS effectively_unpublished`,[row.id])).rows[0];
      return { category: {...row,effectively_unpublished} };
    });

    write(method, edit ? '/types/:id' : '/types', async (c, req, _res, actor) => {
      await c.query('SELECT pg_advisory_xact_lock(742001,8)');
      const d = (edit ? partType.extend({ revision }) : partType).parse(req.body);
      const id = edit ? uuid.parse(req.params.id) : null;
      const before = id ? (await c.query(`SELECT * FROM taxonomy.part_types WHERE id=$1 FOR UPDATE`, [id])).rows[0] : null;
      if (id && !before) fail(404, 'Тип не найден.');
      if (edit) check(before.revision, req.body.revision);
      if (id) before.category_ids = (await c.query('SELECT category_id FROM taxonomy.type_categories WHERE type_id=$1', [id])).rows.map(r => r.category_id);
      if (id) before.parameter_ids = (await c.query('SELECT parameter_id FROM specs.type_parameters WHERE type_id=$1', [id])).rows.map(r => r.parameter_id);
      if((await c.query(`SELECT FROM taxonomy.type_aliases WHERE alias_key=catalog.strict_key($1)`,[d.name])).rowCount)
        fail(409,'Название уже закреплено как вариант существующего типа.');
      const row = (await c.query(edit
        ? 'UPDATE taxonomy.part_types SET name=$1,description=$2 WHERE id=$3 RETURNING *'
        : 'INSERT INTO taxonomy.part_types(name,description,created_by) VALUES($1,$2,$3) RETURNING *',
        [d.name, d.description, id ?? actor.id])).rows[0];
      if (id) {
        const changed=JSON.stringify([...before.category_ids].sort())!==JSON.stringify([...d.category_ids].sort());
        if(d.category_rule_joint===false||changed&&d.category_rule_joint!==true||d.category_ids.length<2)
          await c.query('DELETE FROM taxonomy.type_category_rules WHERE type_id=$1',[id]);
        await c.query('DELETE FROM taxonomy.type_categories WHERE type_id=$1', [id]);
      }
      await c.query('INSERT INTO taxonomy.type_categories(type_id,category_id) SELECT $1,unnest($2::uuid[])', [row.id, d.category_ids]);
      if(d.category_rule_joint&&d.category_ids.length>1) await c.query(
        'INSERT INTO taxonomy.type_category_rules(type_id,updated_by) VALUES($1,$2) ON CONFLICT DO NOTHING',[row.id,actor.id]);
      row.category_rule_joint=Boolean((await c.query('SELECT FROM taxonomy.type_category_rules WHERE type_id=$1',[row.id])).rowCount);
      row.category_ids = d.category_ids;
      if (d.parameter_ids) {
        const affected=[...new Set([...(before?.parameter_ids??[]),...d.parameter_ids])];
        const parameters=(await c.query(`SELECT id,merged_into,deleted_at FROM specs.parameters
          WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[affected])).rows;
        if(d.parameter_ids.some(id=>!parameters.some(p=>p.id===id.toLowerCase() && p.merged_into===null && p.deleted_at===null)))
          fail(400,'Выбранная характеристика отсутствует в действующем справочнике.');
        await c.query('DELETE FROM specs.type_parameters WHERE type_id=$1 AND NOT (parameter_id=ANY($2::uuid[]))',[row.id,d.parameter_ids]);
        await c.query(`INSERT INTO specs.type_parameters(type_id,parameter_id,created_by)
          SELECT $1,unnest($2::uuid[]),$3 ON CONFLICT DO NOTHING`,[row.id,d.parameter_ids,actor.id]);
      }
      row.parameter_ids = d.parameter_ids ?? before?.parameter_ids ?? [];
      await audit(c, actor, edit ? 'taxonomy.type.updated' : 'taxonomy.type.created', 'taxonomy.part_types', row.id,
        'success', { before: JSON.stringify(before), after: JSON.stringify(row) });
      return { type: row };
    });
  }

  const selection=z.array(uuid.transform(id=>id.toLowerCase())).min(1).max(100)
    .refine(values=>new Set(values).size===values.length);
  const command=z.strictObject({command_id:uuid,reason:z.string().trim().min(1).max(500)});
  route('post','/api/taxonomy/actions/preview','catalog.read',async(c,req)=>{
    const {parts}=z.strictObject({parts:selection}).parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    const plan=await planClassification(c,parts);
    return {...plan,recommendations:await classificationRecommendations(c,plan.items)};
  });
  route('get','/api/taxonomy/actions/groups','catalog.read',async(c)=>{
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    await c.query('SET LOCAL jit=off');
    return classificationGroups(c);
  });
  route('get','/api/taxonomy/actions','catalog.read',async(c,req)=>
    classificationHistory(c,z.strictObject({part_id:uuid}).parse(req.query).part_id));
  write('post','/actions/group-rule',async(c,req,_res,actor)=>
    acceptGroupRule(c,groupRuleInput.parse(req.body),actor.id,fail));
  const groupSelection=z.strictObject({parts:selection,rule:groupRuleInput});
  write('post','/actions/group-preview',async(c,req,_res,actor)=>
    previewGroupClassification(c,groupSelection.parse(req.body),actor.id,fail));
  write('post','/actions/group-apply',async(c,req,_res,actor)=>
    applyGroupClassification(c,groupSelection.extend({...command.shape,token}).parse(req.body),actor.id,fail));
  write('post','/actions/apply',async(c,req,_res,actor)=>{
    const input=command.extend({parts:selection,token}).parse(req.body);
    return applyClassification(c,input,actor.id,fail);
  });
  write('post','/actions/rollback',async(c,req,_res,actor)=>{
    const input=command.extend({action_id:uuid}).parse(req.body);
    return undoClassification(c,input,actor.id,fail);
  });

  route('get', '/api/taxonomy/parts/:id', 'catalog.read', async (c, req) =>
    await classification(c, uuid.parse(req.params.id)) ?? fail(404, 'Запчасть не найдена.'));

  write('put', '/parts/:id', async (c, req, _res, actor) => {
    const id = uuid.parse(req.params.id), d = assignment.parse(req.body);
    await c.query(d.proposal?.paths.length ? 'SELECT pg_advisory_xact_lock(742001,8)' :
      'SELECT pg_advisory_xact_lock_shared(742001,8)');
    // Lock even on first save, when the classification has no row yet.
    if (d.proposal) await lockEvidence(fail,c,id,{part_revision:d.part_revision,brand_revision:d.proposal.brand_revision});
    else await c.query('SELECT id FROM catalog.parts WHERE id=$1 FOR UPDATE', [id]);
    const before = await classification(c, id);
    if (!before) fail(404, 'Запчасть не найдена.');
    check(before.part_revision, d.part_revision);
    check(before.revision, d.revision);
    if (d.proposal) {
      const {run_id,type_name,paths}=d.proposal;
      const run=await c.query(`SELECT r.id,r.result FROM enrichment.runs r JOIN catalog.parts p ON p.id=r.part_id
        JOIN catalog.brands b ON b.id=p.brand_id JOIN catalog.part_numbers n ON n.id=p.primary_number_id
        WHERE r.id=$1 AND r.part_id=$2 AND r.block='classification' AND r.status='completed'
          AND r.dismissed_at IS NULL AND r.brand_id=p.brand_id AND catalog.strict_key(r.brand)=catalog.strict_key(b.name)
          AND catalog.strict_key(r.number)=n.strict_key FOR SHARE OF r`,[run_id,id]);
      if (!run.rowCount) fail(409,'Предложение недоступно или относится к другому артикулу.');
      if (d.proposal.review_token) {
        const latest = await reviewWithRecommendations(c,await categoryTree(c),run.rows[0].result,id);
        if (latest.token !== d.proposal.review_token) fail(409,'Изменились подходящие категории. Обновите карточку и проверьте пути.');
      }
      for (const existing of d.proposal.existing_ids ?? [])
        if (!d.category_ids.includes(existing)) d.category_ids.push(existing);
      if (type_name) {
        if((await c.query('SELECT FROM taxonomy.type_aliases WHERE alias_key=catalog.strict_key($1)',[type_name])).rowCount)
          fail(409,'Название закреплено за существующим типом. Выберите его в справочнике.');
        const created=(await c.query(`INSERT INTO taxonomy.part_types(name,created_by)
          VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING *`,[type_name,actor.id])).rows[0];
        if (created) await audit(c,actor,'taxonomy.type.created','taxonomy.part_types',created.id,'success',
          {run_id,after:JSON.stringify(created)});
        const match=created ?? (await c.query('SELECT id FROM taxonomy.part_types WHERE catalog.strict_key(name)=catalog.strict_key($1) FOR SHARE',[type_name])).rows[0];
        if (!match) fail(409,'Тип изменился. Проверьте предложение заново.');
        d.type_id=match.id;
      }
      if (d.proposal.anchors?.length) {
        const {nodes}=await dictionary(c);
        for (const anchor of d.proposal.anchors)
          check(JSON.stringify(nodes.find(n=>n.id===anchor.id)?.names),JSON.stringify(anchor.names));
      }
      for (const path of paths) {
        let parent:string|null=null;
        for (const name of path) {
          const found:pg.QueryResult<{id:string}>=await c.query(`SELECT id FROM taxonomy.categories WHERE parent_id IS NOT DISTINCT FROM $1::uuid
            AND catalog.strict_key(name)=catalog.strict_key($2)`,[parent,name]);
          if (found.rows[0]) {parent=found.rows[0].id;continue;}
          const created:{id:string}=(await c.query('INSERT INTO taxonomy.categories(name,parent_id,created_by) VALUES($1,$2,$3) RETURNING *',
            [name,parent,actor.id])).rows[0];
          await audit(c,actor,'taxonomy.category.created','taxonomy.categories',created.id,'success',
            {run_id,after:JSON.stringify(created)});
          parent=created.id;
        }
        if (parent && !d.category_ids.includes(parent)) d.category_ids.push(parent);
      }
    }
    await c.query(`INSERT INTO taxonomy.part_type_assignments AS a(part_id,type_id,created_by,updated_at) VALUES($1,$2,$3,clock_timestamp())
      ON CONFLICT(part_id) DO UPDATE SET type_id=EXCLUDED.type_id,updated_at=clock_timestamp(),revision=a.revision+1,
        created_by=CASE WHEN a.type_id IS DISTINCT FROM EXCLUDED.type_id THEN EXCLUDED.created_by ELSE a.created_by END,
        created_at=CASE WHEN a.type_id IS DISTINCT FROM EXCLUDED.type_id THEN EXCLUDED.created_at ELSE a.created_at END`,
      [id, d.type_id, actor.id]);
    await c.query('DELETE FROM taxonomy.part_categories WHERE part_id=$1 AND NOT (category_id=ANY($2::uuid[]))', [id, d.category_ids]);
    await c.query('UPDATE taxonomy.part_categories SET is_primary=false WHERE part_id=$1 AND is_primary', [id]);
    await c.query(`INSERT INTO taxonomy.part_categories(part_id,category_id,created_by)
      SELECT $1,unnest($2::uuid[]),$3 ON CONFLICT DO NOTHING`, [id, d.category_ids, actor.id]);
    if (d.primary_id) await c.query('UPDATE taxonomy.part_categories SET is_primary=true WHERE part_id=$1 AND category_id=$2', [id, d.primary_id]);
    const after = await classification(c, id);
    await audit(c, actor, 'taxonomy.part.updated', 'taxonomy.part_type_assignments', id, 'success',
      { before: JSON.stringify(before), after: JSON.stringify(after), ...(d.proposal && {run_id:d.proposal.run_id}) });
    return after;
  });
}
