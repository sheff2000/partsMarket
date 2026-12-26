'use strict';

const taxonomyDecisionReasons={
  protected:'Есть сохранённое решение',
  stale:'Изменились данные детали или источника',
  pending_research:'Новое исследование',
  dismissed:'Предложение отклонено',
  seen:'Предложение уже обработано',
  conflicting:'Назначение детали требует сверки',
  evidence:'Недостаточно подтверждений назначения',
  legacy_evidence:'В старом результате не указано точное основание',
  missing_type:'Типа нет в справочнике',
  missing_path:'Пути нет в рубрикаторе',
  changed_type:'Тип изменился',
  changed_path:'Путь изменился',
  tree_change:'Предложено изменение рубрикатора',
  invalid:'Проверьте формат предложения',
  no_research:'Нет результата исследования',
};

function taxonomyRecommendationItem(entry) {
  const sources=new Map();
  for(const reference of entry.references) {
    const key=JSON.stringify([reference.source_name,reference.source_url]);
    if(!sources.has(key)) sources.set(key,reference);
  }
  const links=[...sources.values()].map(reference=>{
    const title=[reference.path.join(' / '),reference.snapshot_date,reference.complete===false?'Частичный охват':null].filter(Boolean).join(' · ');
    const label=[reference.source_name,reference.snapshot_date,reference.complete===false?'частичный охват':null,
      reference.used?'использован':null].filter(Boolean).join(' · ');
    return /^https?:\/\//i.test(reference.source_url||'')
      ?el('a',{href:reference.source_url,target:'_blank',rel:'noopener noreferrer',title},label)
      :el('span',{title},label);
  });
  return el('li',{},el('strong',{},entry.path.join(' / ')),entry.proposed?' · ИИ':null,
    entry.project.length?el('span',{class:'tax-recommendation-inline'},'partsMarket · ',
      entry.project.some(item=>item.state==='existing')?'В рубрикаторе':'Проект'):null,
    links.length?el('span',{class:'tax-recommendation-inline'},links.flatMap((link,index)=>index?[' · ',link]:[link])):null);
}

function taxonomyReviewContext(item) {
  const context=item.review_context;
  if(!context) return null;
  return el('div',{class:'tax-review-context'},
    context.certainty==='uncertain'?el('strong',{},'ИИ отметил назначение детали как сомнительное.'):null,
    context.basis?el('p',{},context.basis):null,
    context.notes&&context.notes!==context.basis?el('p',{class:'muted'},context.notes):null,
    context.sources?.length?el('ul',{},context.sources.map(source=>el('li',{},
      /^https?:\/\//i.test(source.url)?el('a',{href:source.url,target:'_blank',rel:'noopener noreferrer'},source.name||'Страница источника'):source.name,
      source.url===context.source_url?' · Основной источник исследования':null,
      source.original_name?' · '+source.original_name:null,
      source.findings?el('div',{},source.findings):null))):null,
    /^https?:\/\//i.test(context.source_url||'')&&!context.sources?.some(source=>source.url===context.source_url)?
      el('a',{href:context.source_url,target:'_blank',rel:'noopener noreferrer'},'Основной источник исследования'):null);
}

function taxonomyDecision(host, parts, beforeSave=()=>true) {
  if (!has('catalog.read') || !has('catalog.manage') || !parts.length) return;
  const labels = new Map(parts.map(part => [part.id, [part.brand_name, part.primary_number ||
    part.numbers?.find(n => n.id===part.primary_number_id)?.number].filter(Boolean).join(' · ') || part.name]));
  const selection = [...labels.keys()];
  if (selection.length>100) {
    notice('Выберите до 100 запчастей для проверки типов и рубрик.', 'error');
    return;
  }
  const endpoint = '/api/taxonomy/actions';
  const title = el('h2', {id:'taxonomy-action-title'}, 'Проверка типов и рубрик');
  const message = el('div', {class:'notice',role:'status',tabIndex:-1});
  const body = el('div', {class:'spec-report'});
  const defaultReason = 'Сверка по сохранённым источникам';
  const reason = inputField('Основание решения','taxonomy_action_reason',defaultReason,{maxLength:500,required:true});
  const input = reason.querySelector('input');
  reason.hidden=true;
  const submit = el('button',{type:'button',class:'primary',hidden:true,onClick:save},'Назначить');
  const back = el('button',{type:'button',hidden:true,onClick:preview},'Назад');
  const close = el('button',{type:'button',onClick:()=>dialog.close()},'Закрыть');
  const returnFocus = document.activeElement;
  const dialog = el('dialog',{class:'spec-decision taxonomy-decision','aria-labelledby':title.id,
    onClose:()=>{dialog.remove();if(returnFocus?.isConnected)returnFocus.focus();},
    onCancel:event=>{if(close.disabled)event.preventDefault();}},
    title,message,body,el('div',{class:'spec-confirm'},reason,el('div',{class:'actions'},submit,back,close)));
  let plan, undo, commandId, refresh, request=0;

  function status(text,error=false) {
    message.className='notice'+(error?' error':'');
    message.textContent=text;
    if (error) message.focus();
  }
  function partLink(item) {
    return catalogLink(labels.get(item.part_id)||[item.brand||item.brand_name,item.number||item.primary_number].filter(Boolean).join(' · ')||'Карточка детали · '+shortId(item.part_id),
      catalogPath('parts',item.part_id,new URLSearchParams({block:'taxonomy'})),
      {target:'_blank',rel:'noopener noreferrer'});
  }
  function paths(value) {
    return (value||[]).map(path=>Array.isArray(path)?path.join(' / '):path).filter(Boolean).sort((a,b)=>a.localeCompare(b,'ru'));
  }
  function explanation(item) {
    return [...new Set((item.reasons||[]).map(code=>taxonomyDecisionReasons[code]||'Проверить предложение'))].join(' · ');
  }
  function groups(items, ready=false) {
    const found=new Map();
    for (const item of items) {
      const proposed=item.proposed_type||'Тип не предложен';
      const originalPaths=paths(item.proposed_paths);
      const chosenType=item.type_name||proposed;
      const chosenPaths=paths(item.category_paths);
      const key=JSON.stringify([proposed,originalPaths,ready?chosenType:null,ready?chosenPaths:null]);
      if (!found.has(key)) found.set(key,{proposed,originalPaths,chosenType,chosenPaths,rows:[]});
      found.get(key).rows.push(item);
    }
    return [...found.values()].sort((a,b)=>b.rows.length-a.rows.length || a.proposed.localeCompare(b.proposed,'ru'));
  }
  function groupRow(group, ready) {
    const {proposed,originalPaths,chosenType,chosenPaths,rows}=group;
    const changed=ready&&(chosenType!==proposed||JSON.stringify(chosenPaths)!==JSON.stringify(originalPaths));
    const reasons=[...new Set(rows.flatMap(item=>item.reasons||[]).map(code=>taxonomyDecisionReasons[code]||'Проверить предложение'))];
    const recommendation=!ready&&(plan.recommendations||[]).find(item=>item.part_ids.includes(rows[0].part_id));
    const entries=taxonomyRecommendationEntries([],recommendation?.recommended_paths,recommendation?.external_references);
    const hints=entries.length?el('details',{class:'taxonomy-proposed-paths'},
      el('summary',{},'Рекомендации для сверки · '+entries.length),
      el('ul',{},entries.map(taxonomyRecommendationItem))):null;
    const details=el('details',{class:'taxonomy-decision-group',open:!ready&&rows.length<=3},
      el('summary',{},el('span',{class:'taxonomy-group-title'},el('strong',{},ready?chosenType:proposed),
        el('span',{class:'muted'},rows.length+' дет.')),
      el('span',{class:'taxonomy-group-path'},(ready?chosenPaths:originalPaths).join(' · ')||'Рубрика не предложена'),
      !ready&&reasons.length?el('span',{class:'help taxonomy-group-path'},reasons.join(' · ')):null),
      changed?el('p',{class:'help'},'Предложение ИИ — '+proposed,originalPaths.length?' · '+originalPaths.join(' · '):null):null,
      hints,
      !ready&&recommendation&&rows.some(item=>item.reasons.some(code=>['missing_type','missing_path'].includes(code)))?el('p',{class:'help'},catalogLink('Согласовать в группах предложений ИИ',
        catalogPath('types','',new URLSearchParams({groups:'1'})),{target:'_blank',rel:'noopener noreferrer'})):null,
      el('ul',{class:'taxonomy-decision-parts'},rows.map(item=>el('li',{},partLink(item),
        !ready&&explanation(item)?el('small',{},explanation(item)):null,
        !ready?taxonomyReviewContext(item):null))));
    return details;
  }
  function report() {
    const {summary,items}=plan;
    status('Выбрано — '+summary.parts+' · Готово — '+summary.ready+' · На сверку — '+summary.review+' · Без новой классификации — '+summary.none);
    body.replaceChildren();
    if (summary.ready) body.append(el('p',{},'Типы и рубрики готовых деталей сразу обновятся в каталоге и подборе на витрине.'));
    if(summary.review) body.append(el('p',{class:'help'},'Детали на сверку можно открыть по артикулу и проверить классификацию вручную.'));
    const review=items.filter(item=>item.outcome==='review');
    const ready=items.filter(item=>item.outcome==='ready');
    const none=items.filter(item=>item.outcome==='none');
    if (review.length) body.append(el('h3',{},'Нужна сверка · '+review.length),...groups(review).map(group=>groupRow(group,false)));
    if (ready.length) body.append(el('h3',{},'Будет назначено · '+ready.length),...groups(ready,true).map(group=>groupRow(group,true)));
    if (none.length) body.append(el('details',{class:'spec-group'},el('summary',{},'Без новой классификации · '+none.length),
      el('ul',{class:'taxonomy-decision-parts'},none.map(item=>el('li',{},partLink(item),
        el('small',{},explanation(item)||'Нет нового предложения'))))));
    if (!items.length) body.append(el('p',{},'Новых предложений по выбранным деталям нет.'));
    if (selection.length>1) body.append(el('p',{class:'help'},'История и отмена доступны при выборе одной детали из операции.'));
    reason.hidden=true;
    submit.hidden=!summary.ready;
    submit.textContent='Назначить · '+summary.ready;
  }
  function historyRows(items) {
    const rolled=new Set(items.map(action=>action.rollback_of).filter(Boolean));
    const methods={api:'API',codex_mcp:'Codex',batch:'Партия',rollback:'Отмена'};
    return table(['Дата','Запуск','Итог по всей операции','Действие'],items.map(action=>{
      const result=action.result||{};
      return [date(action.created_at),methods[action.method]||'Классификация',
        action.rollback_of?'Отменено — '+(result.restored||0)+' · Пропущено — '+(result.skipped||0):
          'Назначено — '+(result.applied??action.parts),
        action.rollback_of?'—':rolled.has(action.id)?'Отмена выполнена':
          el('button',{type:'button',onClick:()=>confirmUndo(action)},'Проверить отмену')];
    }));
  }
  function confirmUndo(action) {
    request++;
    undo=action;
    commandId=crypto.randomUUID();
    refresh=false;
    title.textContent='Отмена классификации';
    status('Операция от '+date(action.created_at)+' · Назначено деталей — '+(action.result?.applied??action.parts));
    body.replaceChildren(el('p',{},el('strong',{},'Отмена затрагивает всю операцию, включая другие детали партии.')),
      el('p',{},'Изменение классификации отразится на витрине. Более поздние решения менеджера сохранятся.'));
    reason.hidden=submit.hidden=back.hidden=false;
    submit.className='danger';
    submit.textContent='Отменить всю операцию';
    input.value='Отмена решения по классификации';
    input.focus();
  }
  async function preview() {
    const sequence=++request;
    if (undo) input.value=defaultReason;
    undo=plan=null;
    refresh=false;
    commandId=crypto.randomUUID();
    title.textContent='Проверка типов и рубрик';
    body.replaceChildren();
    reason.hidden=submit.hidden=back.hidden=true;
    submit.className='primary';
    status('Проверяем предложения, справочники и сохранённые решения…');
    const tasks=[api(endpoint+'/preview',{method:'POST',body:{parts:selection}})];
    if (selection.length===1) tasks.push(api(endpoint+'?part_id='+encodeURIComponent(selection[0])));
    const [proposals,history]=await Promise.allSettled(tasks);
    if (!dialog.open || sequence!==request) return;
    if (proposals.status==='fulfilled') {
      plan=proposals.value;
      report();
    } else {
      refresh=true;
      submit.hidden=false;
      submit.textContent='Повторить расчёт';
      status(errorText(proposals.reason),true);
    }
    if (history?.status==='fulfilled') {
      const items=history.value.items||[];
      const details=el('details',{class:'spec-group',open:!plan?.summary.ready},
        el('summary',{},'История и отмена · '+items.length),historyRows(items));
      body.append(details);
    } else if (history?.status==='rejected') {
      body.append(el('p',{role:'alert'},'История недоступна. '+errorText(history.reason),
        el('button',{type:'button',onClick:preview},'Повторить расчёт')));
    }
  }
  async function save() {
    if (refresh) return preview();
    if (!undo&&!plan?.summary.ready) return;
    if (!input.value.trim()) {
      input.setAttribute('aria-invalid','true');
      status('Укажите основание решения.',true);
      input.focus();
      return;
    }
    if (!beforeSave()) return;
    input.removeAttribute('aria-invalid');
    close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=true;
    submit.setAttribute('aria-busy','true');
    status(undo?'Проверяем поздние изменения и отменяем назначения…':'Повторно проверяем и назначаем типы и рубрики…');
    const args=undo?{action_id:undo.id}:{parts:selection,token:plan.token};
    try {
      const result=await api(endpoint+(undo?'/rollback':'/apply'),{method:'POST',
        body:{...args,command_id:commandId,reason:input.value.trim()}});
      if (!host.isConnected) return;
      dialog.close();
      await renderPage(undo?'Отменено назначений — '+result.restored+'. Пропущено — '+result.skipped+'.':
        'Классификация сохранена для деталей — '+result.applied+'. Пропущено — '+result.skipped+'.');
    } catch (error) {
      close.disabled=submit.disabled=back.disabled=input.disabled=body.inert=false;
      submit.removeAttribute('aria-busy');
      if (error.status===409) {
        refresh=true;
        submit.textContent='Пересчитать';
        submit.className='primary';
      }
      status(errorText(error),true);
    }
  }
  host.append(dialog);
  dialog.showModal();
  preview();
}

async function taxonomyGroupsPage(data) {
  const endpoint='/api/taxonomy/actions';
  const manage=has('catalog.manage');
  const message=el('div',{class:'notice',role:'status',tabIndex:-1});
  const results=el('div',{class:'taxonomy-groups-list'});
  const search=taxonomySearch('Найти тип, рубрику или источник',filter);
  const toast=el('div',{class:'notice tax-group-toast',role:'status',hidden:true});
  const body=el('div',{class:'taxonomy-groups'},message,search,results,toast);
  const page=section('Группы предложений ИИ',body,catalogLink('← Типы запчастей',catalogPath('types')));
  let busy=false,toastTimer;
  let report=await api(endpoint+'/groups');

  function announce(text,kind='success',retry) {
    clearTimeout(toastTimer);
    toast.className='notice tax-group-toast '+kind;
    toast.replaceChildren(text,...(retry?[el('button',{type:'button',onClick:retry},'Обновить список')]:[]));
    toast.hidden=false;
    if(!retry) toastTimer=setTimeout(()=>{toast.hidden=true;},5000);
  }
  function filter(query) {
    for (const row of results.querySelectorAll('.taxonomy-proposal-group'))
      row.hidden=!taxonomyMatches(row.dataset.search,query);
    const empty=results.querySelector('.taxonomy-groups-empty');
    if(empty) empty.hidden=[...results.querySelectorAll('.taxonomy-proposal-group')].some(row=>!row.hidden);
  }
  function pathList(group) {
    return group.proposed_paths.map(path=>path.join(' / '));
  }
  function render() {
    const groups=report.groups;
    const {parts,ready,review,none}=report.summary;
    message.textContent='Деталей — '+parts+' · Готово — '+ready+' · На сверку — '+review+
      ' · Без новой классификации — '+none;
    results.replaceChildren();
    for(const group of groups) {
      const paths=pathList(group);
      const reasons=Object.entries(group.reasons).sort((a,b)=>b[1]-a[1]).map(([code,count])=>
        (taxonomyDecisionReasons[code]||'Проверить предложение')+' — '+count);
      const typeName=group.proposed_type||'Тип не предложен';
      const recommended=group.recommended_paths||[];
      const entries=taxonomyRecommendationEntries(group.proposed_paths,recommended,group.references,group.input_references);
      const row=el('div',{class:'taxonomy-proposal-group'});
      row.dataset.group=group.proposed_type;
      const type=taxonomyTypeMatch(data.types,group.proposed_type);
      const agreed=type&&(type.category_ids.length===1||type.category_ids.length>1&&type.category_rule_joint);
      const typePaths=type?.category_ids.map(id=>data.categories.find(item=>item.id===id)?.path).filter(Boolean)||[];
      row.dataset.search=[typeName,type?.name,...(type?.aliases||[]),...typePaths,...paths,...recommended.flatMap(item=>[...item.path,...item.uk_path]),...[...(group.references||[]),...(group.input_references||[])]
        .flatMap(reference=>[reference.source_name,...reference.path,...reference.ru_path])].join(' ');
      const title=el('div',{class:'taxonomy-group-heading'},
        el('strong',{},typeName),el('span',{class:'muted'},group.parts.length+' дет. · Готово — '+group.ready));
      const details=el('div',{class:'taxonomy-proposal-summary'},title,
        agreed?el('p',{class:'tax-group-agreed'},'Правило согласовано',type.name!==typeName?' · '+type.name:null,
          el('span',{},' · ',typePaths.join(' · '))):null,
        !paths.length?el('p',{class:'help'},'Рубрики пока не предложены ИИ.'):null,
        entries.length?el('ul',{class:'tax-group-priority-path'},taxonomyRecommendationItem(entries[0])):null,
        entries.length>1?el('details',{class:'taxonomy-proposed-paths'},
          el('summary',{},'Другие предложения и рекомендации · '+(entries.length-1)),
          el('ul',{},entries.slice(1).map(taxonomyRecommendationItem))):null,
        reasons.length?el('p',{class:'help'},reasons.join(' · ')):null);
      const actions=el('div',{class:'actions'});
      if (manage&&group.proposed_type) {
        const label=group.ready===group.parts.length?'Назначить':agreed&&!group.ready?'Сверить детали':'Согласовать и назначить';
        const choose=el('button',{type:'button',class:'primary',onClick:()=>{if(!busy)editRule(group,row,choose);}},
          label+(group.parts.length>100?' · до 100 за раз':''));
        actions.append(choose);
      }
      if(manage&&!group.proposed_type) for(let offset=0;offset<group.parts.length;offset+=100) {
        const chunk=group.parts.slice(offset,offset+100);
        const label=group.parts.length>100?'Проверить '+(offset+1)+'–'+(offset+chunk.length):'Проверить детали';
        actions.append(el('button',{type:'button',onClick:()=>{if(!busy)taxonomyDecision(page,chunk.map(id=>({id})));}},label));
      }
      row.append(details,actions);
      results.append(row);
    }
    results.append(el('p',{class:'muted taxonomy-groups-empty'},groups.length?'Ничего не найдено.':'Нет предложений для групповой проверки.'));
    filter(search.value);
  }
  function anchors(row) {
    const visible=[...results.querySelectorAll('.taxonomy-proposal-group:not([hidden])')];
    const index=visible.indexOf(row);
    const top=row.querySelector('button')?.getBoundingClientRect().top??row.getBoundingClientRect().top;
    return [row,visible[index+1],visible[index-1]].filter(Boolean).map(item=>({key:item.dataset.group,top}));
  }
  function restore(positions) {
    const rows=[...results.querySelectorAll('.taxonomy-proposal-group:not([hidden])')];
    for(const position of positions) {
      const row=rows.find(item=>item.dataset.group===position.key);
      if(!row) continue;
      const action=row.querySelector('button');
      if(!action) continue;
      const rect=action.getBoundingClientRect();
      const target=Math.max(8,Math.min(position.top,window.innerHeight-rect.height-8));
      window.scrollBy(0,rect.top-target);
      action.focus({preventScroll:true});
      const visible=action.getBoundingClientRect();
      if(visible.top<0||visible.bottom>window.innerHeight) action.scrollIntoView({block:'nearest'});
      return;
    }
    search.focus({preventScroll:true});
  }
  async function reload(positions) {
    busy=true;
    results.setAttribute('aria-busy','true');
    try {
      [data,report]=await Promise.all([api('/api/taxonomy'),api(endpoint+'/groups')]);
      if(page.isConnected) {render();restore(positions);}
    } catch(error) {
      announce('Не удалось обновить список. '+errorText(error),'error',()=>reload(positions));
    } finally {
      busy=false;
      results.removeAttribute('aria-busy');
    }
  }
  function editRule(group,row,button) {
    const current=taxonomyTypeMatch(data.types,group.proposed_type);
    let selection=group.parts.slice(0,100);
    const ranges=Array.from({length:Math.ceil(group.parts.length/100)},(_,index)=>{
      const start=index*100;
      return [String(start),(start+1)+'–'+Math.min(start+100,group.parts.length)+' из '+group.parts.length];
    });
    const rangeField=ranges.length>1?catalogSelect('Карточки для назначения','group_range',ranges,'0'):null;
    const range=rangeField?.querySelector('select');
    const typeField=catalogSelect('Тип запчасти','group_type',current?[[current.id,current.name]]:
      [['new','Создать новый тип'],...data.types.map(type=>[type.id,type.name])],current?.id||'new');
    const type=typeField.querySelector('select');
    const typeSearch=inputField('Поиск существующего типа','group_type_search','',{type:'search',placeholder:'Название или синоним'});
    const typeQuery=typeSearch.querySelector('input');
    typeSearch.hidden=!!current;
    type.disabled=!!current;
    const newName=inputField('Название нового типа','group_type_name',group.proposed_type,{maxLength:200});
    const name=newName.querySelector('input');
    const typeHint=el('p',{class:'help'});
    const categoryHint=el('div',{class:'help'});
    const error=el('div',{id:'group-rule-error',class:'notice error',role:'alert',tabIndex:-1});
    const save=el('button',{type:'submit',class:'primary',disabled:true},'Назначить');
    const close=el('button',{type:'button',onClick:()=>dialog.close()},'Отмена');
    const heading=el('h2',{id:'taxonomy-group-dialog-title',tabIndex:-1},group.proposed_type);
    const previewMessage=el('div',{class:'notice',role:'status'});
    const previewBody=el('div',{class:'tax-group-preview'});
    let plan=null,previewTimer,previewSequence=0,lastKey=null,commandId,submitting=false,completed=false,validation='';
    let previewPending=false,queuedPreview=null;

    const maxCategories=8;
    const selectedCategories=[];
    let nextField=0,invalidField;
    const categoriesById=new Map(data.categories.map(category=>[category.id,category]));
    const key=path=>JSON.stringify(path.map(label=>label.trim().toLowerCase()));
    function fullPath(category) {
      const names=[];
      for(let item=category;item;item=categoriesById.get(item.parent_id)) names.unshift(item.name);
      return names;
    }
    const pathsById=new Map(data.categories.map(category=>[category.id,fullPath(category)]));
    const keysById=new Map(data.categories.map(category=>[category.id,key(pathsById.get(category.id))]));
    const categoriesByPath=new Map(data.categories.map(category=>[keysById.get(category.id),category]));
    const selectedList=el('div');
    const selectedCount=el('p',{class:'help',role:'status'});
    const categoryField=catalogSelect('Существующая рубрика','group_category',[['','Выберите рубрику…']]);
    const category=categoryField.querySelector('select');
    const categorySearch=el('input',{type:'search',id:'catalog-group_category_search',placeholder:'Название или путь',onInput:update});
    const addExisting=el('button',{type:'button',onClick:()=>{
      if(!category.value) return;
      const id=category.value;
      category.value='';
      addCategory({id});
      if(!category.disabled) category.focus();
      else selectedCategories.at(-1)?.remove.focus();
    }},'Добавить рубрику');
    const addNew=el('button',{type:'button',onClick:()=>addCategory({path:[]},true)},'Создать новый путь');

    const suggestions=[];
    const seenPaths=new Set();
    function addSuggestion(path,source) {
      const pathKey=key(path);
      if(seenPaths.has(pathKey)) return;
      seenPaths.add(pathKey);
      suggestions.push({path,label:source+' · '+path.join(' / ')});
    }
    for(const item of group.recommended_paths||[])
      addSuggestion(item.path,item.state==='existing'?'partsMarket (в рубрикаторе)':'partsMarket (проект)');
    for(const path of group.proposed_paths) addSuggestion(path,'ИИ');
    for(const reference of [...(group.references||[]),...(group.input_references||[])]) {
      addSuggestion(reference.ru_path,reference.source_name);
    }
    const suggested=catalogSelect('Рубрика из предложений и снимков','group_path_suggestion',[
      ['','Выберите предложенный путь…'],...suggestions.map((item,index)=>[String(index),item.label])]);
    const preset=suggested.querySelector('select');
    const addSuggested=el('button',{type:'button',onClick:()=>{
      const item=suggestions[Number(preset.value)];
      if(!item||preset.value==='') return;
      preset.value='';
      addPath(item.path,true);
    }},'Добавить предложенный путь');

    function clearValidation() {
      invalidField?.removeAttribute('aria-invalid');
      invalidField?.removeAttribute('aria-describedby');
      invalidField=null;
      error.textContent='';
    }
    function showValidation(message,field) {
      clearValidation();
      error.textContent=message;
      invalidField=field;
      field.setAttribute('aria-invalid','true');
      field.setAttribute('aria-describedby',error.id);
      validation=message;
    }
    function selectionPath(item) {
      return item.id?pathsById.get(item.id):item.input.value.split('\n').map(level=>level.trim()).filter(Boolean);
    }
    function removeCategory(item) {
      selectedCategories.splice(selectedCategories.indexOf(item),1);
      item.row.remove();
    }
    function addCategory({id,path=[],automatic=false,recommended=false},focus=false) {
      if(id&&selectedCategories.some(item=>item.id===id)) return;
      if(selectedCategories.length>=maxCategories&&!recommended) return;
      const item={id,automatic,recommended};
      const pathField=id?null:inputField('Новый путь по уровням, каждый с новой строки','group_category_path_'+(++nextField),
        path.join('\n'),{tag:'textarea',rows:Math.min(6,Math.max(3,path.length)),maxLength:2411,required:true});
      item.input=pathField?.querySelector('textarea');
      if(item.input) item.input.addEventListener('input',()=>{
        item.automatic=false;
        if(invalidField===item.input) clearValidation();
        update();
      });
      const remove=el('button',{type:'button',onClick:()=>{
        removeCategory(item);
        clearValidation();
        update();
        (addNew.disabled?save:addNew).focus();
      },'aria-label':id?'Убрать рубрику '+categoriesById.get(id).path:'Убрать новый путь'},'Убрать');
      item.remove=remove;
      item.note=el('p',{class:'help'});
      item.row=el('div',{class:'tax-row'},
        el('div',{class:'tax-label'},id?el('strong',{},categoriesById.get(id).path):pathField,item.note),
        el('div',{class:'actions'},remove));
      selectedCategories.push(item);
      selectedList.append(item.row);
      update();
      if(focus) (item.input||remove).focus();
    }
    function addPath(path,focus=false,automatic=false) {
      const pathKey=key(path);
      const existing=selectedCategories.find(item=>key(selectionPath(item))===pathKey);
      if(existing) {
        if(focus) (existing.input||existing.remove).focus();
        return;
      }
      const match=categoriesByPath.get(pathKey);
      addCategory(match?{id:match.id,automatic}:{path,automatic},focus);
    }
    function update() {
      newName.hidden=name.disabled=type.value!=='new';
      name.required=!name.disabled;
      const entry=data.types.find(item=>item.id===type.value);
      const target=entry?.name||(type.value==='new'?name.value.trim():'');
      typeHint.textContent=target&&target.toLowerCase()!==group.proposed_type.trim().toLowerCase()?
        'Название «'+group.proposed_type+'» будет связано с типом «'+target+'» для будущих исследований.':'';
      if(current) typeHint.replaceChildren('Название уже связано с этим типом. ',
        catalogLink('Редактировать тип',catalogPath('types',current.id),{target:'_blank',rel:'noopener noreferrer'}));
      typeHint.hidden=!typeHint.textContent;
      categoryHint.replaceChildren();
      if(entry?.category_ids.length) categoryHint.append('Уже рекомендованные рубрики сохранены. ',
        catalogLink('Открыть настройки типа',catalogPath('types',entry.id),{target:'_blank',rel:'noopener noreferrer'}));

      const count=selectedCategories.length;
      const selectedKeys=new Set(selectedCategories.map(item=>key(selectionPath(item))));
      const limitReached=count>=maxCategories;
      for(const item of selectedCategories) {
        item.remove.hidden=item.recommended;
        item.note.textContent=item.recommended?'Рекомендовано для типа':item.id?'':'Путь будет создан, если его ещё нет в рубрикаторе.';
        item.note.hidden=!item.note.textContent;
      }
      const countText=count>maxCategories
        ?'Выбрано '+count+' рубрик. Групповое назначение допускает до '+maxCategories+'. Проверьте рекомендации в настройках типа.'
        :'Выбрано рубрик — '+count+' из '+maxCategories;
      if(selectedCount.textContent!==countText) selectedCount.textContent=countText;
      const value=category.value;
      const matches=data.categories.filter(item=>!selectedKeys.has(keysById.get(item.id))&&taxonomyMatches(item.path,categorySearch.value));
      category.replaceChildren(el('option',{value:''},'Выберите рубрику…'),
        ...matches.map(item=>el('option',{value:item.id,selected:item.id===value},item.path)));
      category.disabled=categorySearch.disabled=limitReached;
      addExisting.disabled=limitReached||!category.value;
      addNew.disabled=limitReached;
      for(const option of preset.options) {
        if(option.value!=='') option.disabled=selectedKeys.has(key(suggestions[Number(option.value)].path));
      }
      if(preset.selectedOptions[0]?.disabled) preset.value='';
      suggested.hidden=!suggestions.length;
      preset.disabled=limitReached;
      addSuggested.hidden=!suggestions.length;
      addSuggested.disabled=limitReached||!preset.value;
      schedulePreview();
    }
    function selectCategories() {
      clearValidation();
      const entry=data.types.find(item=>item.id===type.value);
      const recommended=new Set(entry?.category_ids||[]);
      for(const item of [...selectedCategories]) {
        const required=recommended.has(item.id);
        if(!required&&(item.recommended||item.automatic&&recommended.size)) {
          if(item.automatic) removeCategory(item);
          else item.recommended=false;
        } else item.recommended=required;
      }
      for(const id of recommended) {
        const item=selectedCategories.find(item=>item.id===id);
        if(item) item.recommended=true;
        else if(categoriesById.has(id)) {
          const draft=selectedCategories.find(item=>!item.id&&key(selectionPath(item))===keysById.get(id));
          if(draft) removeCategory(draft);
          addCategory({id,recommended:true,automatic:true});
        }
      }
      if(!selectedCategories.length&&group.proposed_paths.length===1) addPath(group.proposed_paths[0],false,true);
      update();
    }
    type.addEventListener('change',selectCategories);
    typeQuery.addEventListener('input',()=>{
      const value=type.value;
      const matches=data.types.filter(item=>item.id===value||taxonomyMatches([item.name,...(item.aliases||[])].join(' '),typeQuery.value));
      type.replaceChildren(el('option',{value:'new',selected:value==='new'},'Создать новый тип'),
        ...matches.map(item=>el('option',{value:item.id,selected:item.id===value},item.name)));
    });
    for(const searchField of [typeQuery,categorySearch]) searchField.addEventListener('keydown',event=>{
      if(event.key==='Enter') event.preventDefault();
    });
    range?.addEventListener('change',()=>{
      const offset=Number(range.value);
      selection=group.parts.slice(offset,offset+100);
      schedulePreview();
    });
    category.addEventListener('change',update);
    name.addEventListener('input',()=>{if(invalidField===name) clearValidation();update();});
    preset.addEventListener('change',update);
    function payload() {
      validation='';
      clearValidation();
      if(type.value==='new'&&!name.value.trim()) {
        showValidation('Укажите название нового типа.',name);
        return null;
      }
      if(!selectedCategories.length||selectedCategories.length>maxCategories) {
        validation='Выберите от одной до восьми рубрик.';
        return null;
      }
      const categories=[],used=new Set();
      for(const item of selectedCategories) {
        const path=selectionPath(item);
        if(!item.id&&(!path.length||path.length>12||path.some(level=>level.length>200))) {
          showValidation('Укажите до 12 уровней пути с названиями до 200 символов.',item.input);
          return null;
        }
        if(used.has(key(path))) {
          showValidation('Удалите повторяющуюся рубрику — '+path.join(' / ')+'.',item.input||item.remove);
          return null;
        }
        used.add(key(path));
        categories.push(item.id?{category_id:item.id}:{category_id:null,category_path:path});
      }
      return {parts:selection,rule:{proposed_type:group.proposed_type,type_id:type.value==='new'?null:type.value,
        ...(type.value==='new'?{type_name:name.value.trim()}:{}),categories}};
    }
    function unchanged(rule) {
      if(!current||current.id!==rule.type_id) return false;
      const ids=rule.categories.map(item=>item.category_id);
      return ids.every(Boolean)&&ids.length===current.category_ids.length&&
        ids.every(id=>current.category_ids.includes(id))&&(ids.length<2||current.category_rule_joint);
    }
    function partLink(item,review=false) {
      const identity=[item.brand,item.number].filter(Boolean).join(' · ')||'Карточка детали';
      return catalogLink(review?'Сверить карточку вручную · '+identity:identity,
        catalogPath('parts',item.part_id,new URLSearchParams({block:'classification'})),{target:'_blank',rel:'noopener noreferrer'});
    }
    function showPlan(value,choice) {
      const {summary,items}=value;
      const ready=items.filter(item=>item.outcome==='ready');
      const blocked=items.filter(item=>item.outcome!=='ready');
      previewMessage.textContent='Будет назначено — '+summary.ready+' из '+summary.parts+
        (blocked.length?' · Останется на сверку — '+blocked.length:'');
      previewBody.replaceChildren();
      if(ready.length) previewBody.append(el('details',{class:'spec-group',open:ready.length<=3},
        el('summary',{},'Карточки для назначения · '+ready.length),
        el('ul',{class:'taxonomy-decision-parts'},ready.map(item=>el('li',{},partLink(item))))));
      if(blocked.length) previewBody.append(el('div',{class:'tax-group-blocked'},
        el('h3',{},'Требуется ручная сверка · '+blocked.length),
        el('p',{class:'help'},'Откройте карточку по артикулу, проверьте источники и сохраните классификацию вручную, если назначение подтверждено.'),
        el('button',{type:'button',onClick:()=>{const positions=anchors(row);dialog.close();reload(positions);}},'Обновить список после сверки'),
        ...blocked.map(item=>el('details',{class:'spec-group',open:blocked.length<=3},
          el('summary',{},[item.brand,item.number].filter(Boolean).join(' · ')||'Карточка детали',
            el('span',{class:'taxonomy-group-path'},(item.reasons||[]).map(code=>taxonomyDecisionReasons[code]||'Проверить предложение').join(' · '))),
          taxonomyReviewContext(item),el('p',{},partLink(item,true))))));
      const already=unchanged(choice.rule);
      save.disabled=!summary.ready&&already;
      save.textContent=summary.ready?'Назначить · '+summary.ready:already?'Нет готовых карточек':'Сохранить правило';
      if(!summary.ready) previewBody.prepend(el('p',{class:'help'},already?
        'Тип и рубрики уже согласованы. Сверьте назначение деталей по источникам.':
        'Правило можно сохранить для следующих исследований. Эти карточки останутся на сверку.'));
    }
    function schedulePreview(force=false) {
      const choice=payload(),next=choice?JSON.stringify(choice):'invalid:'+validation;
      if(!force&&next===lastKey) return;
      lastKey=next;
      clearTimeout(previewTimer);
      const sequence=++previewSequence;
      queuedPreview=null;
      plan=null;save.disabled=true;save.textContent='Назначить';previewBody.replaceChildren();
      if(!choice) {
        previewMessage.className='notice';
        previewMessage.textContent=validation;
        return;
      }
      previewMessage.className='notice';
      previewMessage.textContent='Проверяем назначения по сохранённым источникам…';
      queuedPreview={choice,sequence};
      if(!previewPending) previewTimer=setTimeout(runPreview,220);
    }
    function missingGroupEndpoint(err) {
      return err.status===404&&errorText(err)==='Не найдено.';
    }
    function showMissingGroupEndpoint() {
      plan=null;
      save.disabled=true;
      previewMessage.className='notice error';
      previewMessage.replaceChildren('Запущенный сервер админки не поддерживает групповой расчёт. Перезапустите админку (npm run dev), затем повторите проверку. ',
        el('button',{type:'button',onClick:()=>schedulePreview(true)},'Проверить после перезапуска'));
    }
    async function runPreview() {
      if(!dialog.open||!queuedPreview) return;
      const {choice,sequence}=queuedPreview;
      queuedPreview=null;previewPending=true;
      try {
        const value=await api(endpoint+'/group-preview',{method:'POST',body:choice});
        if(!dialog.open||sequence!==previewSequence) return;
        plan=value;commandId=crypto.randomUUID();showPlan(value,choice);
      } catch(err) {
        if(!dialog.open||sequence!==previewSequence) return;
        if(missingGroupEndpoint(err)) {
          showMissingGroupEndpoint();
          return;
        }
        previewMessage.className='notice error';
        previewMessage.replaceChildren(errorText(err),' ',
          el('button',{type:'button',onClick:()=>schedulePreview(true)},'Повторить расчёт'),
            ...(err.status===409?[el('button',{type:'button',onClick:()=>{const positions=anchors(row);dialog.close();reload(positions);}},'Обновить список')]:[]));
      } finally {
        previewPending=false;
        if(dialog.open&&queuedPreview) previewTimer=setTimeout(runPreview,220);
      }
    }
    async function submitGroup(event) {
      event.preventDefault();
      if(submitting||save.disabled||!plan) return;
      const choice=payload();
      if(!choice||JSON.stringify(choice)!==lastKey) return;
      const positions=anchors(row);
      submitting=busy=true;
      content.inert=true;
      close.disabled=save.disabled=true;
      save.setAttribute('aria-busy','true');
      previewMessage.textContent='Сохраняем правило и проверенные назначения…';
      try {
        const response=await api(endpoint+'/group-apply',{method:'POST',body:{...choice,
          token:plan.token,command_id:commandId,reason:'Согласование группы по сохранённым источникам'}});
        completed=true;
        dialog.close();
        if(page.isConnected) {
          announce(response.applied?'Назначено деталей — '+response.applied+(response.skipped?' · На сверку — '+response.skipped:''):
            'Правило сохранено · На сверку — '+response.skipped);
          await reload(positions);
        }
      } catch(err) {
        if(missingGroupEndpoint(err)) showMissingGroupEndpoint();
        else {
          previewMessage.className='notice error';
          previewMessage.textContent=errorText(err);
          if(err.status===409) {
            plan=null;
            previewMessage.append(' ',el('button',{type:'button',onClick:()=>schedulePreview(true)},'Пересчитать и проверить заново'));
          }
          else save.disabled=false;
        }
        previewMessage.setAttribute('tabindex','-1');
        previewMessage.focus();
      } finally {
        submitting=busy=false;
        content.inert=false;
        close.disabled=false;
        save.removeAttribute('aria-busy');
      }
    }
    const content=el('div',{class:'spec-report tax-group-form-content'},
      el('p',{class:'help'},'Деталей в группе — '+group.parts.length),rangeField,
      error,previewBody,el('div',{class:'fields'},typeField,typeSearch,newName),typeHint,
      el('fieldset',{},el('legend',{},'Рубрики для назначения'),categoryHint,selectedList,selectedCount,
        el('p',{class:'help'},'Все согласованные рубрики будут назначаться вместе при подтверждённом типе детали.'),
        suggestions.length?el('div',{class:'tax-picker'},suggested,addSuggested):null,
        el('div',{class:'fields'},el('div',{class:'field'},el('label',{htmlFor:'catalog-group_category_search'},'Поиск рубрики'),categorySearch),categoryField),
        el('div',{class:'actions'},addExisting,addNew)));
    const form=el('form',{class:'taxonomy-group-rule',onSubmit:submitGroup},
      heading,content,el('div',{class:'spec-confirm tax-group-footer'},previewMessage,el('div',{class:'actions'},save,close)));
    const dialog=el('dialog',{class:'spec-decision taxonomy-group-dialog','aria-labelledby':heading.id,
      onCancel:event=>{if(submitting) event.preventDefault();},
      onClose:()=>{clearTimeout(previewTimer);previewSequence++;dialog.remove();if(!completed&&button.isConnected) button.focus({preventScroll:true});}},form);
    type.required=true;
    page.append(dialog);
    dialog.showModal();
    selectCategories();
    (current?heading:name).focus();
  }
  render();
  return page;
}
