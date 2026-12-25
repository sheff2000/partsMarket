import type pg from 'pg';
import type { Fail } from '../../catalog/routes.js';
import { sameIdentifiers } from '../../preview/translations.js';
import { categoryTree, fingerprint,type Category } from '../tree.js';
import { pathResolver } from '../review.js';
import { pathRanker,referenceNodes } from './references.js';
import type { RubricChange,RubricUpdateContext,RubricUpdateResult,RubricManagerEdit,RubricParentSelection } from './rubric-update-contract.js';

type Node={code:string;parent_code:string|null;ru:string;uk:string;sort_order:number;category_id:string|null;revision:string};
type ProjectNode=Node & {path:string[];uk_path:string[]};
type ParentChoice={id:string;path:string[];uk_path:(string|null)[];catalog_path?:string[]};
type ManagerEdit={kind:RubricChange['kind'];path:string[];uk_path:string[];parent:RubricParentSelection|null;
  parent_path:string[]|null;catalog_path:string[]|null};
type UpdateRow={id:string;scope:string[];context:RubricUpdateContext;state:'draft'|'running'|'completed'|'failed';
  method:'api'|'mcp'|null;model:string|null;note:string|null;error:string|null;changes:RubricChange[];accepted_ids:number[];
  manager_edits:Record<string,ManagerEdit>;
  revision:string;created_by:string;created_at:Date;started_at:Date|null;finished_at:Date|null};
const key=(path:string[])=>JSON.stringify(path.map(name=>name.trim().toLowerCase()));
const same=(a:string[],b:string[])=>key(a)===key(b);
const within=(path:string[],scope:string[])=>scope.length<=path.length&&same(path.slice(0,scope.length),scope);

async function projectNodes(c:pg.PoolClient) {
  return (await c.query<ProjectNode>(`WITH RECURSIVE p AS (
    SELECT d.*,ARRAY[ru] AS path,ARRAY[uk] AS uk_path,0 AS depth FROM taxonomy.rubric_draft_nodes d WHERE parent_code IS NULL
    UNION ALL SELECT d.*,p.path||d.ru,p.uk_path||d.uk,p.depth+1 FROM taxonomy.rubric_draft_nodes d JOIN p ON d.parent_code=p.code
  ) SELECT code,parent_code,ru,uk,sort_order,category_id,revision,path,uk_path FROM p ORDER BY depth,sort_order,code`)).rows;
}

function take<T>(items:T[],budget:number,serialize:(item:T)=>unknown) {
  const result:T[]=[];
  for(const item of items) {
    const size=JSON.stringify(serialize(item)).length+1;
    if(size>budget) continue;
    result.push(item);budget-=size;
  }
  return result;
}

export async function prepareRubricUpdate(c:pg.PoolClient,scope:string[],actor:string,fail:Fail) {
  await c.query('SELECT pg_advisory_xact_lock_shared(742001,12)');
  await c.query('SELECT pg_advisory_xact_lock_shared(742001,8)');
  const nodes=await projectNodes(c),tree=await categoryTree(c);
  const selected=scope.length?nodes.find(node=>same(node.path,scope)):undefined;
  if(scope.length&&!selected) fail(400,'Выбранная ветвь проекта не найдена.');
  scope=selected?.path??[];
  const actual=new Set(tree.map(node=>key(node.names)));
  const resolve=await pathResolver(c,tree);
  const matches=(node:ProjectNode)=>Boolean(node.category_id)||actual.has(key(resolve({category_paths:[node.path]})[0]!.names));
  const ordered=[...nodes.filter(node=>within(node.path,scope)),...nodes.filter(node=>!within(node.path,scope))];
  const projectAll=ordered.map(node=>({code:node.code,revision:node.revision,path:node.path,uk_path:node.uk_path,linked:matches(node)}));
  const project=take(projectAll,48000,({path,uk_path,linked})=>({path,uk_path,linked}));
  const catalogAll=tree.map(node=>node.names);
  const catalog=take([...catalogAll.filter(path=>within(path,scope)),...catalogAll.filter(path=>!within(path,scope))],20000,path=>path);
  const external=await referenceNodes(c);
  const score=pathRanker(scope.join(' '));
  const sources=new Map<string,typeof external>();
  for(const item of external) {
    const group=sources.get(item.snapshot_id)??[];
    group.push(item);sources.set(item.snapshot_id,group);
  }
  for(const group of sources.values()) group.sort((a,b)=>score([b.path,b.ru_path])-score([a.path,a.ru_path]));
  const roundRobin:typeof external=[];
  for(let index=0;roundRobin.length<external.length;index++) for(const group of sources.values()) if(group[index]) roundRobin.push(group[index]!);
  const compact=take(roundRobin,60000,item=>({ref:1000,source_name:item.source_name,snapshot_date:item.snapshot_date,
    path:item.path,ru_path:item.ru_path,source_url:item.source_url,complete:item.complete})).slice(0,250);
  const references=compact.map((item,index)=>({...item,ref:index+1}));
  const context:RubricUpdateContext={scope,project,catalog,references,basis:{project_count:projectAll.length,
    catalog_count:catalogAll.length,reference_count:references.length,reference_total:external.length,
    source_count:new Set(references.map(item=>item.snapshot_id)).size,
    project_partial:project.length<projectAll.length,catalog_partial:catalog.length<catalogAll.length,
    reference_partial:references.length<external.length}};
  return (await c.query<{id:string}>(`INSERT INTO taxonomy.rubric_updates(scope,context,created_by)
    VALUES($1,$2,$3) RETURNING id`,[scope,context,actor])).rows[0]!;
}

export async function readRubricUpdate(c:pg.PoolClient,id:string,fail:Fail,lock=false) {
  const row=(await c.query<UpdateRow>('SELECT * FROM taxonomy.rubric_updates WHERE id=$1'+(lock?' FOR UPDATE':''),[id])).rows[0];
  if(!row) fail(404,'Обновление рубрикатора не найдено.');
  return row;
}

export function updateMetadata(row:UpdateRow) {
  const {context,changes,accepted_ids,created_by,manager_edits,...metadata}=row;
  const expired=row.state==='running'&&row.started_at&&Date.now()-new Date(row.started_at).valueOf()>300000;
  return {...metadata,state:expired?'failed':row.state,error:expired?'Исследование прервано. Подготовьте новое обновление.':row.error,
    basis:context.basis,change_count:changes.length,accepted_count:accepted_ids.length};
}

export function updateChanges(row:UpdateRow) {
  return row.changes.map((original,index)=>{
    const id=index+1,edit=row.manager_edits?.[id];
    const {kind,path,uk_path}=edit??original;
    return {...original,kind,path,uk_path,id,original:{kind:original.kind,from_path:original.from_path,path:original.path,uk_path:original.uk_path},
      edited:Boolean(edit),parent:edit?.parent??null,accepted:row.accepted_ids.includes(id)};
  });
}

// Resolve current directory identities in the same parent-first manner as
// ordinary project approval, including paths under a renamed linked parent.
function projectedCategories(nodes:Iterable<Node>,tree:Category[]) {
  const byCode=new Map([...nodes].map(node=>[node.code,node]));
  const byId=new Map(tree.map(node=>[node.id,node]));
  const siblings=new Map(tree.map(node=>[JSON.stringify([node.parent_id,key([node.name])]),node]));
  const resolved=new Map<string,Category|null>();
  function visit(node:Node):Category|null {
    if(resolved.has(node.code)) return resolved.get(node.code)!;
    const linked=node.category_id?byId.get(node.category_id):undefined;
    const parent=node.parent_code?visit(byCode.get(node.parent_code)!):null;
    const actual=linked??(!node.parent_code||parent?siblings.get(JSON.stringify([parent?.id??null,key([node.ru])])):undefined)??null;
    resolved.set(node.code,actual);
    return actual;
  }
  for(const node of byCode.values()) visit(node);
  return resolved;
}

async function parentChoices(c:pg.PoolClient,project?:ProjectNode[],catalog?:Category[]) {
  const nodes=project??await projectNodes(c),tree=catalog??await categoryTree(c);
  const catalogById=new Map(tree.map(node=>[node.id,node]));
  const projected=projectedCategories(nodes,tree);
  const projectByCategory=new Map<string,ProjectNode>();
  for(const node of nodes) {
    const actual=projected.get(node.code);
    if(actual&&(!projectByCategory.has(actual.id)||node.category_id===actual.id)) projectByCategory.set(actual.id,node);
  }
  const keys=[...new Set(tree.map(node=>fingerprint([null,'Рубрика',node.name])))];
  const {rows}=await c.query<{phrase_key:string;value:string}>(`SELECT phrase_key,value FROM content.card_translations WHERE phrase_key=ANY($1::text[])`,[keys]);
  const translations=new Map(rows.map(row=>[row.phrase_key,row.value]));
  const projectParents:ParentChoice[]=nodes.map(node=>{
    const actual=projected.get(node.code);
    return {id:node.code,path:node.path,uk_path:node.uk_path,...(actual&&{catalog_path:actual.names})};
  });
  const catalogParents:ParentChoice[]=tree.map(node=>{
    let ancestor:Category|undefined=node;
    while(ancestor&&!projectByCategory.has(ancestor.id)) ancestor=ancestor.parent_id?catalogById.get(ancestor.parent_id):undefined;
    const matched=ancestor&&projectByCategory.get(ancestor.id);
    const suffix=node.names.slice(ancestor?.names.length??0);
    const translated=suffix.map(name=>translations.get(fingerprint([null,'Рубрика',name]))||null);
    return {id:node.id,path:[...(matched?.path??[]),...suffix],uk_path:[...(matched?.uk_path??[]),...translated],catalog_path:node.names};
  });
  return {project:projectParents,catalog:catalogParents};
}

export async function updateDetails(c:pg.PoolClient,row:UpdateRow) {
  const sources=new Map(row.context.references.map(item=>[item.ref,item]));
  return {update:updateMetadata(row),parents:await parentChoices(c),changes:updateChanges(row).map(change=>({...change,
    sources:change.references.map(ref=>sources.get(ref)!)}))};
}

export async function editRubricUpdate(c:pg.PoolClient,row:UpdateRow,id:number,d:RubricManagerEdit,actor:string,fail:Fail) {
  const original=row.changes[id-1];
  if(row.state!=='completed'||!original||row.accepted_ids.includes(id)) fail(409,'Предложение недоступно для изменения.');
  if(row.revision!==d.revision) fail(409,'Обновление изменилось. Перечитайте предложения.');
  const edits={...row.manager_edits};
  const before=edits[id]??null;
  if('reset' in d) delete edits[id];
  else {
    const parents=d.parent?await parentChoices(c):null;
    const parent=d.parent&&parents?.[d.parent.kind].find(item=>item.id===d.parent!.id);
    if(d.parent&&!parent) fail(409,'Выбранная родительская категория изменилась. Обновите список.');
    if(parent) {
      if(d.path.length<=parent.path.length||!within(d.path,parent.path)) fail(400,'Итоговый путь должен находиться внутри выбранного родителя.');
      if(parent.uk_path.some((name,index)=>name!==null&&!same([name],[d.uk_path[index]!])))
        fail(400,'Сохраните известные названия UA выбранного родителя.');
    }
    const kind=original.kind==='add'?'add':same(original.from_path.slice(0,-1),d.path.slice(0,-1))?'rename':'move';
    edits[id]={kind,path:d.path,uk_path:d.uk_path,parent:d.parent,parent_path:parent?.path??null,catalog_path:parent?.catalog_path??null};
  }
  const {rows:[saved]}=await c.query<{revision:string}>(`UPDATE taxonomy.rubric_updates SET manager_edits=$2,revision=revision+1
    WHERE id=$1 RETURNING revision`,[row.id,edits]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'taxonomy.rubric.update.edited','success','taxonomy.rubric_updates',$2,$3)`,[actor,row.id,{id,before,after:edits[id]??null}]);
  return {revision:saved!.revision};
}

export async function listRubricUpdates(c:pg.PoolClient) {
  const {rows}=await c.query(`SELECT id,scope,revision,method,model,note,created_at,started_at,finished_at,
    CASE WHEN state='running' AND started_at<now()-interval '5 minutes' THEN 'failed' ELSE state END AS state,
    CASE WHEN state='running' AND started_at<now()-interval '5 minutes' THEN 'Исследование прервано. Подготовьте новое обновление.' ELSE error END AS error,
    context->'basis' AS basis,jsonb_array_length(changes) AS change_count,cardinality(accepted_ids) AS accepted_count
    FROM taxonomy.rubric_updates ORDER BY created_at DESC,id`);
  return {updates:rows};
}

export function validateRubricResult(context:RubricUpdateContext,result:RubricUpdateResult,fail:Fail) {
  const refs=new Set(context.references.map(item=>item.ref));
  const existing=new Set(context.project.map(item=>key(item.path)));
  const seen=new Set<string>();
  for(const change of result.changes) {
    if(new Set(change.references).size!==change.references.length||change.references.some(ref=>!refs.has(ref)))
      fail(400,'В предложении указан неизвестный или повторный номер внешнего ориентира.');
    if(!within(change.kind==='add'?change.path:change.from_path,context.scope)||
      (change.kind!=='add'&&!existing.has(key(change.from_path)))) fail(400,'Предложение выходит за пределы области или исходного проекта.');
    const identity=JSON.stringify([change.kind,key(change.from_path),key(change.path),key(change.uk_path)]);
    if(seen.has(identity)) fail(400,'В обновлении есть одинаковые предложения.');
    seen.add(identity);
  }
}

export async function saveRubricMcp(c:pg.PoolClient,id:string,revision:string,result:RubricUpdateResult,actor:string,fail:Fail) {
  const row=await readRubricUpdate(c,id,fail,true);
  if(row.state!=='draft'||row.revision!==revision) fail(409,'Обновление уже исследовано или изменено. Перечитайте задание.');
  validateRubricResult(row.context,result,fail);
  const {rows:[saved]}=await c.query<{revision:string}>(`UPDATE taxonomy.rubric_updates SET method='mcp',state='completed',
    started_at=clock_timestamp(),finished_at=clock_timestamp(),note=$2,changes=$3,revision=revision+1 WHERE id=$1 RETURNING revision`,
  [id,result.note,JSON.stringify(result.changes)]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'taxonomy.rubric.update.researched','success','taxonomy.rubric_updates',$2,$3)`,[actor,id,{method:'mcp',changes:result.changes.length}]);
  return {id,revision:saved!.revision};
}

type Operation={kind:'add'|'rename'|'move';code:string;parent_code:string|null;ru:string;uk:string;sort_order:number;
  from_path:string[];path:string[];uk_path:string[]};
type PlanItem={id:number;kind:RubricChange['kind'];from_path:string[];path:string[];uk_path:string[];
  status:'apply'|'exists'|'blocked';message:string;operations:Operation[]};
class ProposalConflict extends Error {}

function pathsFor(nodes:Map<string,Node>) {
  const paths=new Map<string,{path:string[];uk_path:string[]}>();
  function visit(node:Node):{path:string[];uk_path:string[]} {
    const saved=paths.get(node.code);
    if(saved) return saved;
    const parent=node.parent_code?visit(nodes.get(node.parent_code)!):{path:[],uk_path:[]};
    const result={path:[...parent.path,node.ru],uk_path:[...parent.uk_path,node.uk]};
    paths.set(node.code,result);
    return result;
  }
  for(const node of nodes.values()) visit(node);
  return paths;
}

export async function planRubricUpdate(c:pg.PoolClient,row:UpdateRow,ids:number[],fail:Fail) {
  if(row.state!=='completed') fail(409,'Сначала завершите исследование обновления.');
  if(ids.some(id=>!row.changes[id-1]||row.accepted_ids.includes(id))) fail(409,'Выбрано недоступное или уже утверждённое предложение.');
  const initial=await projectNodes(c),tree=await categoryTree(c);
  const actual=new Set(tree.map(node=>key(node.names))),resolve=await pathResolver(c,tree);
  const parents=await parentChoices(c,initial,tree);
  const original=new Map(row.context.project.map(node=>[key(node.path),node]));
  const changes=updateChanges(row);
  let nodes=new Map<string,Node>(initial.map(({path,uk_path,...node})=>[node.code,node]));
  let sort=Math.max(-1,...initial.map(node=>node.sort_order))+1;
  const items:PlanItem[]=[];
  for(const id of [...ids].sort((a,b)=>a-b)) {
    const change=changes[id-1]!;
    const manager=row.manager_edits?.[id];
    const local=new Map(nodes),operations:Operation[]=[];
    const pathMap=()=>pathsFor(local);
    const byPath=(path:string[])=>[...pathMap()].find(([,value])=>same(value.path,path))?.[0]??null;
    const reject=(message:string):never=>{throw new ProposalConflict(message);};
    function checkLabel(ru:string,uk:string,parent:string|null,ignore?:string) {
      if(!sameIdentifiers(ru,uk)) reject('Проверьте числа и обозначения в переводе.');
      const sibling=[...local.values()].find(node=>node.parent_code===parent&&node.code!==ignore&&
        (same([node.ru],[ru])||same([node.uk],[uk])));
      if(sibling) reject('На этом уровне уже есть рубрика с совпадающим названием RU или UA.');
    }
    function ensurePath(path:string[],uk_path:string[]) {
      let parent:string|null=null;
      for(let index=0;index<path.length;index++) {
        const ru=path[index]!,uk=uk_path[index]!,prefix=path.slice(0,index+1),ukPrefix=uk_path.slice(0,index+1);
        const found=byPath(prefix);
        if(found) {
          if(!same(pathMap().get(found)!.uk_path,ukPrefix)) reject('Название UA существующей рубрики отличается.');
          parent=found;continue;
        }
        if(changes.some(other=>other.id!==id&&!other.accepted&&other.kind!=='add'&&same(other.path,prefix)))
          reject('Этот путь связан с отдельным переименованием или переносом. Согласуйте его сначала или выберите нужного родителя.');
        checkLabel(ru,uk,parent);
        const code='update-'+fingerprint([row.id,key(prefix)]).slice(0,40);
        if(local.has(code)) reject('Путь уже менялся. Подготовьте новое обновление.');
        const node:Node={code,parent_code:parent,ru,uk,sort_order:Math.min(2147483647,sort++),category_id:null,revision:'1'};
        local.set(code,node);
        operations.push({kind:'add',code,parent_code:parent,ru,uk,sort_order:node.sort_order,from_path:[],path:prefix,uk_path:ukPrefix});
        parent=code;
      }
      return parent;
    }
    try {
      if(manager?.parent) {
        const parent=parents[manager.parent.kind].find(item=>item.id===manager.parent!.id);
        if(!parent||!manager.parent_path||!same(parent.path,manager.parent_path)||
          (manager.catalog_path&&!same(parent.catalog_path??[],manager.catalog_path)))
          reject('Выбранная родительская категория изменилась. Снова отредактируйте предложение.');
        if(parent!.uk_path.some((name,index)=>name!==null&&!same([name],[change.uk_path[index]!])) )
          reject('Украинское название выбранного родителя изменилось. Снова отредактируйте предложение.');
        if(manager.parent.kind==='project') {
          const currentParent=pathMap().get(manager.parent.id);
          if(!currentParent||!same(currentParent.path,manager.parent_path!)||!same(currentParent.uk_path,change.uk_path.slice(0,currentParent.path.length)))
            reject('Выбранный родитель изменяется этой же партией.');
        }
      }
      if(change.kind==='add') ensurePath(change.path,change.uk_path);
      else {
        const base=original.get(key(change.from_path));
        const source=base&&local.get(base.code);
        if(!source||!base) reject('Исходная рубрика отсутствует.');
        const current=pathMap().get(source!.code)!;
        if(JSON.stringify(current.path)===JSON.stringify(change.path)&&JSON.stringify(current.uk_path)===JSON.stringify(change.uk_path)) {
          // Such a proposal is already fulfilled by an earlier explicit change.
        } else {
          if(source!.revision!==base!.revision||!same(current.path,change.from_path)||!same(current.uk_path,base!.uk_path)) reject('Исходная рубрика изменилась.');
          const subtree=[...pathMap()].filter(([,value])=>within(value.path,current.path));
          const projected=projectedCategories(local.values(),tree);
          if(subtree.some(([code,value])=>Boolean(projected.get(code))||actual.has(key(resolve({category_paths:[value.path]})[0]!.names))))
            reject('Ветвь связана с действующим рубрикатором. Измените её в разделе «Категории».');
          if(items.some(item=>item.status!=='blocked'&&within(item.path,current.path)))
            reject('Эта ветвь уже используется другим выбранным изменением. Согласуйте перенос или переименование отдельно.');
          const parentPath=change.path.slice(0,-1),parentUk=change.uk_path.slice(0,-1);
          const oldParent=current.path.slice(0,-1);
          if(change.kind==='rename'?!same(parentPath,oldParent):same(parentPath,oldParent)) reject('Тип изменения не соответствует исходному и новому родителю.');
          if(within(parentPath,current.path)) reject('Нельзя перенести ветвь внутрь самой себя.');
          const parent=ensurePath(parentPath,parentUk);
          const ru=change.path.at(-1)!,uk=change.uk_path.at(-1)!;
          checkLabel(ru,uk,parent,source!.code);
          const next:Node={...source!,parent_code:parent,ru,uk,sort_order:parent===source!.parent_code?source!.sort_order:Math.min(2147483647,sort++),revision:String(BigInt(source!.revision)+1n)};
          local.set(source!.code,next);
          operations.push({kind:change.kind,code:source!.code,parent_code:parent,ru,uk,sort_order:next.sort_order,
            from_path:current.path,path:change.path,uk_path:change.uk_path});
        }
      }
      if(manager?.parent?.kind==='catalog') {
        const parentCode=byPath(manager.parent_path!);
        if(!parentCode||projectedCategories(local.values(),tree).get(parentCode)?.id!==manager.parent.id)
          reject('Путь проекта связан с другой категорией каталога. Выберите подходящего родителя проекта.');
      }
      nodes=local;
      items.push({...change,status:operations.length?'apply':'exists',message:operations.length?'Будет внесено в проект.':'Такой путь уже есть в проекте.',operations});
    } catch(error) {
      if(!(error instanceof ProposalConflict)) throw error;
      items.push({...change,status:'blocked',message:error.message,operations:[]});
    }
  }
  const conflicts=items.filter(item=>item.status==='blocked').map(item=>item.path.join(' / ')+' — '+item.message);
  const token=fingerprint([row.id,row.revision,initial,tree,items]);
  return {token,items,conflicts};
}

export async function approveRubricUpdate(c:pg.PoolClient,row:UpdateRow,ids:number[],token:string,actor:string,fail:Fail) {
  const plan=await planRubricUpdate(c,row,ids,fail);
  if(plan.token!==token) fail(409,'Проект или категории изменились. Повторите предварительный расчёт.');
  if(plan.conflicts.length) fail(409,plan.conflicts[0]);
  for(const item of plan.items) for(const op of item.operations) {
    if(op.kind==='add') await c.query(`INSERT INTO taxonomy.rubric_draft_nodes(code,parent_code,ru,uk,sort_order)
      VALUES($1,$2,$3,$4,$5)`,[op.code,op.parent_code,op.ru,op.uk,op.sort_order]);
    else await c.query(`UPDATE taxonomy.rubric_draft_nodes SET parent_code=$2,ru=$3,uk=$4,sort_order=$5,revision=revision+1 WHERE code=$1`,
      [op.code,op.parent_code,op.ru,op.uk,op.sort_order]);
  }
  const accepted=[...row.accepted_ids,...ids].sort((a,b)=>a-b);
  await c.query('UPDATE taxonomy.rubric_updates SET accepted_ids=$2,revision=revision+1 WHERE id=$1',[row.id,accepted]);
  await c.query(`INSERT INTO staff.audit_events(actor_user_id,event_code,outcome,resource_type,resource_id,details)
    VALUES($1,'taxonomy.rubric.update.approved','success','taxonomy.rubric_updates',$2,$3)`,[actor,row.id,{ids,items:plan.items}]);
  return {applied:plan.items.filter(item=>item.status==='apply').length,accepted:accepted.length};
}
