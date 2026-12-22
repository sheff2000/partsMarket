'use strict';

const carPath='/api/fitment/vehicles';
const vehicleLabel=v=>[v.make,v.model,v.model_year].filter(Boolean).join(' ');
const carButton=(text,onClick,cls='')=>el('button',{type:'button',class:cls,onClick},text);
const carState=(label,state='')=>el('span',{class:'pm-state '+state},label);

// Both tables keep the same headings when stacked on narrow screens.
function carTable(headers) {
  const body=el('tbody');
  const table=el('table',{class:'fit-table'},el('thead',{},el('tr',{},headers.map(([title,cls])=>
    el('th',{scope:'col',class:cls||''},title)))),body);
  const add=(...values)=>body.append(el('tr',{class:'fit-row'},values.map((content,i)=>
    el('td',{'data-label':headers[i][0]},el('div',{},content)))));
  return {table,body,add};
}

function carDialog(title,fields,actions,submit) {
  const error=el('div',{class:'fit-error',role:'alert',tabIndex:-1});
  const dialog=el('dialog',{class:'fit-editor','aria-label':title});
  const close=()=>dialog.close();
  const form=el('form',{},el('div',{class:'fit-fields'},el('h2',{},title),fields,error),
    el('div',{class:'actions'},actions,carButton('Закрыть без сохранения',close)));
  const report=e=>{error.textContent=errorText(e);error.focus();};
  form.onsubmit=event=>{
    event.preventDefault();
    const data=formValues(form);
    catalogSubmit(form,async()=>{
      error.textContent='';
      form.inert=true;
      try { await submit(data,event.submitter?.value,dialog); }
      catch(e) { form.inert=false;report(e); }
      finally { form.inert=false; }
    });
  };
  dialog.oncancel=e=>{if(form.inert)e.preventDefault();};
  dialog.onclose=()=>{window.removeEventListener('hashchange',close);dialog.remove();};
  window.addEventListener('hashchange',close);
  dialog.append(form);
  document.body.append(dialog);
  dialog.showModal();
  return {form,dialog,report};
}

function carFields(rows,initial={}) {
  const make=inputField('Марка','make',initial.make,{id:'car-make',maxLength:100,required:true});
  const model=inputField('Модель','model',initial.model,{id:'car-model',maxLength:100,required:true});
  const year=inputField('Модельный год','model_year',initial.model_year,{id:'car-year',type:'number',min:1886,max:2200,required:true});
  const makeList=el('datalist',{id:'car-makes'}),modelList=el('datalist',{id:'car-models'});
  const options=names=>[...new Set(names)].map(value=>el('option',{value}));
  makeList.append(...options(rows.map(v=>v.make)));
  const makeInput=make.querySelector('input');
  makeInput.setAttribute('list',makeList.id);
  model.querySelector('input').setAttribute('list',modelList.id);
  const suggest=()=>modelList.replaceChildren(...options(rows.filter(v=>v.make.toLowerCase()===makeInput.value.trim().toLowerCase()).map(v=>v.model)));
  makeInput.addEventListener('input',suggest);
  suggest();
  return [el('div',{class:'fields'},make,model,year),makeList,modelList];
}

async function vehicleDirectory() {
  const manage=has('catalog.manage');
  const params=catalogLocation().params;
  let {vehicles}=await api(carPath),filtered=vehicles,page=Number(params.get('page'))-1;
  const status=el('p',{class:'help',role:'status'}),results=el('div',{class:'fit-tables vehicle-list'});
  const filters=[
    ['make','Марка','Все марки'],['model','Модель','Все модели'],['model_year','Модельный год','Все годы']
  ].map(([key,label,all],i)=>{
    const field=catalogSelect(label,'vehicle-'+key,[]),select=field.querySelector('select');
    select.onchange=()=>{page=0;applyFilters(i+1);};
    return {key,all,field,select};
  });
  const search=inputField('Поиск автомобиля','q',params.get('q'),{type:'search',placeholder:'Название, год или другое написание',
    onInput:()=>{page=0;render();}});
  const query=search.querySelector('input');
  const reset=carButton('Сбросить',()=>{query.value='';page=0;applyFilters();});
  const host=el('section',{class:'panel vehicle-directory'},
    el('div',{class:'toolbar'},el('h2',{},'Автомобили'),manage?carButton('Добавить автомобиль',add,'primary'):null),
    el('div',{class:'fields vehicle-filters'},filters.map(f=>f.field),search,reset),
    status,results);
  // Only rebuild downstream choices on change. Text search narrows the resulting rows.
  function applyFilters(start=0,values={}) {
    filtered=vehicles;
    filters.forEach(({key,all,select},i)=>{
      if(i>=start) {
        const options=[...new Set(filtered.map(v=>String(v[key])))];
        options.sort((a,b)=>key==='model_year'?Number(b)-Number(a):a.localeCompare(b,'ru',{numeric:true}));
        select.replaceChildren(el('option',{value:''},all),...options.map(value=>
          el('option',{value,selected:value===String(values[key])},value)));
        select.disabled=!options.length;
      }
      const value=select.value;
      if(value) filtered=filtered.filter(v=>String(v[key])===value);
    });
    render();
  }
  const selected=()=>Object.fromEntries(filters.map(({key,select})=>[key,select.value]));
  const success=async (message,saved)=>{
    vehicles=(await api(carPath)).vehicles;
    if(saved) {query.value='';page=0;}
    applyFilters(0,saved||selected());
    status.textContent=message+' '+status.textContent;
  };
  function add() {
    carDialog('Добавить автомобиль',[carFields(vehicles),
      el('p',{class:'help'},'Для каждого модельного года создаётся одна запись. Уже известный автомобиль будет использован повторно.')],
      el('button',{type:'submit',class:'primary'},'Сохранить'),async(d,_,dialog)=>{
        const saved=await api(carPath,{method:'POST',body:{...d,model_year:Number(d.model_year)}});
        dialog.close();
        await success('В рубрикаторе есть '+vehicleLabel(saved)+'.',saved);
      });
  }
  function aliases(v) {
    const names=[...v.make_aliases,...v.model_aliases];
    carDialog('Другие написания · '+v.make+' '+v.model,[
      names.length?el('p',{},names.join(', ')):null,
      catalogSelect('Для чего добавить другое написание','kind',[['model','Модель '+v.model],['make','Марка '+v.make]]),
      inputField('Другое написание','name','',{required:true,maxLength:100,id:'car-alias'}),
      el('p',{class:'help'},'Название будет распознаваться во всех годах. Для модели правило действует в пределах марки. Дефисы, пробелы и регистр уже учитываются автоматически.')],
      el('button',{type:'submit',class:'primary'},'Добавить написание'),async(d,_,dialog)=>{
        await api(carPath+'/'+v.id+'/aliases',{method:'POST',body:d});
        dialog.close();await success('Написание добавлено.');
      });
  }
  function render() {
    const key=s=>s.toLowerCase().normalize('NFKC').replace(/[\s‐‑–—-]/g,'');
    const term=key(query.value);
    const found=term?filtered.filter(v=>[vehicleLabel(v),...v.make_aliases,...v.model_aliases].some(s=>key(s).includes(term))):filtered;
    if(!Number.isInteger(page)||page<0||page*50>=found.length) page=0;
    if(host.isConnected) {
      const next=new URLSearchParams();
      for(const [name,value] of Object.entries(selected())) if(value) next.set(name,value);
      if(query.value) next.set('q',query.value);
      if(page) next.set('page',String(page+1));
      history.replaceState(null,'',catalogPath('vehicles','',next));
    }
    const {table,add}=carTable([['Год','fit-year'],['Марка и модель'],['Запчасти'],['Описание RU / UA'],['Действия']]);
    for(const v of found.slice(page*50,page*50+50)) {
      const names=[...v.make_aliases,...v.model_aliases];
      const state=v.reviewed?carState('Проверено','ready'):v.reviewed===false?carState('Черновик','review'):carState('Нет текста');
      const job={running:'ИИ в работе',failed:'Ошибка ИИ',completed:'Есть ответ ИИ'}[v.research_status];
      const link=catalogPath('parts','',new URLSearchParams({vehicle_id:v.id}));
      add(el('strong',{},v.model_year),[el('strong',{},v.make+' '+v.model),names.length?el('small',{},names.join(', ')):null],
        v.part_count?catalogLink('Связано · '+v.part_count,link):'Нет связей',
        [state,job?el('small',{},job):null],
        [carButton('Описание и SEO',()=>vehiclePage(v,success).catch(catalogError),'fit-edit'),
          manage?carButton('Другие написания',()=>aliases(v),'fit-edit'):null]);
    }
    status.textContent='Найдено · '+found.length+' из '+vehicles.length;
    const prev=carButton('Назад',()=>{page--;render();}),next=carButton('Далее',()=>{page++;render();});
    prev.disabled=!page;next.disabled=(page+1)*50>=found.length;
    results.replaceChildren(found.length?table:el('p',{class:'help'},vehicles.length?'Нет совпадений. Измените фильтры или очистите поиск.':
      'Здесь появятся автомобили, добавленные вручную или при подтверждении связей с запчастями.'));
    if(found.length>50) results.append(el('div',{class:'actions'},prev,'Страница '+(page+1),next));
  }
  applyFilters(0,Object.fromEntries(params));
  return host;
}

async function vehiclePage(v,success) {
  const path=carPath+'/'+v.id,manage=has('catalog.manage');
  const {saved,latest}=await api(path);
  const draft=el('div'),title=vehicleLabel(v);
  const fields=[['description','Описание',4000],['advice','Как подобрать запчасть',3000],['seo_title','SEO-заголовок',300],['seo_description','SEO-описание',600]];
  const languages=['ru','uk'];
  const copy=languages.map(lang=>el('section',{},el('h3',{},partLanguages[lang]),
    fields.map(([key,label,maxLength])=>inputField(label,lang+'_'+key,saved?.[lang][key],
      {readOnly:!manage,tag:key==='seo_title'?'input':'textarea',maxLength,rows:3}))));
  const {form,dialog,report}=carDialog(title,[draft,el('div',{class:'fields car-copy'},copy),
    inputField('Источники · по одному адресу на строке','sources',saved?.sources.join('\n'),{tag:'textarea',rows:3,readOnly:!manage})],
    manage?[el('button',{type:'submit',class:'primary',value:'review'},'Утвердить оба текста'),
      el('button',{type:'submit',value:'draft'},'Сохранить черновик')]:null,async(d,mode,dialog)=>{
      const body={revision:saved?.revision||'0',reviewed:mode==='review',sources:d.sources.split(/\s+/).filter(Boolean)};
      for(const lang of languages) body[lang]=Object.fromEntries(fields.map(([key])=>[key,d[lang+'_'+key]]));
      await api(path,{method:'PUT',body});
      dialog.close();await success('Описание сохранено.');
    });
  async function launch() {
    try {
      const order=await researchOrder({title:'Описание автомобиля с ИИ',detail:title+' · RU и UA. Ответ появится отдельно от сохранённого текста.'});
      if(!order || !dialog.open) return;
      await api('/api/research/vehicles/'+v.id,{method:'POST',body:order});
      show({status:'running'});
    } catch(e) {report(e);}
  }
  function show(job) {
    if(!dialog.open) return;
    if(job?.status==='running') {
      draft.replaceChildren(carState('ИИ готовит описание…','running'));
      setTimeout(async()=>{if(dialog.open) try {show((await api(path)).latest);} catch(e) {report(e);}},2000);
      return;
    }
    draft.replaceChildren();
    if(job?.error) draft.append(el('p',{class:'fit-error'},job.error));
    const r=job?.result;
    if(r) {
      const pick=carButton('Подставить ответ в форму',()=>{
        for(const lang of languages) for(const [key] of fields) form.elements[lang+'_'+key].value=r[lang][key];
        form.elements.sources.value=r.sources.map(s=>s.url).join('\n');
        pick.textContent='Подставлено · проверьте перед сохранением';
      });
      draft.append(el('details',{open:!saved},el('summary',{},'Ответ ИИ · '+date(job.started_at)),
        languages.map(lang=>el('p',{},fields.map(([key])=>r[lang][key]).filter(Boolean).join(' · '))),
        r.sources.map(s=>el('p',{},sourceLink(s),' · ',s.findings)),el('p',{class:'help'},r.uncertainty),
        manage?pick:null));
    }
    if(manage) draft.append(carButton(r?'Новый запрос ИИ':'Подготовить с ИИ',launch));
  }
  show(latest);
}
