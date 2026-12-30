import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import vm from 'node:vm';

// Run the actual unbundled admin modules with a minimal in-memory DOM and
// controlled API promises. Browser layout is verified separately.
class Element {
  [key: string]: any;
  children: (Element|string)[]=[];
  parentElement: Element|null=null;
  isConnected=true;
  attributes: Record<string,string>={};
  dataset: Record<string,string>={};
  value='';
  checked=false;
  disabled=false;
  private classes=new Set<string>();
  classList={add:(...names:string[])=>names.forEach(n=>this.classes.add(n)),remove:(...names:string[])=>names.forEach(n=>this.classes.delete(n)),
    contains:(name:string)=>this.classes.has(name),toggle:(name:string,force?:boolean)=>{const active=force??!this.classes.has(name);if(active)this.classes.add(name);else this.classes.delete(name);return active;}};
  constructor(readonly tagName:string,props:Record<string,any>={},...children:any[]) {
    for(const [key,value] of Object.entries(props)) {
      if(key==='class') this.classList.add(...String(value).split(' ').filter(Boolean));
      else if(key.startsWith('on')) this[key.toLowerCase()]=value;
      else {this[key]=value;this.attributes[key]=String(value);if(key.startsWith('data-'))this.dataset[key.slice(5)]=String(value);}
    }
    this.append(...children);
    if(tagName==='select') this.value=String(this.querySelectorAll('option').find(n=>n.selected)?.value??'');
  }
  append(...children:any[]) {for(const child of children.flat(Infinity)) if(child!=null&&child!==false) {
    if(child instanceof Element){child.parentElement=this;this.children.push(child);} else this.children.push(String(child));
  }}
  prepend(...children:any[]) {const original=this.children;this.children=[];this.append(...children,...original);}
  replaceChildren(...children:any[]) {this.children=[];this.append(...children);}
  get textContent():string {return this.children.map(n=>n instanceof Element?n.textContent:n).join('');}
  set textContent(value:string) {this.replaceChildren(value);}
  get firstChild() {return this.children[0];}
  get childElementCount() {return this.children.filter(n=>n instanceof Element).length;}
  setAttribute(key:string,value:string) {this.attributes[key]=String(value);}
  addEventListener(event:string,fn:Function) {this['on'+event]=fn;}
  matches(selector:string) {
    const match=/^([a-z]+)?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/.exec(selector);
    return !!match&&(!match[1]||this.tagName===match[1])&&(!match[2]||this.classes.has(match[2]))&&
      (!match[3]||(match[4]===undefined?match[3] in this.attributes:this.attributes[match[3]]===match[4]));
  }
  querySelectorAll(selector:string):Element[] {return this.children.flatMap(n=>n instanceof Element?[...(n.matches(selector)?[n]:[]),...n.querySelectorAll(selector)]:[]);}
  querySelector(selector:string) {return this.querySelectorAll(selector)[0]??null;}
  closest(selector:string):Element|null {return this.matches(selector)?this:this.parentElement?.closest(selector)??null;}
  focus() {} scrollIntoView() {} showModal() {} close() {this.onclose?.();}
  remove() {if(this.parentElement)this.parentElement.children=this.parentElement.children.filter(n=>n!==this);}
  getBoundingClientRect() {return {left:0,top:0,width:this.width??400,height:this.height??300};}
  getClientRects() {return [{}];}
  getContext() {return {clearRect(){},drawImage(){},beginPath(){},rect(){},fill(){},strokeRect(){}};}
  setPointerCapture() {}
}
const el=(tag:string,props?:Record<string,any>,...children:any[])=>new Element(tag,props,...children);
const section=(title:string,...nodes:any[])=>el('section',{},el('h2',{},title),...nodes);
function byText(root:Element,tag:string,text:string) {
  const node=root.querySelectorAll(tag).find(n=>n.textContent===text);
  assert.ok(node,`Missing ${tag}: ${text}`);
  return node;
}
function deferred<T>() {let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
async function moduleContext(file:string,extra:Record<string,any>) {
  const body=el('body');
  const context=vm.createContext({el,section,console,URLSearchParams,location:{hash:'#suppliers/s/source/p/rows'},pageVersion:1,
    document:{body},has:()=>false,date:()=>'',notice:()=>{},errorText:(e:Error)=>e.message,table:()=>el('table'),badge:(label:string)=>el('span',{},label),
    inputField:(_label:string,name:string,value:string,props:Record<string,any>={})=>el('div',{},el(props.tag||'input',{name,value,...props})),
    catalogLink:(text:string)=>el('a',{},text),catalogPath:()=>'',shortId:(s:string)=>s,error:()=>{},
    partArticle:()=> 'SYN-1',IntersectionObserver:class{observe(){} unobserve(){} disconnect(){}},
    Image:class{naturalWidth=400;naturalHeight=300;onload?:()=>void;set src(_value:string){this.onload?.();}},...extra});
  vm.runInContext(await readFile(new URL(`../../frontend/admin/${file}`,import.meta.url),'utf8'),context);
  return context;
}

it('ignores a delayed supplier rows response after navigating elsewhere',async()=>{
  const pending=deferred<any>();let calls=0;
  const location={hash:'#suppliers/s/source/p/rows'},history={replaceState:(_a:unknown,_b:string,hash:string)=>{location.hash=hash;}};
  const context=await moduleContext('suppliers.js',{location,history,api:()=>++calls===1?Promise.resolve({page:1,page_size:50,total:100,rows:[]}):pending.promise});
  const panel=await context.supplierRowsPanel({supplier_id:'s',id:'p',status:'active'});
  const request=byText(panel,'button','Далее').onclick();
  assert.equal(calls,2);
  location.hash='#catalog';context.pageVersion++;
  pending.resolve({page:2,page_size:50,total:100,rows:[]});await request;
  assert.equal(location.hash,'#catalog');
});

it('keeps the last supplier editor selected when an older response arrives later',async()=>{
  const a=deferred<any>(),b=deferred<any>();
  const context=await moduleContext('suppliers.js',{api:(path:string)=>path.includes('/A/')?a.promise:b.promise});
  const host=el('div');
  const first=context.supplierRowCatalogEditor(host,'A',()=>{}),second=context.supplierRowCatalogEditor(host,'B',()=>{});
  b.resolve({row:{brand:'Example',article:'B',name:'Second'}});await second;
  assert.match(host.textContent,/Example · B/);
  a.resolve({row:{brand:'Example',article:'A',name:'First'}});await first;
  assert.match(host.textContent,/Example · B/);
  assert.doesNotMatch(host.textContent,/Example · A/);
});

it('does not close a newer supplier editor when an older mutation completes',async()=>{
  const mutation=deferred<any>();let refreshes=0;
  const context=await moduleContext('suppliers.js',{has:()=>true,api:(path:string,options?:any)=>options?mutation.promise:
    Promise.resolve({row:{brand:'Example',article:path.includes('/A/')?'A':'B'},link:{part_id:'p'},expected:{}})});
  const host=el('div');
  await context.supplierRowCatalogEditor(host,'A',()=>{refreshes++;});
  const pending=byText(host,'button','Снять связь').onclick();
  await context.supplierRowCatalogEditor(host,'B',()=>{refreshes++;});
  mutation.resolve({outcome:'linked'});await pending;
  assert.match(host.textContent,/Example · B/);
  assert.equal(refreshes,1);
});

it('allows manual selection of a diagram outline with labeled numeric controls',async()=>{
  let submitted:any;
  const context=await moduleContext('images.js',{has:()=>true,api:async(_path:string,options:any)=>{submitted=options.body;return {id:'new'};}});
  const files=context.mediaFiles({id:'part',brand_name:'Synthetic',revision:'1',brand_revision:'1'},{diagram:'Схема'},async()=>{},el('div'),{});
  const group=files.group([{id:'diagram',revision:'1',file_digest:'digest',kind:'diagram',caption:'Схема',decision:'exact',rights:'allowed',callout:'',width:400,height:300}],()=>{});
  byText(group,'button','Выделить контур').onclick();
  const dialog=context.document.body.querySelector('dialog');
  const inputs=dialog.querySelectorAll('input[type="number"]');
  assert.equal(inputs.length,4);
  const values=['20','30','100','90'];
  for(const [index,input] of inputs.entries()){input.value=values[index]!;input.oninput?.();}
  const save=byText(dialog,'button','Сохранить контур отдельно');
  assert.equal(save.disabled,false);
  inputs[2].value='500';inputs[2].oninput?.();assert.equal(save.disabled,true);
  inputs[2].value='100';inputs[2].oninput?.();assert.equal(save.disabled,false);
  await save.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(submitted.region)),{left:20,top:30,width:100,height:90});
});

it('restores selected photo candidates after rebuilding a source gallery',async()=>{
  let candidates=[{digest:'a',token:'one',width:160,height:120,kind:'photo'},
    {digest:'b',token:'two',width:160,height:120,kind:'photo'},
    {digest:'c',token:'three',width:160,height:120,kind:'photo'}];
  const context=await moduleContext('images.js',{has:()=>true,api:async()=>({candidates})});
  const files=context.mediaFiles({id:'part',brand_name:'Synthetic',revision:'1',brand_revision:'1'},
    {photo:'Фото'},async()=>{},el('div'),{});
  const row={id:'material',source_id:'source',url:'https://example.org/catalog',revision:'1',current_revision:'1',kind:'photo',caption:'Фото',callout:''};
  async function render(){
    const group=el('article',{class:'pm-source'},files.group([row],()=>{}));
    files.showPage('source');await new Promise<void>(resolve=>setImmediate(resolve));
    return group;
  }
  const first=await render();byText(first,'button','Выбрать несколько').onclick();
  const checks=first.querySelectorAll('.pm-pick').map(n=>n.querySelector('input'));
  assert.equal(checks.length,3);
  for(const check of checks.slice(0,2)){assert.ok(check);check.checked=true;check.onchange();}
  files.reset([]);const second=await render();
  assert.ok(second.querySelector('.pm-page-images')?.classList.contains('selecting'));
  assert.deepEqual(second.querySelectorAll('.pm-pick').map(n=>n.querySelector('input')?.checked),[true,true,false]);
  candidates=[candidates[1]!,candidates[2]!];row.revision='2';
  files.reset([]);const third=await render();
  assert.deepEqual(third.querySelectorAll('.pm-pick').map(n=>n.querySelector('input')?.checked),[true,false]);
  assert.match(third.textContent,/Недоступно.*1/);
  assert.equal(files.reset([],new Set()),1);
  const restored=await render();
  assert.equal(restored.querySelector('.pm-page-images')?.classList.contains('selecting'),false);
});

it('does not reopen an older create-and-link request after paging and selecting another row',async()=>{
  const waiting=deferred<any>();let loads=0,oldOpens=0;
  const table=(_head:any,rows:any[])=>el('table',{},rows.map(row=>el('tr',{},row.map((cell:any)=>el('td',{},cell)))));
  const data=(id:string)=>({page:loads,page_size:1,total:2,rows:[{id,data:{brand:'Example',article:id,name:id},raw_fields:[]}]});
  const context=await moduleContext('suppliers.js',{has:()=>true,table,history:{replaceState:()=>{}},api:(path:string)=>{
    if(path.includes('/rows?'))return Promise.resolve(data(++loads===1?'A':'B'));
    if(path.includes('/A/catalog')){oldOpens++;return oldOpens===1?waiting.promise:Promise.resolve({row:{brand:'Example',article:'A'},link:{part_id:'old'},expected:{}});}
    if(path.includes('/B/catalog'))return Promise.resolve({row:{brand:'Example',article:'B'},link:{part_id:'new'},expected:{}});
    throw Error('Unexpected '+path);
  }});
  context.supplierCatalogJobsPanel=async()=>el('div');
  const panel=await context.supplierRowsPanel({supplier_id:'s',id:'p',status:'active'});
  const create=byText(panel,'button','Создать и связать').onclick();
  await byText(panel,'button','Далее').onclick();
  await byText(panel,'button','Выбрать деталь').onclick();
  assert.match(panel.textContent,/Связь строки с каталогомExample · B/);
  waiting.resolve({brand:null});await create;
  assert.equal(oldOpens,1);
  assert.match(panel.textContent,/Связь строки с каталогомExample · B/);
});

it('ignores older pagination before a same-source browser hashchange is dispatched',async()=>{
  const pending=deferred<any>();let calls=0;
  const location={hash:'#suppliers/s/source/p/rows'},history={replaceState:(_a:unknown,_b:string,hash:string)=>{location.hash=hash;}};
  const context=await moduleContext('suppliers.js',{location,history,api:()=>++calls===1?Promise.resolve({page:1,page_size:50,total:150,rows:[]}):pending.promise});
  const panel=await context.supplierRowsPanel({supplier_id:'s',id:'p',status:'active'});
  const request=byText(panel,'button','Далее').onclick();
  location.hash='#suppliers/s/source/p/rows?page=3';
  pending.resolve({page:2,page_size:50,total:150,rows:[]});await request;
  assert.equal(location.hash,'#suppliers/s/source/p/rows?page=3');
});

it('offers an explicit once-reserved restart for parked media without treating it as busy',async()=>{
  const parked={id:'parked',block:'media',status:'running',parked:true,resume_allowed:true,model:'gpt-test'};
  const running={id:'live',block:'locate',status:'running',parked:false,model:'gpt-test'};
  const context=await moduleContext('research.js',{has:()=>true,api:async()=>({runs:[parked,running],failures:[]}),catalogSubmit:(_button:any,action:()=>Promise<void>)=>action()});
  let selected:any,ordered:any;
  context.researchOrder=async(options:any)=>{ordered=options;return {model:'gpt-test',settings_revision:'1'};};
  const media={launch:el('span'),progress:el('span')};
  const actions={start:async(block:string,choice:any)=>{selected={block,...choice};}};
  context.updateMediaResearch({id:'p',brand_name:'Synthetic',primary_number:'SYN-1'},actions,media,[running],[],[parked]);
  const launch=byText(media.launch,'button','Продолжить поиск');
  assert.equal(launch.disabled,false);
  await launch.onclick();
  assert.equal(ordered.resume.model,'gpt-test');
  assert.deepEqual(selected,{block:'media',model:'gpt-test',settings_revision:'1'});
  assert.match(media.progress.textContent,/Приостановлено/);
});

it('does not require an additional daily quota slot for confirming an already reserved parked run',async()=>{
  const config={model:'gpt-test',models:[{id:'gpt-test',provider:'openai',name:'Test model'}],enabled:true,revision:'9',daily_limit:2,used:2,
    providers:{openai:{configured:true},anthropic:{configured:false}}};
  const window={addEventListener(){},removeEventListener(){}};
  const context=await moduleContext('research.js',{window,api:async()=>config,
    catalogSelect:(_label:string,name:string,options:[string,string][],value:string)=>el('div',{},el('select',{name},options.map(([key,label])=>el('option',{value:key,selected:key===value},label))))});
  const choice=context.researchOrder({title:'Найти фото и схемы',detail:'Synthetic',resume:{model:'gpt-test'}});
  await new Promise<void>(resolve=>setImmediate(resolve));
  const dialog=context.document.body.querySelector('dialog');
  assert.ok(dialog);
  assert.match(dialog.textContent,/зарезервирован/);
  assert.equal(byText(dialog,'button','Продолжить поиск').disabled,false);
  const form=dialog.querySelector('form');form.elements={namedItem:()=>({value:'gpt-test'})};
  form.onsubmit({preventDefault(){}});
  assert.deepEqual(JSON.parse(JSON.stringify(await choice)),{model:'gpt-test',settings_revision:'9'});
});
