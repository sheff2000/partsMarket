// Confirmed spelling rules are specific to the make and the full model
// name. Never strip an unknown suffix, a numeric index or a body style.
export const separateVersions=[
  {make:'Honda',name:'Accord Hybrid',model:'Accord',field:'engine',value:'Hybrid'},
  {make:'Audi',name:'Q7 4M',model:'Q7',field:'generation',value:'4M'},
  {make:'Subaru',name:'Impreza GK',model:'Impreza',field:'generation',value:'GK'},
] as const;

const key=(name:string)=>name.normalize('NFKC').toLowerCase().replace(/[\s‐‑–—-]+/gu,'');
export function modelRule(make:string,model:string) {
  return separateVersions.find(v=>key(v.make)===key(make) && key(v.name)===key(model));
}

export function baseVehicle<T extends {make:string;model:string}>(v:T,details:Record<string,string>) {
  const rule=modelRule(v.make,v.model);
  if(!rule) return {model:v.model,details};
  const {field,value,model}=rule;
  const current=details[field];
  if(!current) return {model,details:{...details,[field]:value}};
  if(key(current)===key(value)) return {model,details};
  if(field==='generation' || /без гибрид|не гибрид|non[- ]?hybrid|без гібрид|не гібрид/iu.test(current)) return null;
  if(/\b(?:hybrid|phev|hev|mhev)\b|гибрид|гібрид/iu.test(current)) return {model,details};
  const engine=current+' Hybrid';
  return engine.length<=160?{model,details:{...details,engine}}:null;
}
