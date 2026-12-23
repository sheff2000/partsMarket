import type pg from 'pg';

const clean=(s:string)=>s.trim().replace(/\s+/g,' ');

export function specConflicts(specs:pg.QueryResultRow[],items?:pg.QueryResultRow[]) {
  const values=new Map<string,Set<string>>();
  for(const a of items??[]) {
    const name=clean(a.parameter).toLowerCase();
    if(!values.has(name)) values.set(name,new Set());
    values.get(name)!.add(clean(a.value+' '+a.unit).toLowerCase());
  }
  for(const spec of specs) {
    if(spec.pending || spec.stale || spec.state==='na') continue;
    const set=values.get(clean(spec.name).toLowerCase());
    if(set) set.add(spec.state==='absent'?'':clean(spec.value+' '+spec.unit).toLowerCase());
  }
  return [...values].filter(([,set])=>set.size>1).map(([name])=>name);
}
