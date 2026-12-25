import type pg from 'pg';
import { z } from 'zod';
import type { Audit,Fail,Route } from '../../catalog/routes.js';
import { sameIdentifiers } from '../../preview/translations.js';
import { categoryTree,fingerprint } from '../tree.js';
import { label,revision } from './contract.js';

const code=z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/);
const selection=z.strictObject({codes:z.array(code).min(1).max(500).refine(codes=>new Set(codes).size===codes.length)});
const approval=selection.extend({token:z.string().regex(/^[a-f0-9]{64}$/)});
const update=z.strictObject({revision,ru:label,uk:label});
const link=z.strictObject({revision,category_id:z.uuid(),category_revision:revision});
type DraftNode={code:string;parent_code:string|null;ru:string;uk:string;sort_order:number;category_id:string|null;revision:string;ru_key:string};

async function readNodes(c:pg.PoolClient) {
  return (await c.query<DraftNode>(`WITH RECURSIVE project AS (
    SELECT d.*,0 AS depth FROM taxonomy.rubric_draft_nodes d WHERE parent_code IS NULL
    UNION ALL SELECT d.*,p.depth+1 FROM taxonomy.rubric_draft_nodes d JOIN project p ON p.code=d.parent_code
  ) SELECT code,parent_code,ru,uk,sort_order,category_id,revision,catalog.strict_key(ru) AS ru_key
    FROM project ORDER BY depth,sort_order,code`)).rows;
}

async function rubric(c:pg.PoolClient) {
  const nodes=await readNodes(c);
  const tree=await categoryTree(c);
  const current=new Map(tree.map(row=>[row.id,row.path]));
  return {
    nodes:nodes.map(({ru_key,...node})=>({...node,category_path:node.category_id?current.get(node.category_id)??null:null})),
    catalog:tree.map(({id,path,names,revision})=>({id,path,names,revision})),
    summary:{total:nodes.length,approved:nodes.filter(node=>node.category_id).length},
    basis:{date:'2026-12-25',source_count:7,observed_paths:293},
  };
}

type PlanItem={
  code:string;ru:string;uk:string;path:string[];status:'create'|'existing'|'approved';
  category_id:string|null;implicit:boolean;parent_code:string|null;sort_order:number;translation_key:string|null;translation_source:string|null;
};

async function planRubric(c:pg.PoolClient,codes:string[],fail:Fail) {
  const nodes=await readNodes(c);
  const lookup=new Map(nodes.map(node=>[node.code,node]));
  const requested=new Set(codes),included=new Set<string>();
  for(const code of codes) {
    let node=lookup.get(code);
    if(!node) fail(400,'Рубрика проекта не найдена.');
    while(node&&!included.has(node.code)) {
      included.add(node.code);
      node=node.parent_code?lookup.get(node.parent_code):undefined;
    }
  }
  const tree=await categoryTree(c),existing=new Map(tree.map(category=>[category.id,category]));
  const byPath=new Map(tree.map(category=>[JSON.stringify([category.parent_id,category.name_key]),category]));
  const planned=new Map<string,PlanItem>();
  const conflicts:string[]=[];
  const summary={selected:codes.length,ancestors:included.size-codes.length,create:0,existing:0,approved:0};
  for(const node of nodes.filter(node=>included.has(node.code))) {
    const parent=node.parent_code?planned.get(node.parent_code):undefined;
    if(node.parent_code&&!parent) fail(409,'Порядок проекта изменился. Обновите дерево.');
    const linked=node.category_id?existing.get(node.category_id):undefined;
    const matched=(!parent||parent.category_id)?byPath.get(JSON.stringify([parent?.category_id??null,node.ru_key])):undefined;
    const category=linked??matched;
    const path=category?.names??[...(parent?.path??[]),node.ru];
    const status=linked?'approved':category?'existing':'create';
    const source=category?.name??node.ru;
    const item:PlanItem={
      code:node.code,ru:node.ru,uk:node.uk,path,status,category_id:category?.id??null,implicit:!requested.has(node.code),
      parent_code:node.parent_code,sort_order:node.sort_order,
      translation_source:linked?null:source,translation_key:linked?null:fingerprint([null,'Рубрика',source]),
    };
    if(!linked&&!sameIdentifiers(source,node.uk)) conflicts.push('Проверьте числа и обозначения в переводе «'+source+'».');
    if(category&&!linked&&nodes.some(other=>other.code!==node.code&&other.category_id===category.id))
      conflicts.push('Категория «'+path.join(' / ')+'» уже связана с другой рубрикой проекта.');
    summary[status]++;
    planned.set(node.code,item);
  }
  const items=[...planned.values()];
  const phrases=new Map<string,{source:string;value:string}>();
  for(const item of items) if(item.translation_key&&item.translation_source) {
    const other=phrases.get(item.translation_key);
    if(other&&other.value!==item.uk) conflicts.push('Разные предлагаемые переводы названия «'+item.translation_source+'».');
    phrases.set(item.translation_key,{source:item.translation_source,value:item.uk});
  }
  const translations=(await c.query<{phrase_key:string;value:string;revision:string}>(`SELECT phrase_key,value,revision
    FROM content.card_translations WHERE phrase_key=ANY($1::text[]) ORDER BY phrase_key`,[[...phrases.keys()]])).rows;
  for(const entry of translations) {
    const phrase=phrases.get(entry.phrase_key)!;
    if(entry.value!==phrase.value) conflicts.push('Уже согласован другой перевод «'+phrase.source+'»: '+(entry.value||'пустое значение')+'.');
  }
  const token=fingerprint([nodes.filter(node=>included.has(node.code)),tree,items,translations,[...requested].sort()]);
  return {token,items,summary,conflicts:[...new Set(conflicts)],phrases,translations};
}

async function approveRubric(c:pg.PoolClient,input:z.infer<typeof approval>,actor:Parameters<Audit>[1],fail:Fail,audit:Audit) {
  await c.query('SELECT pg_advisory_xact_lock(742001,8)');
  const plan=await planRubric(c,input.codes,fail);
  if(plan.token!==input.token) fail(409,'Проект или справочник изменился. Выполните предварительный расчёт снова.');
  if(plan.conflicts.length) fail(409,plan.conflicts[0]);
  const categoryIds=new Map<string,string>();
  const changes:{code:string;category_id:string;status:string}[]=[];
  for(const item of plan.items) {
    let category_id=item.category_id;
    if(item.status==='create') {
      const parent=item.parent_code?categoryIds.get(item.parent_code):null;
      if(item.parent_code&&!parent) fail(409,'Родительская категория не найдена.');
      category_id=(await c.query<{id:string}>(`INSERT INTO taxonomy.categories(name,parent_id,sort_order,created_by)
        VALUES($1,$2,$3,$4) RETURNING id`,[item.ru,parent,item.sort_order,actor.id])).rows[0]!.id;
    }
    if(!category_id) fail(409,'Категория не найдена.');
    categoryIds.set(item.code,category_id);
    if(item.status==='approved') continue;
    await c.query('UPDATE taxonomy.rubric_draft_nodes SET category_id=$2,revision=revision+1 WHERE code=$1',[item.code,category_id]);
    changes.push({code:item.code,category_id,status:item.status});
  }
  for(const [key,phrase] of plan.phrases) {
    await c.query(`INSERT INTO content.card_translations(phrase_key,part_id,context,source,value,updated_by)
      VALUES($1,NULL,'Рубрика',$2,$3,$4) ON CONFLICT DO NOTHING`,[key,phrase.source,phrase.value,actor.id]);
    // A concurrent editor may have changed or inserted a shared translation.
    const saved=(await c.query<{value:string}>('SELECT value FROM content.card_translations WHERE phrase_key=$1 FOR UPDATE',[key])).rows[0];
    if(saved?.value!==phrase.value) fail(409,'Перевод изменился. Выполните предварительный расчёт снова.');
  }
  if(changes.length) await audit(c,actor,'taxonomy.rubric.approved','taxonomy.rubric_draft_nodes','initial','success',{changes:JSON.stringify(changes)});
  return {created:plan.summary.create,existing:plan.summary.existing,approved:plan.summary.approved};
}

export function registerRubric(route:Route,fail:Fail,audit:Audit,root:string) {
  const base=root+'/rubric';
  route('get',base,'catalog.read',async c=>rubric(c));
  route('put',base+'/:code','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const key=code.parse(req.params.code),input=update.parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock(742001,8)');
    const before=(await readNodes(c)).find(node=>node.code===key);
    if(!before) fail(404,'Рубрика проекта не найдена.');
    if(before.category_id||before.revision!==input.revision) fail(409,'Рубрика уже утверждена или изменена. Обновите дерево.');
    if(!sameIdentifiers(input.ru,input.uk)) fail(400,'Сохраните числа и технические обозначения в переводе.');
    try {
      await c.query('UPDATE taxonomy.rubric_draft_nodes SET ru=$2,uk=$3,revision=revision+1 WHERE code=$1',[key,input.ru,input.uk]);
    } catch(error) {
      if((error as pg.DatabaseError).code==='23505') fail(409,'В этой ветви уже есть рубрика с таким названием.');
      throw error;
    }
    await audit(c,actor,'taxonomy.rubric.draft.updated','taxonomy.rubric_draft_nodes',key,'success',
      {before:JSON.stringify({ru:before.ru,uk:before.uk}),after:JSON.stringify({ru:input.ru,uk:input.uk})});
    return {node:(await rubric(c)).nodes.find(node=>node.code===key)};
  });
  route('post',base+'/:code/link','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    const key=code.parse(req.params.code),input=link.parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock(742001,8)');
    const nodes=await readNodes(c),before=nodes.find(node=>node.code===key);
    if(!before) fail(404,'Рубрика проекта не найдена.');
    if(before.revision!==input.revision) fail(409,'Рубрика проекта изменилась. Обновите дерево.');
    const tree=await categoryTree(c),target=tree.find(node=>node.id===input.category_id.toLowerCase());
    if(!target) fail(404,'Категория каталога не найдена.');
    if(target.revision!==input.category_revision) fail(409,'Категория каталога изменилась. Повторите выбор.');
    if(nodes.some(node=>node.code!==key&&node.category_id===target.id))
      fail(409,'Эта категория уже связана с другой рубрикой проекта.');
    if(before.category_id!==target.id) {
      await c.query('UPDATE taxonomy.rubric_draft_nodes SET category_id=$2,revision=revision+1 WHERE code=$1',[key,target.id]);
      await audit(c,actor,'taxonomy.rubric.draft.linked','taxonomy.rubric_draft_nodes',key,'success',{
        before:JSON.stringify({category_id:before.category_id,path:tree.find(node=>node.id===before.category_id)?.path??null}),
        after:JSON.stringify({category_id:target.id,path:target.path}),
      });
    }
    return {node:(await rubric(c)).nodes.find(node=>node.code===key)};
  });
  route('post',base+'/preview','catalog.read',async(c,req)=>{
    const {codes}=selection.parse(req.body);
    await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
    const {token,items,summary,conflicts}=await planRubric(c,codes,fail);
    return {token,items,summary,conflicts};
  });
  route('post',base+'/approve','catalog.manage',async(c,req,_res,actor)=>{
    if(!actor.permissions.includes('catalog.read')) fail(403);
    return approveRubric(c,approval.parse(req.body),actor,fail,audit);
  });
}
