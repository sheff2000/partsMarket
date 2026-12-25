export type CompactPathTree = (string | [string, CompactPathTree, false?])[];

type Branch = {observed:boolean;children:Map<string,Branch>};

// Preserve paths that were explicitly supplied, including parent nodes. Some
// bounded selections contain descendants without their parent in the result.
export function compactPathTree(paths:readonly (readonly string[])[]):CompactPathTree {
  const roots=new Map<string,Branch>();
  for(const path of paths) {
    let children=roots;
    for(const [index,name] of path.entries()) {
      let branch=children.get(name);
      if(!branch) {
        branch={observed:false,children:new Map()};
        children.set(name,branch);
      }
      if(index===path.length-1) branch.observed=true;
      children=branch.children;
    }
  }
  function encode(children:Map<string,Branch>):CompactPathTree {
    return [...children].map(([name,branch])=>{
      if(!branch.children.size) return name;
      const descendants=encode(branch.children);
      return branch.observed ? [name,descendants] : [name,descendants,false];
    });
  }
  return encode(roots);
}

export const compactPathTreeGuide='Компактное дерево: строка — конечный узел, [название, дочерние узлы] — узел с потомками; третий элемент false означает общий префикс, которого нет в исходной выборке. Полный путь складывается из названий всех предков и самого узла.';
