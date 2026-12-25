import { compactPathTree } from './compact-paths.js';
import type { RubricUpdateContext } from './rubric-update-contract.js';

type ProjectTree = [string,string,boolean|null,ProjectTree?][];

export function compactProjectTree(project:RubricUpdateContext['project']):ProjectTree {
  const tree:ProjectTree=[];
  for(const item of project) {
    let siblings=tree;
    for(const [index,ru] of item.path.entries()) {
      const uk=item.uk_path[index]!;
      let branch=siblings.find(node=>node[0]===ru&&node[1]===uk);
      if(!branch) {
        branch=[ru,uk,null];
        siblings.push(branch);
      }
      if(index===item.path.length-1) branch[2]=item.linked;
      else siblings=branch[3]??=[];
    }
  }
  return tree;
}

type ReferenceGroup = {
  source_name:string;snapshot_date:string;complete:boolean;urls:string[];
  items:[number,number,string[],string[]?][];
};

// Keep every selected ref and its exact public URL. Group identical metadata
// and omit duplicate translations to avoid repeatedly sending the same text.
export function compactUpdateReferences(references:RubricUpdateContext['references']):ReferenceGroup[] {
  const groups=new Map<string,ReferenceGroup>();
  for(const {ref,source_name,snapshot_date,path,ru_path,source_url,complete} of references) {
    const key=JSON.stringify([source_name,snapshot_date,complete]);
    let group=groups.get(key);
    if(!group) {
      group={source_name,snapshot_date,complete,urls:[],items:[]};
      groups.set(key,group);
    }
    let urlIndex=group.urls.indexOf(source_url);
    if(urlIndex===-1) urlIndex=group.urls.push(source_url)-1;
    group.items.push(JSON.stringify(path)===JSON.stringify(ru_path)?[ref,urlIndex,path]:[ref,urlIndex,path,ru_path]);
  }
  return [...groups.values()];
}

export function compactRubricContext(context:RubricUpdateContext) {
  return {scope:context.scope,basis:context.basis,project:compactProjectTree(context.project),
    catalog:compactPathTree(context.catalog),references:compactUpdateReferences(context.references)};
}

export const compactRubricGuide='project — двуязычное дерево [название RU, название UA, linked, необязательные дочерние узлы]. linked=null означает только префикс, отсутствующий в выборке. Восстанови полные пути с названиями всех предков.';
export const compactReferenceGuide='references — группы ориентиров с общим источником, датой и полнотой. Каждый items содержит [ref, индекс публичного URL в urls (от нуля), оригинальный путь, необязательный русский путь]; без последнего поля русский путь совпадает с оригинальным. В ответе укажи номера ref, а не индексы URL.';
