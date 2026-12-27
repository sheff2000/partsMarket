'use strict';

const specDirectoryEndpoint = '/api/specifications/directory';
const specDirectoryKinds = { text:'Текст', number:'Число', boolean:'Да / нет', choice:'Список' };

function specificationDirectoryNav(subsection='directory') {
  const link = (title, href, active) => catalogLink(title, href, active ? {class:'active','aria-current':'page'} : {});
  const pages=[['directory','Справочник'],['approval','Согласование'],['proposals','Новые предложения'],['rework','Доработка'],['history','История']];
  return el('nav',{class:'spec-directory-nav','aria-label':'Разделы характеристик'},pages.map(([key,label])=>
    link(label,catalogPath('specifications',key==='directory'?'':key),subsection===key)));
}

function specificationDefinitionLabel(parameter) {
  return parameter.name+(parameter.unit?' · '+parameter.unit:'');
}

function specificationDefinitionState(parameter) {
  return parameter.deleted_at?'deleted':parameter.merged_into?'merged':'active';
}

async function specificationDirectoryPage(params) {
  let data=await api(specDirectoryEndpoint), page=1;
  const manage=has('catalog.manage'), pageSize=50;
  const status=el('div',{class:'notice',role:'status',tabIndex:-1});
  const searchField=catalogField('Найти характеристику','spec_directory_search',params.get('q')||'',
    {type:'search',placeholder:'Название, синоним, значение'});
  const search=searchField.querySelector('input');
  const typeField=catalogSelect('Тип запчасти','spec_directory_type',[['','Все типы'],['unlinked','Без набора типа'],
    ...data.types.map(type=>[type.id,type.name])],params.get('type')||'');
  const typeFilter=typeField.querySelector('select');
  const scopeField=catalogSelect('Назначение','spec_directory_scope',[['','Все'],['common','Общие'],['specific','Не общие'],['identification','Идентификация']]);
  const scope=scopeField.querySelector('select');
  const kindField=catalogSelect('Формат','spec_directory_kind',[['','Все форматы'],...Object.entries(specDirectoryKinds)]);
  const kindFilter=kindField.querySelector('select');
  const stateField=catalogSelect('Состояние','spec_directory_state',[['active','Действующие'],['merged','Объединённые'],['deleted','Удалённые'],['all','Все']],'active');
  const stateFilter=stateField.querySelector('select');
  const summary=el('span',{role:'status',class:'muted'});
  const previous=el('button',{type:'button',onClick:()=>changePage(-1)},'Назад');
  const next=el('button',{type:'button',onClick:()=>changePage(1)},'Далее');
  const paging=el('div',{class:'actions'},previous,next);
  const list=el('div',{class:'spec-directory-list'});
  const create=el('button',{type:'button',class:'primary',onClick:()=>edit()},'Новая характеристика');
  const refresh=el('button',{type:'button',onClick:()=>reload()},'Обновить');
  const clear=el('button',{type:'button',onClick:()=>{
    search.value=typeFilter.value=scope.value=kindFilter.value='';stateFilter.value='active';filterChanged();search.focus();
  }},'Сбросить фильтры');
  const host=section('Справочник характеристик',el('div',{},status,
    el('p',{class:'help spec-directory-scope'},'Общие характеристики имеют приоритет для всех типов. Наборы типов показывают явные привязки.'),
    el('div',{class:'spec-directory-filters'},searchField,typeField,scopeField,kindField,stateField),
    el('div',{class:'toolbar spec-directory-results'},summary,el('div',{class:'actions'},clear,refresh)),
    list,paging),manage?create:null);
  host.classList.add('spec-directory');

  function feedback(message,error=false,focus=true) {
    status.className='notice '+(error?'error':'success');status.textContent=message;
    if(focus&&message&&host.isConnected) status.focus();
  }
  async function reload(message,focusId) {
    refresh.disabled=true;
    try {
      data=await api(specDirectoryEndpoint);
      const selected=typeFilter.value;
      typeFilter.replaceChildren(el('option',{value:''},'Все типы'),el('option',{value:'unlinked'},'Без набора типа'),
        ...data.types.map(type=>el('option',{value:type.id},type.name)));
      typeFilter.value=selected;
      render();feedback(message||'Справочник обновлён.',false,focusId===undefined);
      if(focusId!==undefined&&host.isConnected) {
        const row=Array.from(list.querySelectorAll('tr[data-parameter-id]')).find(item=>item.dataset.parameterId===focusId);
        const focusTarget=row?.querySelector('button')||search;
        focusTarget.focus({preventScroll:true});focusTarget.scrollIntoView({block:'nearest'});
      }
    } catch(error) {
      feedback((message||'')+' Не удалось обновить список: '+errorText(error),true);
    } finally { refresh.disabled=false; }
  }
  function filterChanged() { page=1;render(); }
  function changePage(delta) { page+=delta;render();summary.scrollIntoView({block:'nearest'}); }
  search.addEventListener('input',filterChanged);
  for(const field of [typeFilter,scope,kindFilter,stateFilter]) field.addEventListener('change',filterChanged);

  function matches(parameter) {
    if(stateFilter.value!=='all'&&specificationDefinitionState(parameter)!==stateFilter.value)return false;
    if(scope.value==='common'&&!parameter.common || scope.value==='specific'&&parameter.common ||
      scope.value==='identification'&&!parameter.identification)return false;
    if(kindFilter.value&&parameter.kind!==kindFilter.value)return false;
    if(typeFilter.value==='unlinked'&&parameter.types.length)return false;
    if(typeFilter.value&&typeFilter.value!=='unlinked'&&!parameter.types.some(type=>type.id===typeFilter.value))return false;
    const examples=parameter.types.find(type=>type.id===typeFilter.value)?.examples??parameter.examples;
    const haystack=[parameter.name,parameter.unit,parameter.merged_into_name,...parameter.aliases,...parameter.options,
      ...parameter.types.map(type=>type.name),...examples.map(example=>example.value)].join(' ').toLocaleLowerCase('ru').replaceAll('ё','е');
    return search.value.toLocaleLowerCase('ru').replaceAll('ё','е').trim().split(/\s+/).every(word=>haystack.includes(word));
  }
  function effectiveOrder(parameter) {
    return parameter.types.find(type=>type.id===typeFilter.value)?.sort_order??parameter.sort_order;
  }
  function rowValues(parameter) {
    const selectedType=parameter.types.find(type=>type.id===typeFilter.value);
    const usageData=selectedType||parameter;
    const state=specificationDefinitionState(parameter);
    const archived=state!=='active';
    const name=el('div',{class:'spec-directory-name'},el('strong',{},parameter.name),
      el('div',{class:'spec-directory-tags'},parameter.common?badge('Общая',true):null,
        parameter.identification?badge('Идентификация'):null,state==='merged'?badge('Объединена',false,true):null,
        state==='deleted'?badge('Удалена',false,true):null),
      el('small',{class:'muted'},'Общий порядок: '+parameter.sort_order),
      selectedType?el('small',{class:'muted'},'Порядок в типе: '+effectiveOrder(parameter)+(selectedType.sort_order==null?' (общий)':'')):null,
      parameter.merged_into?el('small',{class:'muted'},'Основная: '+parameter.merged_into_name):null,
      parameter.deleted_at?el('small',{class:'muted'},'Дата удаления: '+date(parameter.deleted_at)):null,
      parameter.aliases.length?el('small',{class:'muted'},'Синонимы: '+parameter.aliases.join(' · ')):null,
      manage&&!archived?el('div',{class:'actions'},
        el('button',{type:'button','aria-label':'Изменить характеристику '+parameter.name,onClick:()=>edit(parameter)},'Изменить'),
        !parameter.identification?el('button',{type:'button','aria-label':'Объединить характеристику '+parameter.name,onClick:()=>merge(parameter)},'Объединить'):null,
        el('button',{type:'button',class:'danger','aria-label':'Удалить характеристику '+parameter.name,onClick:()=>remove(parameter)},'Удалить')):null);
    const format=el('div',{},specDirectoryKinds[parameter.kind]||parameter.kind,
      parameter.unit?el('small',{class:'muted'},parameter.unit):null);
    const typeRow=type=>el('li',{},type.name, type.sort_order!=null?
      el('small',{class:'muted'},'Порядок: '+type.sort_order):null);
    const memberships=[...parameter.types].sort((a,b)=>Number(b.id===typeFilter.value)-Number(a.id===typeFilter.value)||a.name.localeCompare(b.name,'ru'));
    const types=memberships.length?el('div',{},el('small',{class:'muted'},'Типов: '+memberships.length),
      el('ul',{class:'spec-directory-plain-list'},memberships.slice(0,3).map(typeRow)),
      memberships.length>3?el('details',{},el('summary',{},'Ещё '+(memberships.length-3)),
        el('ul',{class:'spec-directory-plain-list'},memberships.slice(3).map(typeRow))):null):el('span',{class:'muted'},'Без набора типа');
    const usage=el('div',{class:'spec-directory-usage'},el('strong',{},usageData.usage_count),el('small',{class:'muted'},selectedType?'Карточек типа':archived?'Архивных карточек':'Карточек'),
      el('strong',{},usageData.confirmed_count),el('small',{class:'muted'},archived?'Подтверждено ранее':'Подтверждено'));
    const options=parameter.kind==='boolean'?['Да','Нет']:parameter.options;
    function shortList(title,items,limit,renderItem) {
      return el('div',{},el('small',{class:'muted'},title),
        el('ul',{class:'spec-directory-plain-list'},items.slice(0,limit).map(renderItem)),
        items.length>limit?el('details',{},el('summary',{},'Ещё '+(items.length-limit)),
          el('ul',{class:'spec-directory-plain-list'},items.slice(limit).map(renderItem))):null);
    }
    const examples=el('div',{class:'spec-directory-examples'},
      options.length?shortList('Допустимые',options,4,value=>el('li',{},value)):null,
      usageData.examples.length?shortList(selectedType?'Примеры в карточках типа':archived?'Архивные значения':'Примеры в карточках',usageData.examples,3,example=>
        el('li',{},example.value,' ',el('span',{class:'muted'},'('+example.count+')'))):el('small',{class:'muted'},'Примеров пока нет'));
    return [name,format,types,usage,examples];
  }
  function render() {
    const found=data.parameters.filter(matches).sort((a,b)=>effectiveOrder(a)-effectiveOrder(b)||a.name.localeCompare(b.name,'ru'));
    const totalPages=Math.max(1,Math.ceil(found.length/pageSize));page=Math.min(Math.max(1,page),totalPages);
    summary.textContent=`Найдено ${found.length} из ${data.parameters.length}`+(totalPages>1?` · Страница ${page} из ${totalPages}`:'');
    previous.disabled=page<=1;next.disabled=page>=totalPages;paging.hidden=totalPages===1;
    if(!found.length){list.replaceChildren(el('p',{class:'empty'},'Характеристики по выбранным условиям не найдены.'));return;}
    const headers=['Характеристика','Формат','Наборы типов','Использование','Варианты и примеры'];
    const rows=found.slice((page-1)*pageSize,page*pageSize);
    list.replaceChildren(el('table',{class:'spec-directory-table'},
      el('thead',{},el('tr',{},headers.map(title=>el('th',{scope:'col'},title)))),
      el('tbody',{},rows.map(parameter=>el('tr',{'data-parameter-id':parameter.id},rowValues(parameter).map((cell,index)=>el('td',{'data-label':headers[index]},cell)))))));
  }
  function edit(parameter=null) { specDirectoryEdit(host,data.types,parameter,reload); }
  function merge(parameter) { specDirectoryMerge(host,data.parameters,parameter,reload); }
  function remove(parameter) {
    const row=Array.from(list.querySelectorAll('tr[data-parameter-id]')).find(item=>item.dataset.parameterId===parameter.id);
    const nextRow=row?.nextElementSibling||row?.previousElementSibling;
    specDirectoryDelete(host,parameter,reload,nextRow?.dataset.parameterId??null);
  }
  render();return host;
}

function specDirectoryEdit(host,types,parameter,reload) {
  const opener=document.activeElement, title=parameter?'Редактировать характеристику':'Новая характеристика';
  const status=el('div',{class:'notice',role:'alert',tabIndex:-1});
  const nameField=catalogField('Название','spec_definition_name',parameter?.name||'',{required:true,maxLength:120});
  const name=nameField.querySelector('input');
  const formatField=catalogSelect('Формат значения','spec_definition_kind',Object.entries(specDirectoryKinds),parameter?.kind||'text');
  const format=formatField.querySelector('select');
  const unitField=catalogField('Единица измерения','spec_definition_unit',parameter?.unit||'',{maxLength:24,placeholder:'Например, мм'});
  const unit=unitField.querySelector('input');
  const optionsField=inputField('Допустимые варианты','spec_definition_options',(parameter?.options||[]).join('\n'),
    {tag:'textarea',id:'catalog-spec_definition_options',rows:4,placeholder:'Один вариант на строку'});
  const options=optionsField.querySelector('textarea');
  optionsField.append(el('small',{class:'help'},'Варианты, которые уже использовались, должны оставаться в списке.'));
  const orderField=catalogField('Общий порядок','spec_definition_order',parameter?.sort_order??0,
    {type:'number',min:0,max:2147483647,step:1,required:true});
  const order=orderField.querySelector('input');
  orderField.append(el('small',{class:'help'},'Меньшее число — раньше в списке.'));
  const common=el('input',{type:'checkbox',checked:parameter?.common||false});
  const linked=new Map((parameter?.types||[]).map(type=>[type.id,type.sort_order]));
  const typeSearchField=catalogField('Поиск типа','spec_definition_type_search','',{type:'search',placeholder:'Название типа'});
  const typeSearch=typeSearchField.querySelector('input');
  const selectedOnly=el('input',{type:'checkbox'}), selectedCount=el('p',{class:'help',role:'status'});
  const rowList=types.map((type,index)=>{
    const checked=el('input',{type:'checkbox',checked:linked.has(type.id),id:'spec_definition_type_'+index});
    const sort=el('input',{type:'number',min:0,max:2147483647,step:1,value:linked.get(type.id)??'',placeholder:'Общий',
      disabled:!checked.checked,'aria-label':'Порядок для типа '+type.name});
    const row=el('div',{class:'spec-definition-type'},el('label',{class:'check',htmlFor:checked.id},checked,type.name),sort);
    checked.addEventListener('change',()=>{sort.disabled=!checked.checked;filterTypes();});
    return {type,checked,sort,row};
  });
  const formatLocked=!!parameter&&!parameter.can_change_format;
  let busy=false;
  const save=el('button',{type:'submit',class:'primary'},'Сохранить');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const fields=el('div',{class:'spec-report spec-definition-fields'},status,
    nameField,el('div',{class:'fields'},formatField,unitField,orderField),
    formatLocked?el('p',{class:'help'},'Формат и единица зафиксированы: характеристика используется в данных или истории.'):null,
    optionsField,el('label',{class:'check spec-definition-common'},common,'Общая характеристика'),
    el('p',{class:'help'},'Общие характеристики получают приоритет в подсказках для всех типов. Наборы типов задаются отдельно.'),
    parameter?.identification?el('p',{},badge('Идентификация')):null,
    parameter?.aliases?.length?el('p',{class:'help'},'Синонимы: '+parameter.aliases.join(' · ')):null,
    el('fieldset',{class:'spec-definition-membership'},el('legend',{},'Наборы типов запчастей'),
      el('p',{class:'help'},'Отметьте типы, в наборы которых входит характеристика. Пустое поле порядка использует общий порядок.'),
      types.length?el('div',{class:'spec-definition-type-tools'},typeSearchField,el('label',{class:'check'},selectedOnly,'Только выбранные')):null,
      selectedCount,types.length?el('div',{class:'spec-definition-type-list'},
        el('div',{class:'spec-definition-type-head'},el('strong',{},'Тип запчасти'),el('strong',{},'Порядок в типе')),
        rowList.map(item=>item.row)):el('p',{class:'muted'},'Типов запчастей пока нет.')));
  const form=el('form',{class:'spec-definition-form',noValidate:true,onSubmit:event=>{event.preventDefault();submitDefinition();}},fields,
    el('div',{class:'spec-confirm actions'},save,cancel));
  const dialog=el('dialog',{class:'spec-decision spec-definition-dialog','aria-labelledby':'spec-definition-title',onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});
  },onCancel:event=>{if(busy)event.preventDefault();}},el('h2',{id:'spec-definition-title'},title),form);

  function filterTypes() {
    const query=typeSearch.value.trim().toLocaleLowerCase('ru');
    for(const item of rowList) item.row.hidden=selectedOnly.checked&&!item.checked.checked||!item.type.name.toLocaleLowerCase('ru').includes(query);
    selectedCount.textContent='Выбрано типов: '+rowList.filter(item=>item.checked.checked).length;
  }
  function updateFormat() {
    const number=format.value==='number',choice=format.value==='choice';
    unitField.hidden=!number;unit.disabled=!number||formatLocked;
    optionsField.hidden=!choice;options.disabled=!choice;options.required=choice;
    format.disabled=formatLocked;
  }
  function problem(message,field) {
    status.className='notice error';status.textContent=message;
    if(field){field.setAttribute('aria-invalid','true');field.focus();}else status.focus();
  }
  for(const input of [name,unit,order,options,...rowList.map(item=>item.sort)])input.addEventListener('input',()=>input.removeAttribute('aria-invalid'));
  typeSearch.addEventListener('input',filterTypes);selectedOnly.addEventListener('change',filterTypes);format.addEventListener('change',updateFormat);
  async function submitDefinition() {
    if(busy)return;
    if(!name.value.trim()||name.value.length>120){problem('Укажите название до 120 символов.',name);return;}
    if(!order.value.trim()||!order.validity.valid){problem('Укажите общий порядок целым неотрицательным числом.',order);return;}
    const invalidOrder=rowList.find(item=>item.checked.checked&&!item.sort.validity.valid);
    if(invalidOrder){typeSearch.value='';filterTypes();problem('Укажите порядок в типе целым неотрицательным числом или оставьте поле пустым.',invalidOrder.sort);return;}
    const variants=format.value==='choice'?options.value.split(/\r?\n/).map(value=>value.trim()).filter(Boolean):[];
    const normalized=variants.map(value=>value.toLocaleLowerCase('ru').replace(/\s+/g,' ').replaceAll('ё','е'));
    if(format.value==='choice'&&(variants.length<2||variants.length>50||new Set(normalized).size!==variants.length||variants.some(value=>value.length>100))) {
      problem('Укажите от 2 до 50 разных вариантов, до 100 символов каждый.',options);return;
    }
    const body={name:name.value.trim(),kind:format.value,unit:format.value==='number'?unit.value.trim():'',options:variants,
      common:common.checked,sort_order:Number(order.value),types:rowList.filter(item=>item.checked.checked)
        .map(item=>({type_id:item.type.id,sort_order:item.sort.value===''?null:Number(item.sort.value)}))};
    if(parameter)body.revision=parameter.revision;
    busy=true;save.disabled=cancel.disabled=true;save.textContent='Сохраняем…';fields.inert=true;
    try {
      await api(specDirectoryEndpoint+(parameter?'/'+encodeURIComponent(parameter.id):''),{method:parameter?'PUT':'POST',body});
      dialog.close();await reload(parameter?'Характеристика обновлена.':'Характеристика добавлена.');
    } catch(error) {
      fields.inert=false;problem(errorText(error));
    } finally {busy=false;fields.inert=false;save.disabled=cancel.disabled=false;save.textContent='Сохранить';}
  }
  updateFormat();filterTypes();host.append(dialog);dialog.showModal();name.focus();
}

function specDirectoryMerge(host,parameters,source,reload) {
  const opener=document.activeElement, endpoint=specDirectoryEndpoint+'/merge';
  const eligible=parameters.filter(parameter=>parameter.id!==source.id&&specificationDefinitionState(parameter)==='active'&&!parameter.identification&&
    parameter.kind===source.kind&&parameter.unit===source.unit&&parameter.identification===source.identification);
  const searchField=catalogField('Найти основную характеристику','spec_merge_search','',{type:'search',placeholder:'Название или синоним'});
  const search=searchField.querySelector('input');
  const targetField=catalogSelect('Основная характеристика','spec_merge_target',[['','Выберите характеристику']]);
  const target=targetField.querySelector('select');
  const status=el('div',{class:'notice',role:'status',tabIndex:-1});
  const result=el('div',{class:'spec-merge-result'});
  let plan=null,busy=false;
  const preview=el('button',{type:'button',disabled:true,onClick:calculate},'Проверить объединение');
  const confirm=el('button',{type:'button',class:'primary',disabled:true,onClick:commit},'Объединить');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const controls=el('div',{},el('p',{},'Объединяемая характеристика: ',el('strong',{},specificationDefinitionLabel(source))),
    el('p',{class:'help'},'Основная характеристика сохранится в справочнике. Добавятся её новые синонимы, связи с типами и значения, которых у неё ещё нет.'),
    eligible.length?el('div',{class:'fields'},searchField,targetField):el('p',{class:'muted'},'Других действующих характеристик такого формата и единицы пока нет.'),
    eligible.length?el('div',{class:'actions'},preview):null);
  const dialog=el('dialog',{class:'spec-decision spec-merge-dialog','aria-labelledby':'spec-merge-title',onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});
  },onCancel:event=>{if(busy)event.preventDefault();}},el('h2',{id:'spec-merge-title'},'Объединить характеристики'),
    el('div',{class:'spec-report'},controls,status,result),el('div',{class:'spec-confirm actions'},confirm,cancel));

  function message(text,error=false) {status.className='notice'+(error?' error':'');status.textContent=text;status.focus();}
  function resetPlan() {plan=null;result.replaceChildren();status.textContent='';confirm.disabled=true;preview.disabled=busy||!target.value;}
  function filterTargets() {
    const current=target.value,query=search.value.trim().toLocaleLowerCase('ru');
    const options=eligible.filter(parameter=>[parameter.name,...parameter.aliases].join(' ').toLocaleLowerCase('ru').includes(query));
    target.replaceChildren(el('option',{value:''},'Выберите характеристику'),...options.map(parameter=>el('option',{value:parameter.id},specificationDefinitionLabel(parameter))));
    if(options.some(parameter=>parameter.id===current)) target.value=current;
    resetPlan();
  }
  function setBusy(value) {
    busy=value;search.disabled=target.disabled=cancel.disabled=value;preview.disabled=value||!target.value;
    confirm.disabled=value||!plan||Number(plan.counts.conflicts)>0;
  }
  function valueCell(value) {
    const states={unknown:'Нет значения',known:'Значение',absent:'Отсутствует',na:'Не применимо'};
    return el('div',{},el('strong',{},value.state==='known'?value.value??'—':states[value.state]||value.state),
      el('small',{class:'muted'},value.state==='unknown'?'Сохранена очистка':value.stale?'На сверку':value.reviewed?'Подтверждено':'Черновик'));
  }
  function renderPlan() {
    const counts=plan.counts;
    const counters=[['Карточек объединяемого параметра',counts.source_values],['Значений в основной',counts.target_values],
      ['Будут перенесены',counts.copy_values],['Совпадают',counts.matching_values],['Конфликты',counts.conflicts],['Будут добавлены в наборы',counts.added_types]];
    result.replaceChildren(...[el('h3',{},plan.source.name+' → '+plan.target.name),
      el('dl',{class:'type-template-scope spec-merge-scope'},counters.map(([label,count])=>el('div',{},el('dt',{},label),el('dd',{},count)))),
      plan.options?.length?el('p',{},'Варианты основной характеристики: '+plan.options.join(' · ')):null,
      plan.common?el('p',{class:'help'},'Основная характеристика будет общей.'):null,
      el('p',{class:'help'},'Совпадающие значения в основной характеристике сохранятся. История объединяемой характеристики останется доступной.')].filter(Boolean));
    if(counts.source_confirmed_target_unconfirmed)result.append(el('p',{class:'notice'},'У '+counts.source_confirmed_target_unconfirmed+
      ' совпадающих значений основная характеристика пока без подтверждения. Их статус сохранится.'));
    if(plan.conflicts.length)result.append(...[el('p',{class:'notice error'},'Разные значения необходимо согласовать в карточках перед объединением. После исправлений проверьте расчёт повторно.'),
      counts.conflicts>plan.conflicts.length?el('p',{class:'help'},`Показано ${plan.conflicts.length} из ${counts.conflicts} конфликтов.`):null,
      table(['Карточка','Объединяемая','Основная'],plan.conflicts.map(conflict=>[
        catalogLink([conflict.brand,conflict.number].filter(Boolean).join(' ')||'Открыть карточку',
          catalogPath('parts',conflict.part_id,new URLSearchParams({block:'specifications'})),{target:'_blank',rel:'noopener noreferrer'}),
        valueCell(conflict.source),valueCell(conflict.target)]))].filter(Boolean));
  }
  async function calculate() {
    if(busy||!target.value)return;
    resetPlan();setBusy(true);message('Проверяем значения и наборы типов…');
    try {
      const response=await api(endpoint,{method:'POST',body:{source_id:source.id,target_id:target.value}});
      plan=response.plan;renderPlan();message(plan.counts.conflicts?'Обнаружены конфликты — '+plan.counts.conflicts+'.':'Расчёт готов.',!!plan.counts.conflicts);
    } catch(error) {plan=null;message(errorText(error),true);}
    finally {setBusy(false);}
  }
  async function commit() {
    if(busy||!plan||Number(plan.counts.conflicts)>0)return;
    setBusy(true);message('Объединяем характеристики…');
    try {
      await api(endpoint,{method:'POST',body:{source_id:source.id,target_id:target.value,confirmation:plan.token}});
      dialog.close();await reload('Характеристики объединены.');
    } catch(error) {
      plan=null;result.replaceChildren();message(errorText(error),true);
    } finally {setBusy(false);}
  }
  search.addEventListener('input',filterTargets);target.addEventListener('change',resetPlan);filterTargets();
  host.append(dialog);dialog.showModal();if(eligible.length)target.focus();else cancel.focus();
}

function specDirectoryDelete(host,parameter,reload,focusId) {
  const opener=document.activeElement,endpoint=specDirectoryEndpoint+'/delete';
  const status=el('div',{class:'notice',role:'status',tabIndex:-1});
  const parameterLabel=el('strong',{},specificationDefinitionLabel(parameter));
  const result=el('div',{class:'spec-delete-result'});
  let plan=null,loading=false,saving=false;
  const retry=el('button',{type:'button',hidden:true,onClick:calculate},'Повторить расчёт');
  const confirm=el('button',{type:'button',class:'danger',disabled:true,onClick:commit},'Удалить характеристику');
  const cancel=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
  const dialog=el('dialog',{class:'spec-decision spec-delete-dialog','aria-labelledby':'spec-delete-title',onClose:()=>{
    dialog.remove();if(opener?.isConnected)opener.focus({preventScroll:true});
  },onCancel:event=>{if(saving)event.preventDefault();}},el('h2',{id:'spec-delete-title'},'Удалить характеристику'),
    el('div',{class:'spec-report'},el('p',{},parameterLabel),status,result,
      el('div',{class:'actions'},retry)),el('div',{class:'spec-confirm actions'},confirm,cancel));

  function message(text,error=false) {
    status.className='notice'+(error?' error':'');status.textContent=text;
    if(error)status.focus();
  }
  function renderPlan() {
    const counts=plan.counts;
    const counters=[['Наборов типов',counts.types],['Карточек с действующими значениями',counts.values],
      ['Из них подтверждено',counts.confirmed],['Сохранённых очисток',counts.cleared],['Синонимов',counts.aliases],['Соответствий по типам',counts.terms]];
    result.replaceChildren(el('dl',{class:'type-template-scope spec-delete-scope'},counters.map(([label,count])=>
      el('div',{},el('dt',{},label),el('dd',{},count)))),
      el('p',{},'Характеристика исчезнет из действующего справочника и наборов типов. Все её действующие значения будут удалены из карточек запчастей. Прежние значения, источники и исследования сохранятся в истории.'));
  }
  function updateButtons() {
    confirm.disabled=loading||saving||!plan;retry.disabled=loading||saving;cancel.disabled=saving;
    confirm.textContent=saving?'Удаляем…':'Удалить характеристику';
  }
  async function calculate() {
    if(loading||saving)return;
    loading=true;plan=null;retry.hidden=true;result.replaceChildren();updateButtons();message('Рассчитываем охват удаления…');
    try {
      const response=await api(endpoint,{method:'POST',body:{parameter_id:parameter.id}});
      if(!dialog.open)return;
      plan=response.plan;parameterLabel.textContent=specificationDefinitionLabel(plan.parameter);
      renderPlan();message('Расчёт готов. Проверьте охват и подтвердите удаление.');
    } catch(error) {
      if(dialog.open){message(errorText(error),true);retry.hidden=false;}
    } finally {loading=false;updateButtons();}
  }
  async function commit() {
    if(loading||saving||!plan)return;
    saving=true;updateButtons();message('Удаляем характеристику из действующего каталога…');
    let response;
    const name=plan.parameter.name;
    try {
      response=await api(endpoint,{method:'POST',body:{parameter_id:parameter.id,confirmation:plan.token}});
    } catch(error) {
      plan=null;result.replaceChildren();retry.hidden=false;message(errorText(error)+' Повторите расчёт.',true);
      return;
    } finally {saving=false;updateButtons();}
    dialog.close();await reload(`Характеристика «${name}» удалена. Наборов типов — ${response.counts.types}, значений — ${response.counts.values}. История сохранена.`,focusId);
  }
  host.append(dialog);dialog.showModal();cancel.focus();calculate();
}
